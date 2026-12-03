import { contentAsString, normalizeToParts } from "./content.ts";
import type { Tool } from "./tools/types.ts";
import type { AgentMessage } from "./types.ts";

export type ContextManagerOptions = {
  /** Approximate output space to keep available in the model window. */
  reserveTokens?: number;
  /** Number of recent messages to retain when compacting. */
  keepRecentMessages?: number;
  /** Maximum number of automatic overflow compaction retries. */
  maxCompactionRetries?: number;
  /** Legacy character threshold, retained for callers and tests. */
  maxChars?: number;
  /** Explicit token threshold used by the new budget-aware path. */
  maxTokens?: number;
  /** Internal escape hatch for a provider-reported overflow. */
  force?: boolean;
};

const DEFAULT_MAX_CHARS = 160_000;
const DEFAULT_KEEP_RECENT = 8;
const SUMMARY_START = "[Conversation summary - older messages were compacted to fit the context window]";
const SUMMARY_END = "[End conversation summary]";
const SUMMARY_OMISSION = "[... older summary details omitted ...]";

/** Conservative, dependency-free estimate for mixed English/CJK content. */
export function estimateTextTokens(text: string): number {
  let estimate = 0;
  for (const character of text) {
    estimate += character.charCodeAt(0) > 0x7f ? 1 : 0.25;
  }
  return Math.max(1, Math.ceil(estimate));
}

function messageLabel(message: AgentMessage): string {
  if (message.role === "user") return "User";
  if (message.role === "assistant") return "Assistant";
  if (message.role === "tool") return `Tool(${message.name})`;
  return "System";
}

function compactMessage(message: AgentMessage): string {
  const text = contentAsString(message.content).replace(/\s+/g, " ").trim().slice(0, 800);
  if (message.role === "assistant" && message.toolCalls?.length) {
    return `${messageLabel(message)} called: ${message.toolCalls.map((call) => call.name).join(", ")}${text ? `; ${text}` : ""}`;
  }
  return `${messageLabel(message)}: ${text}`;
}

function messageChars(message: AgentMessage): number {
  return compactMessage(message).length + 40;
}

/**
 * Per-message token/char memoization. `estimateContextTokens` runs over the
 * whole history every turn, but all but the newest messages are unchanged
 * between turns, so recomputing their char-heavy estimates (per-character
 * scans plus JSON.stringify of toolCalls/thinking) is pure repeated work.
 * WeakMap keeps entries alive exactly as long as the message object is, so a
 * long session never accumulates stale entries and no invalidation API is
 * needed: mutated-in-place messages (the loop appends, never edits) keep
 * their cache, and dropped messages free theirs with the object itself.
 */
const messageTokenCache = new WeakMap<AgentMessage, number>();
const messageCharCache = new WeakMap<AgentMessage, number>();

function cachedMessageTokens(message: AgentMessage): number {
  const cached = messageTokenCache.get(message);
  if (cached !== undefined) return cached;
  const tokens = messageTokens(message);
  messageTokenCache.set(message, tokens);
  return tokens;
}

function cachedMessageChars(message: AgentMessage): number {
  const cached = messageCharCache.get(message);
  if (cached !== undefined) return cached;
  const chars = messageChars(message);
  messageCharCache.set(message, chars);
  return chars;
}

function messageTokens(message: AgentMessage): number {
  let value = 4 + estimateTextTokens(contentAsString(message.content));
  if (message.role === "assistant" && message.toolCalls) {
    value += estimateTextTokens(JSON.stringify(message.toolCalls));
  }
  if (message.role === "assistant" && message.thinking?.length) {
    value += estimateTextTokens(JSON.stringify(message.thinking));
  }
  if (message.role === "tool") value += estimateTextTokens(message.toolCallId);
  for (const part of normalizeToParts(message.content)) {
    if (part.type !== "text") value += 256;
  }
  return value;
}

function isSummaryMessage(message: AgentMessage): boolean {
  return message.role === "system" && message.content.startsWith(SUMMARY_START);
}

function summaryLines(message: AgentMessage): string[] {
  if (message.role !== "system" || !isSummaryMessage(message)) return [];
  return message.content
    .split("\n")
    .slice(1, -1)
    .filter((line) => line.trim().length > 0 && line !== SUMMARY_OMISSION);
}

function fitSummaryLines(lines: string[], maxChars: number, maxTokens: number): string[] {
  const fits = (values: string[]): boolean => {
    const text = values.join("\n");
    return text.length <= maxChars && estimateTextTokens(text) <= maxTokens;
  };
  if (fits(lines)) return lines;
  if (lines.length === 0) return [];

  const selected = [lines[0]!];
  const tail: string[] = [];
  for (let index = lines.length - 1; index > 0; index -= 1) {
    const candidate = [selected[0]!, SUMMARY_OMISSION, lines[index]!, ...tail];
    if (!fits(candidate)) break;
    tail.unshift(lines[index]!);
  }
  const result = tail.length > 0 ? [selected[0]!, SUMMARY_OMISSION, ...tail] : selected;
  if (fits(result)) return result;

  const availableChars = Math.max(0, maxChars - 3);
  let first = selected[0]!.slice(0, availableChars);
  while (first && estimateTextTokens(first) > maxTokens) first = first.slice(0, -1);
  return first ? [`${first}${first.length < selected[0]!.length ? "..." : ""}`] : [];
}

export function estimateContextTokens(history: AgentMessage[], tools: Tool[] = []): number {
  const messageTotal = history.reduce((total, message) => total + cachedMessageTokens(message), 0);
  const toolTotal = tools.reduce(
    (total, tool) => total + 12 + estimateTextTokens(`${tool.name}${tool.description}${JSON.stringify(tool.parameters)}`),
    0,
  );
  return messageTotal + toolTotal;
}

function recentStartIndex(messages: AgentMessage[], keepRecent: number): number {
  let splitAt = Math.max(0, messages.length - keepRecent);
  while (splitAt > 0) {
    const current = messages[splitAt];
    const previous = messages[splitAt - 1];
    if (current?.role === "tool" || (previous?.role === "assistant" && previous.toolCalls?.length)) {
      splitAt -= 1;
      continue;
    }
    break;
  }
  return splitAt;
}

export function compactHistory(
  history: AgentMessage[],
  options: ContextManagerOptions = {},
): AgentMessage[] {
  const system = history.find((message) => message.role === "system" && !isSummaryMessage(message));
  const existingSummaryLines = history.filter(isSummaryMessage).flatMap(summaryLines);
  const nonSystem = history.filter((message) => message.role !== "system");
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const keepRecent = Math.max(2, options.keepRecentMessages ?? DEFAULT_KEEP_RECENT);
  const totalChars = history.reduce((total, message) => total + cachedMessageChars(message), 0);
  const totalTokens = estimateContextTokens(history);
  const overBudget = options.maxTokens !== undefined && totalTokens > options.maxTokens;
  if (!options.force && !overBudget && totalChars <= maxChars) return history;
  if (nonSystem.length <= keepRecent) return history;

  const splitAt = recentStartIndex(nonSystem, keepRecent);
  if (splitAt <= 0) return history;
  const oldMessages = nonSystem.slice(0, splitAt);
  const recentMessages = nonSystem.slice(splitAt);
  const summaryOverhead = estimateTextTokens(`${SUMMARY_START}\n${SUMMARY_END}`) + 4;
  const fixedTokens = estimateContextTokens([...(system ? [system] : []), ...recentMessages]);
  const fixedChars = [...(system ? [system] : []), ...recentMessages]
    .reduce((total, message) => total + cachedMessageChars(message), 0);
  const fittedLines = fitSummaryLines(
    [...existingSummaryLines, ...oldMessages.map(compactMessage)],
    options.maxTokens === undefined
      ? Number.MAX_SAFE_INTEGER
      : Math.max(0, maxChars - fixedChars - SUMMARY_START.length - SUMMARY_END.length - 2),
    Math.max(0, (options.maxTokens ?? Number.MAX_SAFE_INTEGER) - fixedTokens - summaryOverhead),
  );
  const summaryMessage: AgentMessage = {
    role: "system",
    content: [
      SUMMARY_START,
      fittedLines.join("\n"),
      SUMMARY_END,
    ].join("\n"),
  };
  return [...(system ? [system] : []), summaryMessage, ...recentMessages];
}

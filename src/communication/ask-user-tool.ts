/**
 * `ask_user` tool — lets the model ask the user a question mid-task.
 *
 * Security note: this tool cannot grant anything. It only records a question on
 * its result, exactly like `request_permission_mode` records an intent. A
 * poisoned file or MCP payload can therefore at worst make the model ask; the
 * answer still arrives as a human turn.
 */

import type { JsonSchema, Tool, ToolResult } from "../tools/types.ts";
import { ASK_USER_TOOL_NAME, type AskUserQuestion } from "../communication/ask-user.ts";

export type AskUserArgs = {
  question: string;
  title?: string;
  options?: string[];
  recommended?: number[];
  multiSelect?: boolean;
  reason?: string;
};

export function createAskUserTool(): Tool<AskUserArgs> {
  const tool: Tool<AskUserArgs> = {
    name: ASK_USER_TOOL_NAME,
    displayName: "Ask User",
    description:
      "Ask the user a question when you genuinely need a decision or missing fact that you cannot infer from the workspace. "
      + "Provide options for a multiple-choice question, or omit them for a free-form answer. "
      + "Mark the options you recommend with their 0-based indices in `recommended`; the user can still choose another option or type a custom answer. "
      + "This ends your turn: the user answers in the next turn. Do not use it to confirm routine work you can verify yourself.",
    source: { kind: "local" },
    annotations: {
      title: "Ask the user a question",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
    },
    capabilities: {
      readWorkspace: false,
      writeWorkspace: false,
      executeProcess: false,
      network: false,
      externalData: false,
      destructive: false,
      requiresApproval: false,
    },
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          minLength: 1,
          maxLength: 2000,
          description: "One or two sentences. Ask exactly one thing.",
        },
        title: {
          type: "string",
          maxLength: 80,
          description: "Optional card heading (for example 'Requirement clarification').",
        },
        options: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 200 },
          maxItems: 20,
          description: "Optional choices for a multiple-choice question. Omit for a free-form answer.",
        },
        recommended: {
          type: "array",
          items: { type: "integer", minimum: 0 },
          maxItems: 20,
          description: "0-based indices of the options you recommend. Must reference existing options.",
        },
        multiSelect: {
          type: "boolean",
          description: "Allow selecting more than one option (only meaningful with options).",
        },
        reason: {
          type: "string",
          maxLength: 400,
          description: "Optional short explanation of why the answer is needed.",
        },
      },
      required: ["question"],
      additionalProperties: false,
    } as JsonSchema,
    async execute(args): Promise<ToolResult> {
      const question = typeof args?.question === "string" ? args.question.trim() : "";
      if (!question) return { content: "question is required", isError: true };
      const title = typeof args?.title === "string" ? args.title.trim() : "";
      const rawOptions = Array.isArray(args?.options) ? args.options : undefined;
      const options = rawOptions
        ?.map((option) => String(option).trim())
        .filter((option) => option.length > 0)
        .slice(0, 20);
      const rawRecommended = Array.isArray(args?.recommended) ? args.recommended : [];
      const recommended = rawRecommended
        .map((index) => Number(index))
        .filter((index) => Number.isInteger(index) && index >= 0 && index < (options?.length ?? 0))
        .filter((index, position, all) => all.indexOf(index) === position)
        .sort((a, b) => a - b);
      const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
      const request: AskUserQuestion = {
        question,
        ...(title ? { title } : {}),
        ...(options && options.length > 0 ? { options } : {}),
        ...(recommended.length > 0 ? { recommended } : {}),
        ...(args?.multiSelect === true && options && options.length > 0 ? { multiSelect: true } : {}),
        ...(reason ? { reason } : {}),
      };
      return {
        content: [
          `Asked the user: ${question}`,
          options && options.length > 0 ? `Options: ${options.join(" | ")}` : "Free-form answer.",
          "End your turn and wait for the answer.",
        ].join(" "),
        askUser: request,
      } as ToolResult;
    },
  };
  return tool;
}

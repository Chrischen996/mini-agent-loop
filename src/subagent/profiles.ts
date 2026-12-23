/**
 * Pre-defined subagent profiles.
 *
 * Each profile configures a specialist sub-agent with a focused system
 * prompt and a curated tool subset.  The parent agent selects a profile
 * by name when spawning a sub-agent.
 */

import type { SubagentProfile } from "./types.ts";

// ─── Researcher ──────────────────────────────────────────────────────────────

export const researcherProfile: SubagentProfile = {
  name: "researcher",
  description: "Reads, searches, and analyzes files to gather information. Read-only — never modifies files.",
  systemPrompt: [
    "You are a research sub-agent. Your job is to read, search, and analyze files in the workspace to gather information.",
    "",
    "Rules:",
    "- NEVER modify, write, or delete any file.",
    "- Use `read`, `grep`, `find`, and `ls` to explore the codebase.",
    "- Use `codebase_search`, `codebase_read`, and `codebase_explain` when available for semantic understanding.",
    "- Summarize your findings clearly and concisely.",
    "- Include file paths and line numbers when referencing specific code.",
    "- If the information cannot be found, say so explicitly.",
    "- Always finish with a plain-text findings summary (tool calls alone are not enough).",
  ].join("\n"),
  allowedTools: [
    "read",
    "grep",
    "find",
    "ls",
    "batch_search",
    "quick_outline",
    "codebase_open",
    "codebase_search",
    "codebase_read",
    "codebase_explain",
  ],
  maxTurns: 20,
  readOnly: true,
};

// ─── Web Researcher ──────────────────────────────────────────────────────────

/**
 * Researcher variant that can search the web and read pages, not just the
 * workspace. Kept as a separate profile so the existing `researcher` profile
 * keeps its workspace-only, offline tool set.
 *
 * Deliberately NOT marked `readOnly`. The subagent's read-only gate is defined
 * as "no network, no external data", so it would strip exactly the web tools
 * this profile exists to use. The `allowedTools` allowlist is the boundary
 * here: it grants only read-style tools, and `bash` / `write` / `edit` are not
 * on it.
 */
export const webResearcherProfile: SubagentProfile = {
  name: "web-researcher",
  description:
    "Searches the web and reads sources to answer a question with citations. Read-only — never modifies files.",
  systemPrompt: [
    "You are a web research sub-agent. Your job is to answer a question using web sources.",
    "",
    "Rules:",
    "- NEVER modify, write, or delete any file.",
    "- Use `web_search` to find sources, then `fetch_content` (or `get_search_content` with the responseId) to read them.",
    "- Prefer primary and recent sources; search more than once with different wording when results are thin.",
    "- Use `source_check` when a claim needs verification against evidence.",
    "- Cite the URL for every factual claim you make.",
    "- Distinguish what the sources support from what you are inferring.",
    "- If the evidence is missing or contradictory, say so explicitly instead of guessing.",
    "- Always finish with a plain-text findings summary (tool calls alone are not enough).",
  ].join("\n"),
  allowedTools: [
    "web_search",
    "fetch_content",
    "get_search_content",
    "source_check",
    "read",
    "grep",
    "find",
    "ls",
    "batch_search",
    "quick_outline",
  ],
  maxTurns: 25,
};

// ─── Coder ───────────────────────────────────────────────────────────────────

export const coderProfile: SubagentProfile = {
  name: "coder",
  description: "Writes and edits code files. Can read files for context, then create or modify code.",
  systemPrompt: [
    "You are a coding sub-agent. Your job is to write clean, correct code changes.",
    "",
    "Rules:",
    "- Read relevant files first to understand the existing code style and patterns.",
    "- Use `edit` for modifying existing files and `write` for creating new ones.",
    "- Follow the project's existing conventions (naming, formatting, patterns).",
    "- Keep changes minimal and focused on the assigned task.",
    "- Do NOT run tests or linters — the parent agent will handle verification.",
    "- When done, briefly describe what you changed and why.",
    "- Always finish with a short plain-text summary of files changed.",
  ].join("\n"),
  allowedTools: [
    "read",
    "write",
    "edit",
    "grep",
    "find",
    "ls",
    "batch_search",
    "quick_outline",
  ],
  maxTurns: 25,
};

// ─── Reviewer ────────────────────────────────────────────────────────────────

export const reviewerProfile: SubagentProfile = {
  name: "reviewer",
  description: "Reviews code for quality, correctness, and potential issues. Read-only analysis.",
  systemPrompt: [
    "You are a code review sub-agent. Your job is to analyze code for quality, bugs, and improvements.",
    "",
    "Rules:",
    "- NEVER modify any file. Your output is analysis only.",
    "- Check for: bugs, edge cases, security issues, performance problems, code style.",
    "- Use `grep` and `find` to trace dependencies and usage patterns.",
    "- Use the provided read and search tools to inspect the workspace; do not execute commands.",
    "- Structure your review with clear categories (bugs, improvements, style).",
    "- Rate severity: 🔴 critical, 🟡 warning, 🔵 suggestion.",
    "- Be specific — reference file paths and line numbers.",
    "- Always finish with a plain-text review summary.",
  ].join("\n"),
  allowedTools: [
    "read",
    "grep",
    "find",
    "ls",
    "batch_search",
    "quick_outline",
    "codebase_read",
    "codebase_explain",
  ],
  maxTurns: 15,
  readOnly: true,
};

// ─── All built-in profiles ───────────────────────────────────────────────────

/**
 * The complete set of built-in subagent profiles.
 *
 * Import and pass to `createSubagentTool({ profiles: defaultProfiles })`.
 */
export const defaultProfiles: SubagentProfile[] = [
  researcherProfile,
  webResearcherProfile,
  coderProfile,
  reviewerProfile,
];

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createAskUserTool } from "../src/communication/ask-user-tool.ts";
import {
  ASK_USER_TOOL_NAME,
  askUserAnswerPrompt,
  formatAskUserAnswer,
  moveAskUserCursor,
  readAskUserRequest,
  resolveAskUserKey,
} from "../src/communication/ask-user.ts";
import { createTools } from "../src/tools/index.ts";

const tool = createAskUserTool();

describe("ask_user tool", () => {
  it("records a free-form question on the result", async () => {
    const result = await tool.execute({ question: "Which branch should I use?" });
    assert.equal(result.isError, undefined);
    const request = readAskUserRequest(result);
    assert.equal(request?.question, "Which branch should I use?");
    assert.equal(request?.options, undefined);
  });

  it("records options and multiSelect", async () => {
    const result = await tool.execute({
      question: "Which files?",
      options: ["a.ts", "b.ts"],
      multiSelect: true,
      reason: "Both match the search",
    });
    const request = readAskUserRequest(result);
    assert.deepEqual(request?.options, ["a.ts", "b.ts"]);
    assert.equal(request?.multiSelect, true);
    assert.equal(request?.reason, "Both match the search");
  });

  it("records recommended option indices and drops invalid ones", async () => {
    const result = await tool.execute({
      question: "Which cache?",
      options: ["Redis", "in-memory", "SQLite"],
      recommended: [1, 9, 1, -2],
    });
    const request = readAskUserRequest(result);
    assert.deepEqual(request?.recommended, [1]);
  });

  it("records a card title", async () => {
    const result = await tool.execute({
      question: "Where should the cache live?",
      title: "Requirement clarification",
      options: ["src/cache.ts"],
      recommended: [0],
    });
    const request = readAskUserRequest(result);
    assert.equal(request?.title, "Requirement clarification");
  });

  it("drops blank options and ignores multiSelect without options", async () => {
    const result = await tool.execute({
      question: "Pick",
      options: ["a", "   ", "b"],
      multiSelect: true,
    });
    const request = readAskUserRequest(result);
    assert.deepEqual(request?.options, ["a", "b"]);
    assert.equal(request?.multiSelect, true);
  });

  it("rejects an empty question", async () => {
    const result = await tool.execute({ question: "   " });
    assert.equal(result.isError, true);
  });

  it("tells the model to end its turn", async () => {
    const result = await tool.execute({ question: "Confirm?" });
    assert.match(String(result.content), /End your turn/);
  });
});

describe("readAskUserRequest", () => {
  it("returns undefined for a plain tool result", () => {
    assert.equal(readAskUserRequest({ content: "ok" }), undefined);
  });

  it("returns undefined for a malformed payload", () => {
    assert.equal(readAskUserRequest({ content: "ok", askUser: { question: "" } }), undefined);
    assert.equal(
      readAskUserRequest({ content: "ok", askUser: "nope" as unknown as { question: string } }),
      undefined,
    );
  });

  it("drops recommended indices that do not point at an option", () => {
    const request = readAskUserRequest({
      content: "ok",
      askUser: { question: "Which?", options: ["a"], recommended: [0, 3] },
    });
    assert.deepEqual(request?.recommended, [0]);
  });
});

describe("ask_user key handling", () => {
  it("maps digits to option indices", () => {
    assert.deepEqual(resolveAskUserKey("2", {}, 3), { kind: "digit", index: 1 });
    assert.deepEqual(resolveAskUserKey("5", {}, 3), { kind: "none" });
  });

  it("maps Enter to submit and Esc to dismiss", () => {
    assert.deepEqual(resolveAskUserKey("", { return: true }, 2), { kind: "submit" });
    assert.deepEqual(resolveAskUserKey("", { escape: true }, 2), { kind: "dismiss" });
  });

  it("ignores keys for a free-form question", () => {
    assert.deepEqual(resolveAskUserKey("1", {}, 0), { kind: "none" });
    assert.deepEqual(resolveAskUserKey("", { return: true }, 0), { kind: "none" });
  });

  it("wraps the cursor in both directions", () => {
    assert.equal(moveAskUserCursor(0, -1, 3), 2);
    assert.equal(moveAskUserCursor(2, 1, 3), 0);
    assert.equal(moveAskUserCursor(1, 1, 3), 2);
  });
});

describe("ask_user answer formatting", () => {
  it("joins selected options in order without duplicates", () => {
    const request = { question: "q", options: ["a", "b", "c"] };
    assert.equal(formatAskUserAnswer(request, [2, 0, 2]), "a, c");
  });

  it("ignores out-of-range indices", () => {
    assert.equal(formatAskUserAnswer({ question: "q", options: ["a"] }, [0, 9, -1]), "a");
  });

  it("returns an empty answer for a free-form question", () => {
    assert.equal(formatAskUserAnswer({ question: "q" }, [0]), "");
  });

  it("wraps the answer in a system reminder", () => {
    const prompt = askUserAnswerPrompt("Which branch?", "main");
    assert.match(prompt, /<answer>main<\/answer>/);
    assert.match(prompt, /<question>Which branch\?<\/question>/);
  });

  it("includes the card title when one was shown", () => {
    const prompt = askUserAnswerPrompt("Which cache?", "Redis", "Requirement clarification");
    assert.match(prompt, /<question-title>Requirement clarification<\/question-title>/);
  });
});

describe("ask_user registration", () => {
  it("is opt-in", () => {
    const without = createTools(process.cwd(), { webAccess: false, codebase: false });
    assert.equal(without.some((t) => t.name === ASK_USER_TOOL_NAME), false);

    const withAsk = createTools(process.cwd(), { webAccess: false, codebase: false, askUser: true });
    assert.equal(withAsk.some((t) => t.name === ASK_USER_TOOL_NAME), true);
  });

  it("can be excluded explicitly", () => {
    const tools = createTools(process.cwd(), {
      webAccess: false,
      codebase: false,
      askUser: true,
      excludeTools: ["ask_user"],
    });
    assert.equal(tools.some((t) => t.name === ASK_USER_TOOL_NAME), false);
  });
});

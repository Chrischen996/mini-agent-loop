import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ASK_USER_BASE_ROWS,
  ASK_USER_VISIBLE_OPTIONS,
  ASK_USER_OTHER_LABEL,
  askUserCardRows,
  askUserOptionRows,
  formatAskUserOptionRow,
  formatAskUserOtherRow,
} from "../src/tui/ask-user-card-metrics.ts";
import { askUserRenderLines } from "../src/tui/terminal-overlay-lines.ts";
import type { PendingQuestionState } from "../src/tui/state.ts";

const pending = (overrides: Partial<PendingQuestionState> = {}): PendingQuestionState => ({
  question: "Which file?",
  cursor: 0,
  selected: [],
  ...overrides,
});

describe("askUserCardRows", () => {
  it("is zero without a pending question", () => {
    assert.equal(askUserCardRows(undefined), 0);
  });

  it("counts a free-form question at the base", () => {
    assert.equal(askUserCardRows(pending()), ASK_USER_BASE_ROWS);
  });

  it("adds one row per option up to the visible cap", () => {
    assert.equal(askUserCardRows(pending({ options: ["a", "b"] })), ASK_USER_BASE_ROWS + 3);
    const many = Array.from({ length: 20 }, (_, i) => `o${i}`);
    assert.equal(
      askUserCardRows(pending({ options: many })),
      ASK_USER_BASE_ROWS + ASK_USER_VISIBLE_OPTIONS + 1,
    );
  });

  it("adds a row for the reason", () => {
    assert.equal(askUserCardRows(pending({ reason: "because" })), ASK_USER_BASE_ROWS + 1);
    assert.equal(
      askUserCardRows(pending({ options: ["a"], reason: "because" })),
      ASK_USER_BASE_ROWS + 3,
    );
  });
});

describe("askUserOtherRow", () => {
  it("numbers the synthetic row after the options and marks it active", () => {
    assert.equal(formatAskUserOtherRow(true, 2), `❯ 3. ${ASK_USER_OTHER_LABEL}`);
    assert.equal(formatAskUserOtherRow(false, 2), `  3. ${ASK_USER_OTHER_LABEL}`);
  });

  it("is rendered in both row-model paths", () => {
    assert.ok(askUserRenderLines(pending({ options: ["a", "b"], cursor: 2 }), 80)
      .some((line) => line.text.includes(ASK_USER_OTHER_LABEL)));
  });
});

describe("askUserOptionRows", () => {
  it("shows the whole list when it fits", () => {
    assert.deepEqual(askUserOptionRows(["a", "b", "c"], 1), { start: 0, end: 3 });
  });

  it("keeps the cursor visible at the head of a long list", () => {
    const options = Array.from({ length: 10 }, (_, i) => `o${i}`);
    assert.deepEqual(askUserOptionRows(options, 0), { start: 0, end: 6 });
    assert.deepEqual(askUserOptionRows(options, 4), { start: 0, end: 6 });
  });

  it("slides the window to follow the cursor", () => {
    const options = Array.from({ length: 10 }, (_, i) => `o${i}`);
    const { start, end } = askUserOptionRows(options, 8);
    assert.equal(end - start, 6);
    assert.ok(start <= 8 && 8 < end);
  });

  it("clamps to the tail for the last cursor rows", () => {
    const options = Array.from({ length: 10 }, (_, i) => `o${i}`);
    assert.deepEqual(askUserOptionRows(options, 9), { start: 4, end: 10 });
  });
});

describe("formatAskUserOptionRow", () => {
  it("marks the active row and numbers from one", () => {
    assert.equal(formatAskUserOptionRow("alpha", 1, true, false, false), "❯ 2. alpha");
    assert.equal(formatAskUserOptionRow("alpha", 1, false, false, false), "  2. alpha");
  });

  it("renders checkboxes only for multi-select", () => {
    assert.equal(formatAskUserOptionRow("a", 0, false, true, true), "  [x] 1. a");
    assert.equal(formatAskUserOptionRow("a", 0, false, true, false), "  [ ] 1. a");
    assert.equal(formatAskUserOptionRow("a", 0, false, undefined, true), "  1. a");
  });

  it("marks only recommended options with a star", () => {
    assert.equal(formatAskUserOptionRow("a", 0, false, false, false, true), "  1. ★ a");
    assert.equal(formatAskUserOptionRow("b", 1, true, false, false, false), "❯ 2. b");
  });

  it("keeps the star beside a multi-select checkbox", () => {
    assert.equal(formatAskUserOptionRow("a", 0, false, true, true, true), "  [x] 1. ★ a");
  });

  it("uses a custom card title without changing the row budget", () => {
    const question = pending({ title: "Requirement clarification", options: ["a"] });
    const rows = askUserRenderLines(question, 80);
    assert.match(rows[0]!.text, /Requirement clarification/);
    assert.equal(rows.length, askUserCardRows(question));
    assert.equal(rows[0]?.text.includes("? Requirement clarification"), true);
    assert.equal(rows.find((line) => line.key === "ask-user-question")?.bold, true);
  });

  it("shows the coder model command on a free-form spec clarification", () => {
    const question = pending({ workflow: "specdev-clarification" });
    const rows = askUserRenderLines(question, 80);
    const hint = rows.find((line) => line.key === "ask-user-hint")?.text;
    assert.match(hint ?? "", /\/specdev-model <model>/);
    assert.equal(rows.length, askUserCardRows(question));
  });
});

describe("recommended options", () => {
  it("renders the star and hint in the row model", () => {
    const rows = askUserRenderLines(
      pending({ options: ["Redis", "SQLite"], recommended: [1], cursor: 1 }),
      80,
    );
    const text = rows.map((line) => line.text).join("\n");
    assert.match(text, /2\. ★ SQLite/);
    assert.match(text, /★ SQLite/);
    assert.equal(rows.find((line) => line.key === "ask-user-option-1")?.background, "selection");
    assert.equal(rows.find((line) => line.key === "ask-user-option-1")?.bold, true);
    assert.equal(rows.find((line) => line.key === "ask-user-options")?.text.includes("Choose an option"), true);
  });
});

describe("row model agrees with the budget", () => {
  const cases: Array<[string, PendingQuestionState]> = [
    ["free-form", pending()],
    ["two options", pending({ options: ["a", "b"] })],
    ["options + reason", pending({ options: ["a", "b", "c"], reason: "why" })],
    ["multi-select", pending({ options: ["a", "b"], multiSelect: true, selected: [1], cursor: 1 })],
    ["capped list", pending({ options: Array.from({ length: 20 }, (_, i) => `o${i}`), cursor: 19 })],
  ];

  for (const [name, question] of cases) {
    it(`renders exactly askUserCardRows lines for ${name}`, () => {
      const rows = askUserRenderLines(question, 80);
      assert.equal(rows.length, askUserCardRows(question), `${name} drifted`);
    });
  }

  it("returns no rows without a question", () => {
    assert.deepEqual(askUserRenderLines(undefined, 80), []);
  });
});

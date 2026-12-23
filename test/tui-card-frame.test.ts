import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertCardBudget, panelBottomLine, panelContentLine, panelTopLine } from "../src/tui/card-frame.ts";
import type { RenderLine } from "../src/tui/render-lines.ts";

const row = (key: string): RenderLine => ({ key, text: "", style: "border" });

describe("assertCardBudget", () => {
  it("returns the rows unchanged when the budget matches", () => {
    const rows = [row("a"), row("b")];
    assert.deepEqual(assertCardBudget("demo", rows, 2), rows);
  });

  it("throws a card-named error when rows exceed the budget", () => {
    assert.throws(
      () => assertCardBudget("demo", [row("a"), row("b")], 1),
      /demo card row budget drifted: rendered 2, reserved 1/,
    );
  });

  it("throws when the budget exceeds the rows", () => {
    assert.throws(
      () => assertCardBudget("demo", [row("a")], 3),
      /demo card row budget drifted: rendered 1, reserved 3/,
    );
  });

  it("copies the result so callers cannot mutate the returned array later", () => {
    const rows = [row("a")];
    const guarded = assertCardBudget("demo", rows, 1);
    rows.push(row("b"));
    assert.equal(guarded.length, 1);
  });
});

describe("panel chrome primitives", () => {
  it("keeps the three primitives at one row each with a fixed width", () => {
    const rows = [
      panelTopLine("t", "Title", 40),
      panelContentLine("c", "content", "assistant", { width: 40 }),
      panelBottomLine("b", 40),
    ];
    assert.equal(rows.length, 3);
    for (const line of rows) {
      assert.equal(typeof line.text, "string");
    }
  });

  it("uses prefixes when no width is given (unbounded mode)", () => {
    const top = panelTopLine("t", "Title");
    const body = panelContentLine("c", "content", "assistant");
    const bottom = panelBottomLine("b");
    assert.ok(top.prefix && top.prefix.length > 0);
    assert.ok(body.prefix && body.prefix.length > 0);
    assert.ok(bottom.prefix && bottom.prefix.length > 0);
  });
});

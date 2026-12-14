/**
 * Cache hit-rate display calibration tests (SPEC: 修正 TUI 状态行 Cache N% 口径).
 *
 * The numerator (cacheReadTokens) and denominator (promptTokens) shown in the
 * status line must always come from the same turn's usage. These tests pin:
 *  1. The percentage formula: round(cacheRead / promptTokens * 100).
 *  2. Defect 1: a new assistant usage without cache fields clears the stale
 *     numerator instead of pairing it with the new denominator.
 *  3. Defect 2: context compaction resets the numerator.
 *  4. Defect 3: model switch clears the numerator, and the status line never
 *     renders a Cache segment when the denominator is missing.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, tuiReducer } from "../src/tui/state.ts";
import { buildStatusSegments } from "../src/tui/status-line.ts";
import type { TuiState } from "../src/tui/state/types.ts";

/** Map TUI state to status-line input exactly like terminal-render-model.ts. */
function segmentsForState(state: TuiState, width = 120) {
  return buildStatusSegments({
    modelName: state.modelName,
    permissionMode: state.permissionMode,
    thinkingLevel: undefined,
    contextTokens: state.contextTokens,
    busy: state.busy,
    status: state.status,
    cacheReadTokens: state.cacheReadTokens,
    promptTokens: state.contextTokens,
    width,
  });
}

function cacheSegmentText(segments: ReturnType<typeof buildStatusSegments>): string | undefined {
  const cache = segments.find((segment) => segment.text.includes("Cache"));
  return cache?.text;
}

describe("cache hit-rate display calibration", () => {
  it("shows Cache 25% (250) when usage pairs numerator and denominator", () => {
    let state = createInitialState("model");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "answer" },
        usage: { promptTokens: 1000, inputTokens: 750, completionTokens: 50, totalTokens: 1050, cacheReadTokens: 250 },
      },
    });

    assert.equal(state.contextTokens, 1000);
    assert.equal(state.cacheReadTokens, 250);
    const text = cacheSegmentText(segmentsForState(state));
    assert.equal(text, "Cache 25% (250)");
  });

  it("does not pair a stale numerator with the new denominator when the next usage omits cache fields", () => {
    let state = createInitialState("model");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "first" },
        usage: { promptTokens: 1000, inputTokens: 500, completionTokens: 50, totalTokens: 1050, cacheReadTokens: 500 },
      },
    });
    assert.equal(state.cacheReadTokens, 500);

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "second" },
        usage: { promptTokens: 2000, inputTokens: 2000, completionTokens: 50, totalTokens: 2050 },
      },
    });

    // The stale numerator must not survive into the new turn's pairing.
    assert.equal(state.cacheReadTokens, undefined);
    assert.equal(state.contextTokens, 2000);
    assert.equal(cacheSegmentText(segmentsForState(state)), undefined);
  });

  it("resets the cache numerator after context compaction", () => {
    let state = createInitialState("model");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "answer" },
        usage: { promptTokens: 1000, inputTokens: 750, completionTokens: 50, totalTokens: 1050, cacheReadTokens: 250 },
      },
    });
    assert.equal(state.cacheReadTokens, 250);

    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: { type: "context_compacted", beforeTokens: 1000, afterTokens: 400, reason: "threshold" },
    });

    assert.equal(state.contextTokens, 400);
    assert.equal(state.cacheReadTokens, undefined);
    assert.equal(cacheSegmentText(segmentsForState(state)), undefined);
  });

  it("clears the cache numerator on model switch", () => {
    let state = createInitialState("model-a");
    state = tuiReducer(state, {
      type: "LOOP_EVENT",
      event: {
        type: "assistant",
        message: { role: "assistant", content: "answer" },
        usage: { promptTokens: 1000, inputTokens: 750, completionTokens: 50, totalTokens: 1050, cacheReadTokens: 250 },
      },
    });
    assert.equal(state.cacheReadTokens, 250);

    state = tuiReducer(state, { type: "MODEL_CHANGED", modelName: "model-b" });

    assert.equal(state.contextTokens, 0);
    assert.equal(state.cacheReadTokens, undefined);
    assert.equal(cacheSegmentText(segmentsForState(state)), undefined);
  });

  it("never renders a Cache segment when the denominator is missing or zero", () => {
    // Stale numerator with no denominator: no percentage and no token fallback.
    const noDenominator = buildStatusSegments({
      modelName: "model",
      permissionMode: "plan",
      contextTokens: 0,
      busy: false,
      cacheReadTokens: 500,
      promptTokens: undefined,
      width: 120,
    });
    assert.equal(cacheSegmentText(noDenominator), undefined);

    // Zero denominator must not divide by zero either.
    const zeroDenominator = buildStatusSegments({
      modelName: "model",
      permissionMode: "plan",
      contextTokens: 0,
      busy: false,
      cacheReadTokens: 500,
      promptTokens: 0,
      width: 120,
    });
    assert.equal(cacheSegmentText(zeroDenominator), undefined);
  });
});

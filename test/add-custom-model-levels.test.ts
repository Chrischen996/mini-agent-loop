import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReasoningLevels, parseThinkingLevel, defaultLevelFor } from "../src/tui/features/model-profile/add-custom-model.ts";

test("parseReasoningLevels handles yes/no/all/list", () => {
  assert.deepEqual(parseReasoningLevels("no"), { reasoning: false });
  assert.deepEqual(parseReasoningLevels(""), { reasoning: true, levels: ["minimal", "low", "medium", "high"] });
  assert.equal((parseReasoningLevels("all") as { levels: string[] }).levels.length, 7);
  assert.deepEqual(parseReasoningLevels("max, low high"), { reasoning: true, levels: ["low", "high", "max"] });
  assert.equal(parseReasoningLevels("low,bogus"), null);
});

test("parseThinkingLevel is restricted to enabled levels", () => {
  assert.equal(parseThinkingLevel("max", ["low", "high"]), null);
  assert.equal(parseThinkingLevel("off", ["low", "high"]), "off");
  assert.equal(parseThinkingLevel("", ["low", "max"]), "max");
  assert.equal(defaultLevelFor(["low", "high", "ultra"]), "high");
});

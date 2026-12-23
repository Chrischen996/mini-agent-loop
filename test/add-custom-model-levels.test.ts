import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INITIAL_CUSTOM_MODEL_SETUP,
  customModelChoiceOptions,
  defaultChoiceIndex,
  parseCustomProviderProtocol,
  parseReasoningLevels,
  parseThinkingLevel,
  defaultLevelFor,
} from "../src/tui/features/model-profile/add-custom-model.ts";
import { API_PROTOCOL_CHOICES, MODEL_PROTOCOL_CHOICES, parseModelProtocol } from "../src/tui/model-protocol-choices.ts";

test("custom model protocol step offers selectable API formats after the API key", () => {
  const protocolStep = { ...INITIAL_CUSTOM_MODEL_SETUP, field: "protocol" as const };
  assert.deepEqual(customModelChoiceOptions(protocolStep).map(({ value, label }) => [value, label]), [
    ["openai-completions", "Chat Completions"],
    ["openai-responses", "Responses"],
    ["anthropic-messages", "Messages"],
  ]);
  assert.equal(defaultChoiceIndex(protocolStep), 0);
  assert.equal(parseCustomProviderProtocol("responses"), "openai-responses");
  assert.equal(parseCustomProviderProtocol("messages"), "anthropic-messages");
});

test("custom model and All models menus share one API protocol definition", () => {
  assert.deepEqual(
    MODEL_PROTOCOL_CHOICES.slice(1).map(({ value, label, description }) => ({ value, label, description })),
    API_PROTOCOL_CHOICES.map(({ gatewayValue: value, label, description }) => ({ value, label, description })),
  );
  assert.equal(parseModelProtocol("openai-responses")?.value, "openai-responses");
});

test("reasoning and thinking levels are selectable choices", () => {
  const reasoningStep = { ...INITIAL_CUSTOM_MODEL_SETUP, field: "reasoning" as const };
  assert.deepEqual(customModelChoiceOptions(reasoningStep).map(({ value }) => value), ["no", "yes"]);

  const levelStep = {
    ...INITIAL_CUSTOM_MODEL_SETUP,
    field: "thinkingLevel" as const,
    reasoning: true,
    reasoningLevels: ["low", "high"] as Array<"low" | "high">,
    thinkingLevel: "high" as const,
  };
  assert.deepEqual(customModelChoiceOptions(levelStep).map(({ value }) => value), ["off", "low", "high"]);
  assert.equal(defaultChoiceIndex(levelStep), 2);
});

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

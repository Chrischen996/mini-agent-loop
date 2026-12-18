import { test } from "node:test";
import assert from "node:assert/strict";
import { customProviderModels } from "../src/models.ts";
import { getThinkingLevelChoicesForModel } from "../src/think-intensity.ts";

test("levels enabled in the add-custom-model wizard are the Effort choices for the saved model", () => {
  const models = customProviderModels({
    team: {
      displayName: "team",
      baseUrl: "https://gateway.example/v1",
      protocol: "openai-completions",
      apiKey: "k",
      models: [{
        id: "reasoner",
        reasoning: true,
        reasoningEfforts: { off: null, minimal: "minimal", low: "low", high: "high" },
        defaultThinkingLevel: "high",
      }],
    },
  } as never);
  const model = models.find((entry) => entry.id === "reasoner");
  assert.ok(model);
  assert.deepEqual(getThinkingLevelChoicesForModel(model), ["minimal", "low", "high"]);
});

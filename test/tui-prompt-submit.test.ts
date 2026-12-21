/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolvePromptSubmit, type PromptSubmitState } from "../src/tui/session/prompt-submit.ts";
import { findExactModelReferenceMatch, getAllModels } from "../src/models.ts";
import { INITIAL_CUSTOM_MODEL_SETUP } from "../src/tui/features/model-profile/add-custom-model.ts";

const base: PromptSubmitState = {
  value: "hello",
  acMode: null,
  acIndex: 0,
  modelPickerSection: "catalog",
  cmdCandidates: [],
  configuredModelCandidates: [],
  modelCandidates: [],
  diffFiles: [],
  sessionCandidates: [],
  sessionLoading: false,
};

const state = (overrides: Partial<PromptSubmitState>): PromptSubmitState => ({ ...base, ...overrides });

describe("resolvePromptSubmit", () => {
  it("submits plain text and records it in input history", () => {
    assert.deepEqual(resolvePromptSubmit(state({})), {
      kind: "submit",
      value: "hello",
      recordHistory: true,
    });
  });

  it("resumes the highlighted saved session when Enter lands on the picker", () => {
    assert.deepEqual(
      resolvePromptSubmit(state({
        acMode: "session-list",
        acIndex: 1,
        sessionCandidates: [{ id: "abc" }, { id: "def" }],
      })),
      { kind: "accept-session", index: 1 },
    );
  });

  it("swallows Enter while the session picker is still loading", () => {
    assert.deepEqual(
      resolvePromptSubmit(state({ acMode: "session-list", sessionLoading: true })),
      { kind: "ignore" },
    );
  });

  it("swallows Enter when the session picker has no candidates", () => {
    assert.deepEqual(
      resolvePromptSubmit(state({ acMode: "session-list", sessionCandidates: [] })),
      { kind: "ignore" },
    );
  });

  it("opens the highlighted workspace diff", () => {
    assert.deepEqual(
      resolvePromptSubmit(state({ acMode: "workspace-diff-files", diffFiles: ["src/a.ts", "src/b.ts"], acIndex: 1 })),
      { kind: "open-diff", path: "src/b.ts" },
    );
  });

  it("submits an exact slash command instead of reopening the palette", () => {
    const decision = resolvePromptSubmit(state({
      value: "/help",
      acMode: "command",
      cmdCandidates: [{ name: "help", usage: "/help", description: "" }],
    }));
    assert.deepEqual(decision, { kind: "submit", value: "/help", recordHistory: true });
  });

  it("completes a partially typed command", () => {
    const decision = resolvePromptSubmit(state({
      value: "/he",
      acMode: "command",
      cmdCandidates: [{ name: "help", usage: "/help", description: "" }],
    }));
    assert.deepEqual(decision, { kind: "accept-command" });
  });

  it("activates the highlighted saved profile from the configured section", () => {
    const decision = resolvePromptSubmit(state({
      value: "",
      acMode: "model-picker",
      modelPickerSection: "configured",
      configuredModelCandidates: [{ name: "work", model: "openai/gpt-4o" } as never],
    }));
    assert.deepEqual(decision, { kind: "activate-profile", name: "work" });
  });

  it("stays in the picker when the configured section has no query", () => {
    assert.deepEqual(
      resolvePromptSubmit(state({ value: "  ", acMode: "model-picker", modelPickerSection: "configured" })),
      { kind: "ignore" },
    );
  });

  it("restores the model command when the picker holds a bare typed reference", () => {
    // Pick a catalog reference the model resolver accepts, so this asserts the
    // bare-query path rather than catalog drift.
    const reference = getAllModels()
      .map((model) => `${model.provider}/${model.id}`)
      .find((candidate) => {
        const match = findExactModelReferenceMatch(candidate, getAllModels());
        return Boolean(match?.model && !match.ambiguous);
      });
    assert.ok(reference, "the catalog must contain at least one exact model reference");
    const decision = resolvePromptSubmit(state({ value: reference, acMode: "model-picker" }));
    assert.equal(decision.kind, "submit");
    assert.equal(decision.kind === "submit" ? decision.value : "", `/model ${reference}`);
  });

  it("selects the highlighted catalog model and forces its setup form", () => {
    const decision = resolvePromptSubmit(state({
      value: "",
      acMode: "model-picker",
      modelCandidates: ["openai/gpt-4o"],
    }));
    assert.deepEqual(decision, { kind: "select-model", reference: "openai/gpt-4o" });
  });

  it("opens the custom-model wizard from the Add custom model row", () => {
    const decision = resolvePromptSubmit(state({
      value: "",
      acMode: "model-picker",
      modelCandidates: ["add-custom-model", "openai/gpt-4o"],
    }));
    assert.deepEqual(decision, { kind: "add-custom-model" });
  });

  it("opens the custom-model wizard from the inline /model query", () => {
    for (const reference of ["add-custom-model", "custom/add-custom-model"]) {
      const decision = resolvePromptSubmit(state({
        value: `/model ${reference}`,
        acMode: "model",
        modelCandidates: [reference, "openai/gpt-4o"],
      }));
      assert.deepEqual(decision, { kind: "add-custom-model" });
    }
  });

  it("keeps a qualified Add custom model sentinel out of Configure model", () => {
    const decision = resolvePromptSubmit(state({
      value: "custom/add-custom-model",
      acMode: "model",
      modelCandidates: ["custom/add-custom-model"],
    }));
    assert.deepEqual(decision, { kind: "add-custom-model" });
  });

  it("submits custom-model form fields even when picker candidates are stale", () => {
    const decision = resolvePromptSubmit(state({
      value: "deepseek",
      acMode: "custom-model-setup",
      acIndex: 0,
      modelCandidates: ["add-custom-model", "openai/gpt-4o"],
    }));
    assert.deepEqual(decision, { kind: "submit", value: "deepseek", recordHistory: false });
  });

  it("submits the highlighted custom-model protocol option on Enter", () => {
    const decision = resolvePromptSubmit(state({
      value: "",
      acMode: "custom-model-setup",
      customModelSetup: {
        ...INITIAL_CUSTOM_MODEL_SETUP,
        field: "protocol",
        choiceIndex: 2,
      },
    }));
    assert.deepEqual(decision, { kind: "submit", value: "anthropic-messages", recordHistory: false });
  });

  it("submits the highlighted thinking level option on Enter", () => {
    const decision = resolvePromptSubmit(state({
      value: "",
      acMode: "custom-model-setup",
      customModelSetup: {
        ...INITIAL_CUSTOM_MODEL_SETUP,
        field: "thinkingLevel",
        reasoning: true,
        reasoningLevels: ["low", "high"],
        choiceIndex: 2,
      },
    }));
    assert.deepEqual(decision, { kind: "submit", value: "high", recordHistory: false });
  });
});

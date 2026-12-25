import type { LlmConfig } from "../llm/index.ts";
import { buildLlmConfigFromProfile } from "../llm/index.ts";
import { loadProfileStoreSync, resolveSubagentRoleLlmConfigs } from "../profile-store.ts";

/**
 * Resolve per-role LLM configs (`agent_type` bindings) from the profile store.
 * Invalid profiles are skipped silently so subagents fall back to the parent model.
 */
export function buildRoleLlmConfigs(parentLlm: LlmConfig): Record<string, LlmConfig> {
  const store = loadProfileStoreSync();
  if (!store) return {};
  const roleProfiles = resolveSubagentRoleLlmConfigs(store);
  const result: Record<string, LlmConfig> = {};
  for (const [role, profile] of Object.entries(roleProfiles)) {
    try {
      result[role] = buildLlmConfigFromProfile(parentLlm, profile);
    } catch {
      // profile invalid → skip, subagent falls back to parent model
    }
  }
  return result;
}

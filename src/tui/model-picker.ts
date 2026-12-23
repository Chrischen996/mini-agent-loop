import { listProfiles, loadProfileStore } from "../profile-store.ts";
import type { ModelRef } from "../models.ts";
import type { ProfileSummary } from "./types.ts";

export type ModelPickerSection = "configured" | "catalog";

/** Sentinel catalog row that opens the custom-provider wizard. */
export const ADD_CUSTOM_MODEL_ROW = "add-custom-model";

export function isAddCustomModelRow(value: string): boolean {
  const reference = value.trim().toLocaleLowerCase();
  return reference === ADD_CUSTOM_MODEL_ROW || reference === `custom/${ADD_CUSTOM_MODEL_ROW}`;
}

export async function loadConfiguredModelProfiles(): Promise<ProfileSummary[]> {
  try {
    const store = await loadProfileStore();
    return listProfiles(store).sort((left, right) =>
      Number(right.active) - Number(left.active) || left.name.localeCompare(right.name),
    );
  } catch {
    return [];
  }
}

export function filterConfiguredModelProfiles(
  profiles: readonly ProfileSummary[],
  query: string,
): ProfileSummary[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [...profiles];
  return profiles.filter((profile) =>
    `${profile.name} ${profile.model} ${profile.baseUrl}`.toLocaleLowerCase().includes(normalizedQuery),
  );
}

export function configuredModelRowText(profile: ProfileSummary): string {
  return `${profile.active ? "✓ " : ""}${profile.name} (${profile.model}) · ${profile.baseUrl}`;
}

export function configuredModelDetailText(profile: ProfileSummary): string {
  return `${profile.baseUrl} · key saved`;
}

/** Friendly model label for configuration chrome, falling back to provider/id. */
export function modelSetupLabel(model: Pick<ModelRef, "provider" | "id" | "displayName">): string {
  const reference = `${model.provider}/${model.id}`;
  return model.displayName ? `${reference} (${model.displayName})` : reference;
}

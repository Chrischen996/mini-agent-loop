import { listProfiles, loadProfileStore, loadProfileStoreSync } from "../profile-store.ts";
import type { ModelRef } from "../models.ts";
import type { ProfileSummary } from "./types.ts";

export type ModelPickerSection = "configured" | "catalog";

/** Window in which a second Ctrl+D confirms custom-provider deletion. */
export const PROVIDER_DELETE_CONFIRM_MS = 5_000;

/** Sentinel catalog row that opens the custom-provider wizard. */
export const ADD_CUSTOM_MODEL_ROW = "add-custom-model";

/** Return the linked custom provider id for a configured row, if any. */
export function customProviderForConfiguredProfile(
  profile: { providerName?: string } | undefined,
): string | undefined {
  const provider = profile?.providerName?.trim();
  return provider ? provider : undefined;
}

/** Count profiles linked to `provider` within a list of profile summaries. */
export function countProfilesForCustomProvider(
  profiles: readonly { providerName?: string }[],
  provider: string,
): number {
  const normalized = provider.trim();
  if (!normalized) return 0;
  return profiles.filter((profile) => profile.providerName?.trim() === normalized).length;
}

/** Load the number of saved profiles belonging to a custom provider from disk. */
export async function loadCustomProviderProfilesCount(provider: string): Promise<number> {
  const normalized = provider.trim();
  if (!normalized) return 0;
  try {
    const store = await loadProfileStore();
    return countProfilesForCustomProvider(Object.values(store.profiles), normalized);
  } catch {
    return 0;
  }
}

/**
 * Synchronous profile count for the Ctrl+D confirmation notice so the pending
 * confirmation is registered and announced in the same keypress (no async
 * window where a second Ctrl+D could be mistaken for a first one).
 */
export function customProviderProfilesCountSync(
  provider: string,
  fallbackProfiles: readonly { providerName?: string }[] = [],
): number {
  const normalized = provider.trim();
  if (!normalized) return 0;
  try {
    const store = loadProfileStoreSync();
    if (store) return countProfilesForCustomProvider(Object.values(store.profiles), normalized);
  } catch {
    // Fall back to the picker's in-memory list below.
  }
  return Math.max(1, countProfilesForCustomProvider(fallbackProfiles, normalized));
}

export function providerDeleteConfirmNotice(
  provider: string,
  count: number,
): { title: string; text: string } {
  return {
    title: "Delete custom provider?",
    text: `Press Ctrl+D again within 5s to remove provider "${provider}", all ${count} of its profiles, and its saved API key. Press Esc or do nothing to cancel.`,
  };
}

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
  return profile.keyless ? "no API key required" : "key saved";
}

/** Friendly model label for configuration chrome, falling back to provider/id. */
export function modelSetupLabel(model: Pick<ModelRef, "provider" | "id" | "displayName">): string {
  const reference = `${model.provider}/${model.id}`;
  return model.displayName ? `${reference} (${model.displayName})` : reference;
}

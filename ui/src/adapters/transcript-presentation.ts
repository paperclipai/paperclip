/**
 * Lightweight transcript presentation limits keyed by adapter type so chat
 * helpers do not statically pull in the full UI adapter registry (config forms,
 * Radix Select, onboarding dialogs, etc.).
 *
 * Seeded with built-in adapter overrides and kept in sync by `registerUIAdapter`
 * and `unregisterUIAdapter` when the full registry is loaded.
 */
export const ADAPTER_TRANSCRIPT_MAX_VISIBLE_ENTRIES: Readonly<Record<string, number>> = {
  kimi_local: 400,
};

const maxVisibleEntriesByAdapter = new Map<string, number>(
  Object.entries(ADAPTER_TRANSCRIPT_MAX_VISIBLE_ENTRIES),
);

export function setAdapterTranscriptMaxVisibleEntries(
  adapterType: string,
  maxVisibleEntries: number | undefined,
): void {
  if (typeof maxVisibleEntries === "number" && Number.isFinite(maxVisibleEntries)) {
    maxVisibleEntriesByAdapter.set(adapterType, maxVisibleEntries);
  } else {
    maxVisibleEntriesByAdapter.delete(adapterType);
  }
}

export function clearAdapterTranscriptMaxVisibleEntries(adapterType: string): void {
  maxVisibleEntriesByAdapter.delete(adapterType);
}

export function adapterTranscriptMaxVisibleEntries(
  adapterType: string | null | undefined,
): number | undefined {
  if (!adapterType) return undefined;
  return maxVisibleEntriesByAdapter.get(adapterType);
}

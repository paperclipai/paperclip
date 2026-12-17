const STORAGE_KEY = "paperclip:composer-effort";

type RememberedTaskRunSettings = { model: string | null; effort: string | null; effortModel: string };

function readPreference(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function writePreference(key: string, value: RememberedTaskRunSettings | string | null): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The current run setting still works without persistent storage.
  }
}

/** Undefined means no preference; null is the user's explicit Default choice. */
export function getLastComposerEffort(companyId: string): string | null | undefined {
  const value = readPreference(`${STORAGE_KEY}:${companyId}`);
  return value === null || typeof value === "string" ? value : undefined;
}

export function rememberComposerEffort(companyId: string, effort: string | null): void {
  writePreference(`${STORAGE_KEY}:${companyId}`, effort);
}

export function readRecentTaskRunSettings(scope: string): RememberedTaskRunSettings | undefined {
  const value = readPreference(`paperclip:task-run-settings:${scope}`) as Partial<RememberedTaskRunSettings> | null;
  if (value && (value.model === null || typeof value.model === "string")
    && (value.effort === null || typeof value.effort === "string") && typeof value.effortModel === "string") {
    return { model: value.model, effort: value.effort, effortModel: value.effortModel };
  }
}

export function rememberTaskRunSettings(scope: string, model: string | null, effort: string | null, effortModel: string): void {
  writePreference(`paperclip:task-run-settings:${scope}`, { model, effort, effortModel });
}

export function confirmTaskEffortModel(scope: string, remembered: RememberedTaskRunSettings, effortModel: string): void {
  if (remembered.effortModel === effortModel) return;
  const current = readRecentTaskRunSettings(scope);
  // Discovery can finish after another composer has saved a newer choice.
  if (current?.model === remembered.model && current.effort === remembered.effort && current.effortModel === remembered.effortModel) {
    rememberTaskRunSettings(scope, current.model, current.effort, effortModel);
  }
}

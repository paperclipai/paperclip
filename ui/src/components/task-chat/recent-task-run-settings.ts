import type { ComposerRunSettings } from "./composer-run-settings";

type RememberedSettings = Pick<ComposerRunSettings, "model" | "effort"> & { effortModel: string };

export function readRecentTaskRunSettings(scope: string): RememberedSettings | undefined {
  try {
    const raw = localStorage.getItem(`paperclip:task-run-settings:${scope}`);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as Partial<RememberedSettings> | null;
    if (value && (value.model === null || typeof value.model === "string")
      && (value.effort === null || typeof value.effort === "string") && typeof value.effortModel === "string") {
      return { model: value.model, effort: value.effort, effortModel: value.effortModel };
    }
  } catch {
    return undefined;
  }
}

export function rememberTaskRunSettings(scope: string, { model, effort, effortModel }: RememberedSettings): void {
  try {
    localStorage.setItem(`paperclip:task-run-settings:${scope}`, JSON.stringify({ model, effort, effortModel }));
  } catch {
    return;
  }
}

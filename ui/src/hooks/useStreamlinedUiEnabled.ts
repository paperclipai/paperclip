import type { InstanceExperimentalSettings } from "@paperclipai/shared";

/** @deprecated Compatibility helper only. Streamlined UI is always enabled. */
export function resolveStreamlinedUiEnabled(
  _settings?:
    | Pick<InstanceExperimentalSettings, "enableStreamlinedUi">
    | null
    | undefined,
): boolean {
  return true;
}

/** @deprecated Compatibility hook only. Streamlined UI is always enabled. */
export function useStreamlinedUiEnabled(): { enabled: boolean; loaded: boolean } {
  return { enabled: true, loaded: true };
}

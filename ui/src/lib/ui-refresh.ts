import { DEVICE_STORAGE_KEYS } from "./device-storage";

function readLegacyUi() {
  try {
    return window.localStorage.getItem(DEVICE_STORAGE_KEYS.legacyUi) === "true";
  } catch {
    return false;
  }
}

export const uiRefresh = !readLegacyUi();

export function saveLegacyUi(enabled: boolean) {
  window.localStorage.setItem(DEVICE_STORAGE_KEYS.legacyUi, String(enabled));
}

export function uiStyle(production: string, refresh: string) {
  return uiRefresh ? refresh : production;
}

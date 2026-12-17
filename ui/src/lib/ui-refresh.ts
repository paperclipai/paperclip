import { DEVICE_STORAGE_KEYS } from "./device-storage";

function readUiRefresh() {
  try {
    return window.localStorage.getItem(DEVICE_STORAGE_KEYS.uiRefresh) === "true";
  } catch {
    return false;
  }
}

export const uiRefresh = readUiRefresh();

export function saveUiRefresh(enabled: boolean) {
  window.localStorage.setItem(DEVICE_STORAGE_KEYS.uiRefresh, String(enabled));
}

export function uiStyle(production: string, refresh: string) {
  return uiRefresh ? refresh : production;
}

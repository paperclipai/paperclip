import { useSyncExternalStore } from "react";
import { DEVICE_STORAGE_KEYS } from "./device-storage";

const listeners = new Set<() => void>();

export function readExperimentalMinichat(): boolean {
  try {
    return window.localStorage.getItem(DEVICE_STORAGE_KEYS.experimentalMinichat) === "true";
  } catch {
    return false;
  }
}

export function saveExperimentalMinichat(enabled: boolean): void {
  window.localStorage.setItem(DEVICE_STORAGE_KEYS.experimentalMinichat, String(enabled));
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeExperimentalMinichat(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === DEVICE_STORAGE_KEYS.experimentalMinichat) {
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useExperimentalMinichat(): boolean {
  return useSyncExternalStore(
    subscribeExperimentalMinichat,
    readExperimentalMinichat,
    () => false,
  );
}

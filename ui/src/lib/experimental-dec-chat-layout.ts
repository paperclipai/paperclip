import { useSyncExternalStore } from "react";
import { DEVICE_STORAGE_KEYS } from "./device-storage";

const listeners = new Set<() => void>();

export function readExperimentalDecChatLayout(): boolean {
  try {
    return window.localStorage.getItem(DEVICE_STORAGE_KEYS.experimentalDecChatLayout) === "true";
  } catch {
    return false;
  }
}

export function saveExperimentalDecChatLayout(enabled: boolean): void {
  window.localStorage.setItem(DEVICE_STORAGE_KEYS.experimentalDecChatLayout, String(enabled));
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeExperimentalDecChatLayout(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === DEVICE_STORAGE_KEYS.experimentalDecChatLayout) {
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useExperimentalDecChatLayout(): boolean {
  return useSyncExternalStore(
    subscribeExperimentalDecChatLayout,
    readExperimentalDecChatLayout,
    () => false,
  );
}

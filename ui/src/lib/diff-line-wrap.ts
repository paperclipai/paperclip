import { useCallback, useSyncExternalStore } from "react";
import { DEVICE_STORAGE_KEYS } from "./device-storage";

const listeners = new Set<() => void>();
let fallbackValue = false;
let inMemoryOverride: boolean | null = null;

export function readDiffLineWrap(): boolean {
  if (inMemoryOverride !== null) {
    return inMemoryOverride;
  }
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return fallbackValue;
    }
    return window.localStorage.getItem(DEVICE_STORAGE_KEYS.diffLineWrap) === "true";
  } catch {
    return fallbackValue;
  }
}

export function saveDiffLineWrap(enabled: boolean): void {
  fallbackValue = enabled;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(DEVICE_STORAGE_KEYS.diffLineWrap, String(enabled));
      inMemoryOverride = null;
    } else {
      inMemoryOverride = enabled;
    }
  } catch {
    // Keep the in-memory preference for this session when storage is unavailable or full.
    inMemoryOverride = enabled;
  }
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeDiffLineWrap(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === DEVICE_STORAGE_KEYS.diffLineWrap) {
      inMemoryOverride = null;
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useDiffLineWrap() {
  const wrapLines = useSyncExternalStore(
    subscribeDiffLineWrap,
    readDiffLineWrap,
    () => false,
  );
  const setWrapLines = useCallback((next: boolean) => {
    saveDiffLineWrap(next);
  }, []);
  const toggleWrapLines = useCallback(() => {
    saveDiffLineWrap(!readDiffLineWrap());
  }, []);
  return { wrapLines, setWrapLines, toggleWrapLines };
}

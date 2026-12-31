import { useCallback, useSyncExternalStore } from "react";
import { DEVICE_STORAGE_KEYS } from "./device-storage";

const DEFAULT_GALLERY_AUTOPLAY_VIDEOS = true;
const listeners = new Set<() => void>();
let fallbackValue = DEFAULT_GALLERY_AUTOPLAY_VIDEOS;
let inMemoryOverride: boolean | null = null;

export function readGalleryAutoplayVideos(): boolean {
  if (inMemoryOverride !== null) {
    return inMemoryOverride;
  }
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return fallbackValue;
    }
    return window.localStorage.getItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos) !== "false";
  } catch {
    return fallbackValue;
  }
}

export function saveGalleryAutoplayVideos(enabled: boolean): void {
  fallbackValue = enabled;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos, String(enabled));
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

export function subscribeGalleryAutoplayVideos(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === DEVICE_STORAGE_KEYS.galleryAutoplayVideos) {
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

export function useGalleryAutoplayVideos() {
  const autoplayVideos = useSyncExternalStore(
    subscribeGalleryAutoplayVideos,
    readGalleryAutoplayVideos,
    () => DEFAULT_GALLERY_AUTOPLAY_VIDEOS,
  );
  const setAutoplayVideos = useCallback((next: boolean) => {
    saveGalleryAutoplayVideos(next);
  }, []);
  const toggleAutoplayVideos = useCallback(() => {
    saveGalleryAutoplayVideos(!readGalleryAutoplayVideos());
  }, []);
  return { autoplayVideos, setAutoplayVideos, toggleAutoplayVideos };
}

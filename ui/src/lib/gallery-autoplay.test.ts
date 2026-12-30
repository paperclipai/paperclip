// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEVICE_STORAGE_KEYS } from "./device-storage";
import {
  readGalleryAutoplayVideos,
  saveGalleryAutoplayVideos,
  subscribeGalleryAutoplayVideos,
} from "./gallery-autoplay";

describe("gallery-autoplay preference store", () => {
  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos);
    saveGalleryAutoplayVideos(true);
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos);
  });

  it("defaults to enabled and persists toggles to localStorage", () => {
    expect(readGalleryAutoplayVideos()).toBe(true);

    const listener = vi.fn();
    const unsubscribe = subscribeGalleryAutoplayVideos(listener);

    saveGalleryAutoplayVideos(false);
    expect(readGalleryAutoplayVideos()).toBe(false);
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos)).toBe("false");
    expect(listener).toHaveBeenCalledTimes(1);

    saveGalleryAutoplayVideos(true);
    expect(readGalleryAutoplayVideos()).toBe(true);
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos)).toBe("true");
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it("notifies subscribers on cross-tab storage events for its key", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeGalleryAutoplayVideos(listener);

    window.dispatchEvent(new StorageEvent("storage", { key: "other-key" }));
    expect(listener).not.toHaveBeenCalled();

    window.dispatchEvent(
      new StorageEvent("storage", { key: DEVICE_STORAGE_KEYS.galleryAutoplayVideos }),
    );
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it("falls back to in-memory state when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });

    expect(() => saveGalleryAutoplayVideos(false)).not.toThrow();
    expect(readGalleryAutoplayVideos()).toBe(false);
  });

  it("uses in-memory state when only setItem throws (e.g. full storage)", () => {
    window.localStorage.setItem(DEVICE_STORAGE_KEYS.galleryAutoplayVideos, "true");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    const listener = vi.fn();
    const unsubscribe = subscribeGalleryAutoplayVideos(listener);

    expect(() => saveGalleryAutoplayVideos(false)).not.toThrow();
    expect(readGalleryAutoplayVideos()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(() => saveGalleryAutoplayVideos(true)).not.toThrow();
    expect(readGalleryAutoplayVideos()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });
});

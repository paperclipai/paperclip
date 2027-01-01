// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEVICE_STORAGE_KEYS } from "./device-storage";
import {
  readDiffLineWrap,
  saveDiffLineWrap,
  subscribeDiffLineWrap,
} from "./diff-line-wrap";

describe("diff-line-wrap preference store", () => {
  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.diffLineWrap);
    saveDiffLineWrap(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.diffLineWrap);
  });

  it("defaults to unwrapped and persists toggles to localStorage", () => {
    expect(readDiffLineWrap()).toBe(false);

    const listener = vi.fn();
    const unsubscribe = subscribeDiffLineWrap(listener);

    saveDiffLineWrap(true);
    expect(readDiffLineWrap()).toBe(true);
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.diffLineWrap)).toBe("true");
    expect(listener).toHaveBeenCalledTimes(1);

    saveDiffLineWrap(false);
    expect(readDiffLineWrap()).toBe(false);
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.diffLineWrap)).toBe("false");
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it("notifies subscribers on cross-tab storage events for its key", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDiffLineWrap(listener);

    window.dispatchEvent(new StorageEvent("storage", { key: "other-key" }));
    expect(listener).not.toHaveBeenCalled();

    window.dispatchEvent(
      new StorageEvent("storage", { key: DEVICE_STORAGE_KEYS.diffLineWrap }),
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

    expect(() => saveDiffLineWrap(true)).not.toThrow();
    expect(readDiffLineWrap()).toBe(true);
  });

  it("uses in-memory state when only setItem throws (e.g. full storage)", () => {
    window.localStorage.setItem(DEVICE_STORAGE_KEYS.diffLineWrap, "false");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    const listener = vi.fn();
    const unsubscribe = subscribeDiffLineWrap(listener);

    expect(() => saveDiffLineWrap(true)).not.toThrow();
    expect(readDiffLineWrap()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(() => saveDiffLineWrap(false)).not.toThrow();
    expect(readDiffLineWrap()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });
});

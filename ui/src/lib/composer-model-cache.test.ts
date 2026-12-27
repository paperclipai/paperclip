// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BROWSER_DATA_OWNER_KEY, isAccountStorageKey, SIGNED_OUT_OWNER } from "./account-browser-data";
import {
  captureComposerModelCacheOwner,
  clearCachedComposerModels,
  COMPOSER_MODEL_CACHE_PREFIX,
  composerModelCacheScope,
  readCachedComposerModels,
  writeCachedComposerModels,
} from "./composer-model-cache";

describe("composer-model-cache", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("stores and restores models scoped by company and adapter catalog parameters", () => {
    const scopeA = composerModelCacheScope({
      adapterType: "claude_local",
      environmentId: null,
      provider: undefined,
    });
    const scopeB = composerModelCacheScope({
      adapterType: "codex_local",
      environmentId: "env-1",
      provider: "codex",
    });

    writeCachedComposerModels("company-1", scopeA, [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    ]);
    writeCachedComposerModels("company-1", scopeB, [
      { id: "gpt-5", label: "GPT-5" },
    ]);

    expect(readCachedComposerModels("company-1", scopeA)).toEqual([
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    ]);
    expect(readCachedComposerModels("company-1", scopeB)).toEqual([
      { id: "gpt-5", label: "GPT-5" },
    ]);
    expect(readCachedComposerModels("company-2", scopeA)).toBeUndefined();
  });

  it("uses an account-scoped storage key so sign-out clears cached models", () => {
    expect(isAccountStorageKey(`${COMPOSER_MODEL_CACHE_PREFIX}company-1`)).toBe(true);
  });

  it("removes a scope when an empty model list is written", () => {
    const scope = composerModelCacheScope({
      adapterType: "claude_local",
      environmentId: null,
    });
    writeCachedComposerModels("company-1", scope, [{ id: "m1", label: "Model 1" }]);
    expect(readCachedComposerModels("company-1", scope)).toEqual([{ id: "m1", label: "Model 1" }]);

    writeCachedComposerModels("company-1", scope, []);
    expect(readCachedComposerModels("company-1", scope)).toBeUndefined();
    expect(localStorage.getItem(`${COMPOSER_MODEL_CACHE_PREFIX}company-1`)).toBeNull();
  });

  it("evicts the oldest scopes when exceeding the per-company limit", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 10;
      return now;
    });

    for (let i = 0; i < 40; i += 1) {
      const scope = composerModelCacheScope({
        adapterType: "paperclip_runner",
        environmentId: `env-${i}`,
      });
      writeCachedComposerModels("company-1", scope, [{ id: `m-${i}`, label: `Model ${i}` }]);
    }

    const oldest = composerModelCacheScope({
      adapterType: "paperclip_runner",
      environmentId: "env-0",
    });
    const newest = composerModelCacheScope({
      adapterType: "paperclip_runner",
      environmentId: "env-39",
    });

    expect(readCachedComposerModels("company-1", oldest)).toBeUndefined();
    expect(readCachedComposerModels("company-1", newest)).toEqual([{ id: "m-39", label: "Model 39" }]);
  });

  it("ignores corrupted storage data and supports clearing", () => {
    localStorage.setItem(`${COMPOSER_MODEL_CACHE_PREFIX}company-1`, "{not-json");
    const scope = composerModelCacheScope({ adapterType: "claude_local", environmentId: null });
    expect(readCachedComposerModels("company-1", scope)).toBeUndefined();

    writeCachedComposerModels("company-1", scope, [{ id: "m1", label: "Model 1" }]);
    clearCachedComposerModels("company-1");
    expect(readCachedComposerModels("company-1", scope)).toBeUndefined();
  });

  it("drops late writes when the browser data owner changes or signs out", () => {
    const scope = composerModelCacheScope({ adapterType: "paperclip_runner", environmentId: null });
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "user-a");
    const ownerAtStart = captureComposerModelCacheOwner();

    // Account B signs in and clears storage before user-a's response finishes.
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "user-b");
    writeCachedComposerModels("company-1", scope, [{ id: "secret-model", label: "Secret" }], ownerAtStart);
    expect(readCachedComposerModels("company-1", scope)).toBeUndefined();

    // Sign-out also blocks writes.
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, SIGNED_OUT_OWNER);
    writeCachedComposerModels("company-1", scope, [{ id: "secret-model", label: "Secret" }], SIGNED_OUT_OWNER);
    expect(readCachedComposerModels("company-1", scope)).toBeUndefined();
  });
});

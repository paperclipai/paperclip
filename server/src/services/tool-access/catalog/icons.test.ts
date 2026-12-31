import { describe, expect, it } from "vitest";
import type { ProviderToolIconEntry } from "@paperclipai/shared";
import { createProviderToolIconsCache } from "./icons.js";

function makeEntry(name: string, srcPaddingLength = 0): ProviderToolIconEntry[] {
  return [
    {
      gatewayToolName: `mcp.demo-12345678:${name}`,
      nativeToolName: `app_${name}_1234567890ab`,
      icons: [{ src: `https://cdn.example.com/${name}/${"a".repeat(srcPaddingLength)}.png` }],
    },
  ];
}

describe("createProviderToolIconsCache", () => {
  it("skips caching oversized lists that exceed maxEntryBytes", () => {
    const cache = createProviderToolIconsCache({
      ttlMs: 60_000,
      maxEntries: 10,
      maxBytes: 10_000,
      maxEntryBytes: 500,
    });
    const oversized = makeEntry("huge", 400);
    expect(cache.set("c1\0conn-1", oversized, 1_000)).toBe(false);
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
    expect(cache.get("c1\0conn-1", 1_000)).toBeUndefined();
  });

  it("evicts least-recently-used entries when crossing maxBytes and respects LRU touch order", () => {
    const first = makeEntry("first", 100);
    const second = makeEntry("second", 100);
    const third = makeEntry("third", 100);

    // Measure one entry's size via a generous cache first so the budget holds exactly 2 entries.
    const probe = createProviderToolIconsCache({ maxBytes: 100_000, maxEntryBytes: 100_000 });
    probe.set("probe", first, 1_000);
    const singleBytes = probe.totalBytes;

    const cache = createProviderToolIconsCache({
      ttlMs: 60_000,
      maxEntries: 10,
      maxBytes: singleBytes * 2 + 10,
      maxEntryBytes: singleBytes * 2,
    });

    expect(cache.set("k1", first, 1_000)).toBe(true);
    expect(cache.set("k2", second, 1_001)).toBe(true);
    expect(cache.size).toBe(2);

    // Touch k1 so k2 becomes the least-recently-used entry.
    expect(cache.get("k1", 1_002)).toBe(first);

    // Inserting k3 exceeds maxBytes -> must evict k2 (LRU), keeping k1 and k3.
    expect(cache.set("k3", third, 1_003)).toBe(true);
    expect(cache.size).toBe(2);
    expect(cache.get("k2", 1_004)).toBeUndefined();
    expect(cache.get("k1", 1_004)).toBe(first);
    expect(cache.get("k3", 1_004)).toBe(third);
    expect(cache.totalBytes).toBeLessThanOrEqual(singleBytes * 2 + 10);
  });

  it("prunes expired entries on write and reclaims their byte budget", () => {
    const cache = createProviderToolIconsCache({
      ttlMs: 1_000,
      maxEntries: 10,
      maxBytes: 100_000,
      maxEntryBytes: 100_000,
    });

    const a = makeEntry("a", 50);
    const b = makeEntry("b", 50);
    cache.set("k1", a, 10_000);
    const bytesAfterOne = cache.totalBytes;
    expect(bytesAfterOne).toBeGreaterThan(0);

    // Write after k1 has expired -> k1 is pruned and its bytes are reclaimed.
    cache.set("k2", b, 11_500);
    expect(cache.size).toBe(1);
    expect(cache.get("k1", 11_500)).toBeUndefined();
    expect(cache.get("k2", 11_500)).toBe(b);
    expect(cache.totalBytes).toBe(bytesAfterOne);
  });
});

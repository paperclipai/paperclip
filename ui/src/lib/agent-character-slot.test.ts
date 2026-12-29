import { afterEach, describe, expect, it } from "vitest";
import {
  characterSlot,
  dragOverlayCharacterSlot,
  orgChartCharacterSlots,
  sidebarGridCharacterSlots,
} from "./agent-character-slot";

describe("agent-character-slot", () => {
  const acquired: Array<{ pool: typeof characterSlot; id: symbol }> = [];

  function acquire(pool: typeof characterSlot, label: string) {
    const id = Symbol(label);
    const ok = pool.acquire(id);
    if (ok) acquired.push({ pool, id });
    return { id, ok };
  }

  afterEach(() => {
    while (acquired.length > 0) {
      const entry = acquired.pop()!;
      entry.pool.release(entry.id);
    }
  });

  it("coordinates non-drag pools under a shared budget while reserving the drag overlay slot", () => {
    for (let i = 0; i < 8; i += 1) {
      expect(acquire(orgChartCharacterSlots, `org-${i}`).ok).toBe(true);
    }
    expect(acquire(orgChartCharacterSlots, "org-overflow").ok).toBe(false);

    for (let i = 0; i < 3; i += 1) {
      expect(acquire(sidebarGridCharacterSlots, `sidebar-${i}`).ok).toBe(true);
    }
    expect(acquire(sidebarGridCharacterSlots, "sidebar-shared-cap").ok).toBe(false);
    expect(acquire(characterSlot, "hero-shared-cap").ok).toBe(false);

    expect(acquire(dragOverlayCharacterSlot, "drag-reserved").ok).toBe(true);
    expect(acquire(dragOverlayCharacterSlot, "drag-overflow").ok).toBe(false);

    const released = acquired.shift()!;
    released.pool.release(released.id);
    expect(acquire(sidebarGridCharacterSlots, "sidebar-after-release").ok).toBe(true);
  });
});

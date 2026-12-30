// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appearanceForPalette } from "@paperclipai/shared";
import { AgentCharacter } from "@/components/AgentCharacter";
import {
  characterSlot,
  dragOverlayCharacterSlot,
  orgChartCharacterSlots,
  sidebarGridCharacterSlots,
} from "./agent-character-slot";

const runtimeMock = vi.hoisted(() => ({
  createCharacter: vi.fn(() => ({
    setAnimation: vi.fn(),
    setDefinition: vi.fn(),
    setSampleModifier: vi.fn(),
    seek: vi.fn(),
    pause: vi.fn(),
    play: vi.fn(),
    destroy: vi.fn(),
  })),
}));

vi.mock("@paperclipai/shared/cliplab/runtime", () => ({
  createCharacter: runtimeMock.createCharacter,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("agent-character-slot", () => {
  const acquired: Array<{ pool: typeof characterSlot; id: symbol }> = [];
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  function acquire(pool: typeof characterSlot, label: string) {
    const id = Symbol(label);
    const ok = pool.acquire(id);
    if (ok) acquired.push({ pool, id });
    return { id, ok };
  }

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;
    while (acquired.length > 0) {
      const entry = acquired.pop()!;
      entry.pool.release(entry.id);
    }
    runtimeMock.createCharacter.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

    const snapshotBeforeRelease = sidebarGridCharacterSlots.getSnapshot();
    const released = acquired.shift()!;
    released.pool.release(released.id);
    expect(sidebarGridCharacterSlots.getSnapshot()).not.toBe(snapshotBeforeRelease);
    expect(acquire(sidebarGridCharacterSlots, "sidebar-after-release").ok).toBe(true);
  });

  it("wakes a mounted waiting AgentCharacter when another shared pool releases a slot", async () => {
    let intersect: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
          intersect = callback;
        }
        observe() {}
        disconnect() {}
      },
    );

    for (let i = 0; i < 8; i += 1) {
      expect(acquire(orgChartCharacterSlots, `org-${i}`).ok).toBe(true);
    }
    for (let i = 0; i < 3; i += 1) {
      expect(acquire(sidebarGridCharacterSlots, `sidebar-${i}`).ok).toBe(true);
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <AgentCharacter
          appearance={appearanceForPalette("arctic-blue")}
          size={48}
          state="working"
          workingSeed="agent-waiting"
          animationGroup="sidebar-grid"
        />,
      );
    });
    await act(async () => {
      intersect?.([{ isIntersecting: true }]);
    });

    expect(runtimeMock.createCharacter).not.toHaveBeenCalled();

    const freed = acquired.shift()!;
    await act(async () => {
      freed.pool.release(freed.id);
    });

    await vi.waitFor(() => {
      expect(runtimeMock.createCharacter).toHaveBeenCalledTimes(1);
    });
  });
});

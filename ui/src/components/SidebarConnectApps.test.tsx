// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// jsdom omits window.AnimationEvent, which makes React fall back to webkitAnimationEnd
// when react-dom initializes. Polyfilling it before react-dom loads ensures standard
// `animationend` events exercise React's onAnimationEnd handler just like real browsers.
vi.hoisted(() => {
  if (
    typeof window !== "undefined" &&
    !Object.prototype.hasOwnProperty.call(window, "AnimationEvent")
  ) {
    Object.defineProperty(window, "AnimationEvent", {
      configurable: true,
      writable: true,
      value: Event,
    });
  }
});
import {
  resetAppBrandManifestCacheForTests,
  resolveLocalAppBrandAssets,
  type AppBrandManifest,
} from "@/lib/app-brand-assets";
import {
  CONNECT_APPS_LOGO_GROUPS,
  parseCssTimeMs,
  resolveTransitionCleanupMs,
  SidebarConnectApps,
  type SidebarConnectAppsProps,
} from "./SidebarConnectApps";

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const brandManifestJson = JSON.parse(
  readFileSync(path.join(uiRoot, "public", "brands", "apps", "manifest.json"), "utf8"),
) as AppBrandManifest;

const mockSidebarState = {
  sidebarOpen: true,
  setSidebarOpen: vi.fn(),
  toggleSidebar: vi.fn(),
  isMobile: false,
};

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => mockSidebarState,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP", status: "active" },
    selectedCompanyId: "company-1",
  }),
}));

const originalMatchMedia = window.matchMedia;
const originalFetch = globalThis.fetch;

function mockMatchMedia(reducedMotion: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const mql = {
    matches: reducedMotion,
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.add(cb);
    },
    removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.delete(cb);
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  } as unknown as MediaQueryList;
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockReturnValue(mql),
  });
  return {
    setMatches(next: boolean) {
      (mql as { matches: boolean }).matches = next;
      for (const listener of listeners) {
        listener({ matches: next } as MediaQueryListEvent);
      }
    },
  };
}

function mockBrandManifestFetch(manifest: AppBrandManifest | Error = brandManifestJson) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
    if (url.endsWith("/brands/apps/manifest.json")) {
      if (manifest instanceof Error) {
        throw manifest;
      }
      return {
        ok: true,
        status: 200,
        json: async () => manifest,
      } as Response;
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({}),
    } as Response;
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function createAnimationEndEvent(animationName?: string): Event {
  const event = new Event("animationend", { bubbles: true });
  if (animationName !== undefined) {
    Object.defineProperty(event, "animationName", { value: animationName });
  }
  return event;
}

describe("SidebarConnectApps", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    resetAppBrandManifestCacheForTests();
    mockBrandManifestFetch();
    mockMatchMedia(false);
    mockSidebarState.isMobile = false;
    mockSidebarState.setSidebarOpen.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container?.remove();
    document.documentElement.style.removeProperty("--motion-connect-apps-enter");
    document.documentElement.style.removeProperty("--motion-connect-apps-exit");
    document.documentElement.style.removeProperty("--motion-connect-apps-stagger");
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: originalMatchMedia,
    });
    globalThis.fetch = originalFetch;
    resetAppBrandManifestCacheForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function renderComponent(
    props: SidebarConnectAppsProps = {},
    initialPath = "/PAP/issues",
  ) {
    if (!root) root = createRoot(container);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/:companyPrefix/*" element={<SidebarConnectApps {...props} />} />
          </Routes>
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
  }

  it("resolves every curated logo trio from the shared app brand manifest", () => {
    for (const group of CONNECT_APPS_LOGO_GROUPS) {
      for (const item of group) {
        const assets = resolveLocalAppBrandAssets(brandManifestJson, item.id);
        expect(assets, `expected manifest entry for ${item.id}`).not.toBeNull();
      }
    }
  });

  it("renders a company-prefixed link to /apps with manifest-backed logo marks", async () => {
    await renderComponent();

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("/PAP/apps");
    expect(link?.textContent).toBe("Connect apps");
    expect(link?.getAttribute("data-group-index")).toBe("0");

    const renderedIds = Array.from(
      container.querySelectorAll<HTMLElement>("[data-app-id]"),
    ).map((el) => el.dataset.appId);
    expect(renderedIds).toEqual(CONNECT_APPS_LOGO_GROUPS[0]!.map((item) => item.id));

    expect(container.querySelector('img[src="/brands/apps/slack.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/gmail.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/notion.svg"]')).not.toBeNull();

    // Group 1 includes GitHub and Linear which have distinct dark assets in the shared manifest.
    await renderComponent({ activeGroupIndex: 1 });
    expect(container.querySelector('img[src="/brands/apps/github.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/github-dark.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/linear.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/linear-dark.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/jira.svg"]')).not.toBeNull();
  });

  it("falls back cleanly when a dark or light brand image fails to load", async () => {
    await renderComponent({ activeGroupIndex: 1 });

    // If the dark asset fails, fall back to the light asset without leaving a broken <img>.
    const githubDarkImg = container.querySelector<HTMLImageElement>(
      'img[src="/brands/apps/github-dark.svg"]',
    );
    expect(githubDarkImg).not.toBeNull();

    act(() => {
      githubDarkImg!.dispatchEvent(new Event("error"));
    });

    expect(container.querySelector('img[src="/brands/apps/github-dark.svg"]')).toBeNull();
    const githubFallbackImg = container.querySelector<HTMLImageElement>(
      '[data-app-id="github"] img[src="/brands/apps/github.svg"]',
    );
    expect(githubFallbackImg).not.toBeNull();
    expect(githubFallbackImg?.className).not.toContain("dark:hidden");

    // If the light asset also fails, render the monogram fallback instead of a broken image.
    act(() => {
      githubFallbackImg!.dispatchEvent(new Event("error"));
    });

    expect(container.querySelector('[data-app-id="github"] img')).toBeNull();
    const fallbackGlyph = container.querySelector(
      '[data-app-id="github"] [data-slot="sidebar-connect-apps-fallback"]',
    );
    expect(fallbackGlyph?.textContent).toBe("G");
    // If the light asset fails while the dark variant still works, keep the dark <img>
    // and hide the light-only fallback in dark mode.
    const linearLightImg = container.querySelector<HTMLImageElement>(
      '[data-app-id="linear"] img[src="/brands/apps/linear.svg"]',
    );
    expect(linearLightImg).not.toBeNull();
    act(() => {
      linearLightImg!.dispatchEvent(new Event("error"));
    });
    const linearFallback = container.querySelector(
      '[data-app-id="linear"] [data-slot="sidebar-connect-apps-fallback"]',
    );
    expect(linearFallback?.textContent).toBe("L");
    expect(linearFallback?.className).toContain("inline-flex");
    expect(linearFallback?.className).toContain("dark:hidden");
    expect(
      container.querySelector('[data-app-id="linear"] img[src="/brands/apps/linear-dark.svg"]'),
    ).not.toBeNull();
  });

  it("renders synchronous monogram fallbacks while the brand manifest request is pending on cold mount", async () => {
    let resolveManifestFetch!: (response: Response) => void;
    const pendingFetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveManifestFetch = resolve;
        }),
    );
    globalThis.fetch = pendingFetch as unknown as typeof fetch;

    await renderComponent();

    expect(pendingFetch).toHaveBeenCalledTimes(1);
    const tiles = container.querySelectorAll(".sidebar-connect-apps-tile");
    expect(tiles).toHaveLength(3);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    const pendingFallbacks = Array.from(
      container.querySelectorAll('[data-slot="sidebar-connect-apps-fallback"]'),
    ).map((el) => el.textContent);
    expect(pendingFallbacks).toEqual(["S", "G", "N"]);
    for (const tile of Array.from(tiles)) {
      expect(tile.querySelector('[data-slot="sidebar-connect-apps-fallback"]')).not.toBeNull();
    }

    // Once the manifest resolves, the tiles upgrade to the manifest-backed brand marks.
    await act(async () => {
      resolveManifestFetch({
        ok: true,
        status: 200,
        json: async () => brandManifestJson,
      } as Response);
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
    });

    expect(container.querySelectorAll('[data-slot="sidebar-connect-apps-fallback"]')).toHaveLength(0);
    expect(container.querySelector('img[src="/brands/apps/slack.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/gmail.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/notion.svg"]')).not.toBeNull();
  });

  it("renders monogram fallbacks when the brand manifest fails to load", async () => {
    mockBrandManifestFetch(new Error("network offline"));
    await renderComponent();

    expect(container.querySelectorAll("img")).toHaveLength(0);
    const fallbacks = Array.from(
      container.querySelectorAll('[data-slot="sidebar-connect-apps-fallback"]'),
    ).map((el) => el.textContent);
    expect(fallbacks).toEqual(["S", "G", "N"]);
  });

  it("marks the link active when already on /apps", async () => {
    await renderComponent({}, "/PAP/apps");

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]');
    expect(link?.getAttribute("aria-current")).toBe("page");
    expect(link?.className).toContain("sidebar-connect-apps-link-active");
  });

  it("clears transitioning state via animationend on the last incoming glyph before the fallback timer", async () => {
    await renderComponent({ cycleIntervalMs: 3000 });

    const stack = () => container.querySelector('[data-slot="sidebar-connect-apps-logos"]');
    expect(stack()?.getAttribute("data-transitioning")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]');
    expect(link?.getAttribute("data-group-index")).toBe("1");
    expect(stack()?.getAttribute("data-transitioning")).toBe("true");
    const incomingGlyphs = container.querySelectorAll<HTMLElement>(".sidebar-connect-apps-glyph-in");
    expect(incomingGlyphs).toHaveLength(3);
    expect(container.querySelectorAll(".sidebar-connect-apps-glyph-out")).toHaveLength(3);

    // An earlier slot finishing must not clear the wave early.
    act(() => {
      incomingGlyphs[0]!.dispatchEvent(createAnimationEndEvent("connect-apps-logo-in"));
    });
    expect(stack()?.getAttribute("data-transitioning")).toBe("true");

    // A bubbled animationend from a child inside the last glyph must be ignored.
    const childImg = incomingGlyphs[2]!.querySelector("img");
    expect(childImg).not.toBeNull();
    act(() => {
      childImg!.dispatchEvent(createAnimationEndEvent("connect-apps-logo-in"));
    });
    expect(stack()?.getAttribute("data-transitioning")).toBe("true");

    // An unrelated animation name on the last glyph must be ignored.
    act(() => {
      incomingGlyphs[2]!.dispatchEvent(createAnimationEndEvent("unrelated-animation"));
    });
    expect(stack()?.getAttribute("data-transitioning")).toBe("true");

    // Dispatching animationend on the last incoming glyph clears the transition immediately
    // (well before the 680ms fallback timeout).
    act(() => {
      incomingGlyphs[2]!.dispatchEvent(createAnimationEndEvent("connect-apps-logo-in"));
    });

    expect(stack()?.getAttribute("data-transitioning")).toBeNull();
    expect(container.querySelectorAll(".sidebar-connect-apps-glyph-out")).toHaveLength(0);
    const renderedIds = Array.from(
      container.querySelectorAll<HTMLElement>("[data-app-id]"),
    ).map((el) => el.dataset.appId);
    expect(renderedIds).toEqual(CONNECT_APPS_LOGO_GROUPS[1]!.map((item) => item.id));
  });

  it("derives the fallback cleanup timer from CSS motion tokens so longer animations are not clipped", async () => {
    expect(parseCssTimeMs("340ms")).toBe(340);
    expect(parseCssTimeMs("0.9s")).toBe(900);
    expect(parseCssTimeMs("invalid")).toBeNull();

    document.documentElement.style.setProperty("--motion-connect-apps-enter", "0.9s");
    document.documentElement.style.setProperty("--motion-connect-apps-exit", "250ms");
    document.documentElement.style.setProperty("--motion-connect-apps-stagger", "150ms");

    await renderComponent({ cycleIntervalMs: 3000 });

    const stack = container.querySelector('[data-slot="sidebar-connect-apps-logos"]');
    // 900ms enter + (2 * 150ms stagger) + 160ms buffer = 1360ms
    expect(resolveTransitionCleanupMs(stack, 3)).toBe(1360);

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(stack?.getAttribute("data-transitioning")).toBe("true");

    // Past the old hardcoded 680ms budget and right at the 1200ms wave end: must not clip.
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(stack?.getAttribute("data-transitioning")).toBe("true");
    expect(container.querySelectorAll(".sidebar-connect-apps-glyph-out")).toHaveLength(3);

    // Reaching the CSS-derived fallback duration (1360ms total) cleans up safely.
    act(() => {
      vi.advanceTimersByTime(160);
    });
    expect(stack?.getAttribute("data-transitioning")).toBeNull();
    expect(container.querySelectorAll(".sidebar-connect-apps-glyph-out")).toHaveLength(0);
  });

  it("preserves the newer transition when a second cycle starts before the prior wave finishes", async () => {
    // 300ms cycle is intentionally shorter than the 680ms fallback cleanup.
    await renderComponent({ cycleIntervalMs: 300 });

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]')!;
    const stack = () => container.querySelector('[data-slot="sidebar-connect-apps-logos"]');

    // Cycle 1 starts at t = 300ms (fallback would be t = 980ms).
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(link.getAttribute("data-group-index")).toBe("1");
    expect(stack()?.getAttribute("data-transitioning")).toBe("true");

    // Cycle 2 starts at t = 600ms (fallback is t = 1280ms); cycle 1's timer must not clear it.
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(link.getAttribute("data-group-index")).toBe("2");
    expect(stack()?.getAttribute("data-transitioning")).toBe("true");

    // Pause further cycles so we can inspect cycle 2's cleanup deadline cleanly.
    await renderComponent({ cycleIntervalMs: 300, paused: true });

    // Advance past cycle 1's original fallback (t = 980ms -> +380ms) and up to t = 1200ms (+600ms):
    // cycle 2 must still be transitioning.
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(link.getAttribute("data-group-index")).toBe("2");
    expect(stack()?.getAttribute("data-transitioning")).toBe("true");

    // Completing cycle 2's own fallback (+80ms -> t = 1280ms) clears the transition.
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(stack()?.getAttribute("data-transitioning")).toBeNull();
    expect(container.querySelectorAll(".sidebar-connect-apps-glyph-out")).toHaveLength(0);
  });

  it("clears both the cycle interval and active transition cleanup timeout on unmount", async () => {
    await renderComponent({ cycleIntervalMs: 1000 });

    // Enter an active transition so both the interval and fallback timeout are pending.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(vi.getTimerCount()).toBe(2);

    act(() => {
      root?.unmount();
    });
    root = null;

    expect(vi.getTimerCount()).toBe(0);
  });

  it("pauses rotation on hover or focus and resumes only when neither is active", async () => {
    await renderComponent({ cycleIntervalMs: 2000 });
    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]')!;

    act(() => {
      link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      link.focus();
    });
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(link.getAttribute("data-group-index")).toBe("0");

    // Leaving with the pointer while keyboard focus remains should keep rotation paused.
    act(() => {
      link.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(link.getAttribute("data-group-index")).toBe("0");

    act(() => {
      link.blur();
    });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(link.getAttribute("data-group-index")).toBe("1");
  });

  it("does not schedule rotation while prefers-reduced-motion is enabled and resumes if disabled", async () => {
    const media = mockMatchMedia(true);
    await renderComponent({ cycleIntervalMs: 1500 });

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]')!;
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(link.getAttribute("data-group-index")).toBe("0");

    act(() => {
      media.setMatches(false);
    });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(link.getAttribute("data-group-index")).toBe("1");
  });

  it("does not schedule rotation when paused is true and resumes when unpaused", async () => {
    await renderComponent({ cycleIntervalMs: 1500, paused: true });

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]')!;
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(link.getAttribute("data-group-index")).toBe("0");

    await renderComponent({ cycleIntervalMs: 1500, paused: false });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(link.getAttribute("data-group-index")).toBe("1");
  });

  it("pauses rotation when the document is hidden and resumes when visible", async () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let currentVisibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => currentVisibility,
    });

    try {
      await renderComponent({ cycleIntervalMs: 1500 });
      const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]')!;

      currentVisibility = "hidden";
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => {
        vi.advanceTimersByTime(6000);
      });
      expect(link.getAttribute("data-group-index")).toBe("0");

      currentVisibility = "visible";
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(link.getAttribute("data-group-index")).toBe("1");
    } finally {
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility);
      } else {
        delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
      }
    }
  });

  it("closes the mobile sidebar drawer when clicked on mobile", async () => {
    mockSidebarState.isMobile = true;
    await renderComponent();

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]')!;
    act(() => {
      link.click();
    });

    expect(mockSidebarState.setSidebarOpen).toHaveBeenCalledWith(false);
  });
});

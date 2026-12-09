// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECT_APPS_LOGO_GROUPS,
  SidebarConnectApps,
  type SidebarConnectAppsProps,
} from "./SidebarConnectApps";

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

describe("SidebarConnectApps", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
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
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: originalMatchMedia,
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderComponent(props: SidebarConnectAppsProps = {}, initialPath = "/PAP/issues") {
    if (!root) root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/:companyPrefix/*" element={<SidebarConnectApps {...props} />} />
          </Routes>
        </MemoryRouter>,
      );
    });
  }

  it("renders a company-prefixed link to /apps with the first logo trio", () => {
    renderComponent();

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("/PAP/apps");
    expect(link?.textContent).toBe("Connect apps");
    expect(link?.getAttribute("data-group-index")).toBe("0");

    const renderedIds = Array.from(
      container.querySelectorAll<HTMLElement>("[data-app-id]"),
    ).map((el) => el.dataset.appId);
    expect(renderedIds).toEqual(CONNECT_APPS_LOGO_GROUPS[0]!.map((item) => item.id));

    // Notion has a dedicated dark asset alongside its light asset.
    expect(container.querySelector('img[src="/brands/apps/notion.svg"]')).not.toBeNull();
    expect(container.querySelector('img[src="/brands/apps/notion-dark.svg"]')).not.toBeNull();
  });

  it("marks the link active when already on /apps", () => {
    renderComponent({}, "/PAP/apps");

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]');
    expect(link?.getAttribute("aria-current")).toBe("page");
    expect(link?.className).toContain("sidebar-connect-apps-link-active");
  });

  it("cycles through logo trios with outgoing/incoming glyphs and cleans up after the wave", () => {
    renderComponent({ cycleIntervalMs: 3000 });

    const stack = () => container.querySelector('[data-slot="sidebar-connect-apps-logos"]');
    expect(stack()?.getAttribute("data-transitioning")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]');
    expect(link?.getAttribute("data-group-index")).toBe("1");
    expect(stack()?.getAttribute("data-transitioning")).toBe("true");
    expect(container.querySelectorAll(".sidebar-connect-apps-glyph-out")).toHaveLength(3);
    expect(container.querySelectorAll(".sidebar-connect-apps-glyph-in")).toHaveLength(3);

    act(() => {
      vi.advanceTimersByTime(700);
    });

    expect(stack()?.getAttribute("data-transitioning")).toBeNull();
    expect(container.querySelectorAll(".sidebar-connect-apps-glyph-out")).toHaveLength(0);
    const renderedIds = Array.from(
      container.querySelectorAll<HTMLElement>("[data-app-id]"),
    ).map((el) => el.dataset.appId);
    expect(renderedIds).toEqual(CONNECT_APPS_LOGO_GROUPS[1]!.map((item) => item.id));
  });

  it("pauses rotation on hover or focus and resumes only when neither is active", () => {
    renderComponent({ cycleIntervalMs: 2000 });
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

  it("does not schedule rotation while prefers-reduced-motion is enabled and resumes if disabled", () => {
    const media = mockMatchMedia(true);
    renderComponent({ cycleIntervalMs: 1500 });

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

  it("does not schedule rotation when paused is true and resumes when unpaused", () => {
    renderComponent({ cycleIntervalMs: 1500, paused: true });

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]')!;
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(link.getAttribute("data-group-index")).toBe("0");

    renderComponent({ cycleIntervalMs: 1500, paused: false });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(link.getAttribute("data-group-index")).toBe("1");
  });

  it("pauses rotation when the document is hidden and resumes when visible", () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let currentVisibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => currentVisibility,
    });

    try {
      renderComponent({ cycleIntervalMs: 1500 });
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

  it("closes the mobile sidebar drawer when clicked on mobile", () => {
    mockSidebarState.isMobile = true;
    renderComponent();

    const link = container.querySelector<HTMLAnchorElement>('[data-slot="sidebar-connect-apps-link"]')!;
    act(() => {
      link.click();
    });

    expect(mockSidebarState.setSidebarOpen).toHaveBeenCalledWith(false);
  });
});

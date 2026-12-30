// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BreadcrumbBar } from "./BreadcrumbBar";
import { BreadcrumbProvider, useBreadcrumbs, type Breadcrumb, type BreadcrumbPanelControl } from "../context/BreadcrumbContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = vi.hoisted(() => ({
  isMobile: true,
  toggleSidebar: vi.fn(),
  panelVisible: false,
  togglePanelVisible: vi.fn(),
  globalToolbarSlots: [] as { id: string }[],
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: mockState.isMobile,
    toggleSidebar: mockState.toggleSidebar,
  }),
}));

vi.mock("../context/PanelContext", () => ({
  usePanel: () => ({
    panelVisible: mockState.panelVisible,
    togglePanelVisible: mockState.togglePanelVisible,
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP" },
  }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: mockState.globalToolbarSlots }),
  PluginSlotOutlet: ({ slotTypes }: { slotTypes?: string[] }) =>
    slotTypes?.includes("globalToolbarButton") ? <button type="button">Support</button> : null,
}));

vi.mock("@/plugins/launchers", () => ({
  usePluginLaunchers: () => ({ launchers: [] }),
  PluginLauncherOutlet: () => null,
}));

vi.mock("./coordinator/CoordinatorPresentation", () => ({
  useCoordinatorPresentation: () => false,
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    Link: ({ to, children, ...props }: { to: string; children: ReactNode } & React.ComponentProps<"a">) => (
      <a href={to} {...props}>{children}</a>
    ),
    useLocation: actual.useLocation,
  };
});

function SeedBreadcrumbs({
  crumbs,
  panelControl = null,
  mobileToolbar = null,
}: {
  crumbs: Breadcrumb[];
  panelControl?: BreadcrumbPanelControl | null;
  mobileToolbar?: ReactNode | null;
}) {
  const { setBreadcrumbs, setBreadcrumbPanelControl, setMobileToolbar } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs(crumbs);
    setBreadcrumbPanelControl(panelControl);
    setMobileToolbar(mobileToolbar);
  }, [crumbs, panelControl, mobileToolbar, setBreadcrumbs, setBreadcrumbPanelControl, setMobileToolbar]);
  return null;
}

describe("BreadcrumbBar mobile behavior", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockState.isMobile = true;
    mockState.panelVisible = false;
    mockState.globalToolbarSlots = [];
    mockState.toggleSidebar.mockReset();
    mockState.togglePanelVisible.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders the properties toggle on a single-crumb mobile task trail when panel control is registered", () => {
    const onToggle = vi.fn();
    act(() => {
      root.render(
        <MemoryRouter>
          <BreadcrumbProvider>
            <SeedBreadcrumbs
              crumbs={[
                { label: "Tasks", href: "/issues" },
                { label: "Fix mobile properties panel", identifier: "PAP-6794" },
              ]}
              panelControl={{ open: false, onToggle }}
            />
            <BreadcrumbBar showPropertiesToggle={false} />
          </BreadcrumbProvider>
        </MemoryRouter>,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"]');
    expect(toggle).not.toBeNull();
    act(() => {
      toggle!.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("renders the properties toggle on a multi-crumb mobile subtask trail and shrinks ancestor before current crumb", () => {
    const onToggle = vi.fn();
    act(() => {
      root.render(
        <MemoryRouter>
          <BreadcrumbProvider>
            <SeedBreadcrumbs
              crumbs={[
                { label: "Tasks", href: "/issues" },
                { label: "Find and stabilize every mobile layout bug", href: "/issues/PAP-6700" },
                { label: "Display status and properties cleanly", identifier: "PAP-6794" },
              ]}
              panelControl={{ open: true, onToggle }}
            />
            <BreadcrumbBar showPropertiesToggle={false} />
          </BreadcrumbProvider>
        </MemoryRouter>,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Hide properties"]');
    expect(toggle).not.toBeNull();
    act(() => {
      toggle!.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);

    const items = [...container.querySelectorAll<HTMLLIElement>('[data-slot="breadcrumb-item"]')];
    expect(items).toHaveLength(2);
    expect(items[0]!.className).toContain("max-w-24");
    expect(items[0]!.className).toContain("shrink");
    expect(items[0]!.className).not.toContain("shrink-0");
    expect(items[1]!.className).toContain("flex-1");
    expect(items[1]!.className).toContain("min-w-0");
  });

  it("collapses leading root segments on mobile 3-segment trails so the current page label keeps width", () => {
    act(() => {
      root.render(
        <MemoryRouter>
          <BreadcrumbProvider>
            <SeedBreadcrumbs
              crumbs={[
                { label: "Agents", href: "/agents/all" },
                { label: "Antigravity", href: "/agents/antigravity/overview" },
                { label: "Identity" },
              ]}
            />
            <BreadcrumbBar />
          </BreadcrumbProvider>
        </MemoryRouter>,
      );
    });

    const items = [...container.querySelectorAll<HTMLLIElement>('[data-slot="breadcrumb-item"]')];
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toBe("Antigravity");
    expect(items[0]!.className).toContain("max-w-28");
    expect(items[0]!.className).not.toContain("shrink-0");
    expect(items[1]!.textContent).toBe("Identity");
    expect(items[1]!.className).toContain("flex-1");
    expect(items[1]!.className).toContain("min-w-0");
  });

  it("preserves the Open sidebar menu button when a custom mobileToolbar is rendered in BreadcrumbBar", () => {
      act(() => {
        root.render(
          <MemoryRouter>
            <BreadcrumbProvider>
              <SeedBreadcrumbs
                crumbs={[{ label: "Task" }]}
                mobileToolbar={<div data-testid="custom-mobile-toolbar">Back to inbox</div>}
              />
              <BreadcrumbBar />
            </BreadcrumbProvider>
          </MemoryRouter>,
        );
      });

      const menuButton = container.querySelector<HTMLButtonElement>('button[aria-label="Open sidebar"]');
      expect(menuButton).not.toBeNull();
      expect(container.querySelector('[data-testid="custom-mobile-toolbar"]')).not.toBeNull();

      act(() => {
        menuButton!.click();
      });
      expect(mockState.toggleSidebar).toHaveBeenCalledTimes(1);
    });

  it("matches single-crumb section heading typography with titleAddon and places toolbarAction to the left of Support", () => {
    mockState.isMobile = false;
    mockState.globalToolbarSlots = [{ id: "support" }];
    act(() => {
      root.render(
        <MemoryRouter>
          <BreadcrumbProvider>
            <SeedBreadcrumbs crumbs={[{ label: "Chat" }]} />
            <BreadcrumbBar
              titleAddon={<button type="button">Mayer</button>}
              toolbarAction={<button type="button" aria-label="More actions for Mayer">...</button>}
            />
          </BreadcrumbProvider>
        </MemoryRouter>,
      );
    });

    const heading = container.querySelector("h1");
    expect(heading?.textContent).toBe("Chat");
    expect(heading?.className).toContain("text-section");
    expect(heading?.className).toContain("font-semibold");
    expect(heading?.className).toContain("tracking-title");
    expect(heading?.className).toContain("text-foreground");
    expect(heading?.className).not.toContain("text-muted-foreground");
    expect(heading?.parentElement?.className).toContain("h-full");

    const moreActions = container.querySelector<HTMLButtonElement>('button[aria-label="More actions for Mayer"]');
    const support = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Support",
    );
    expect(moreActions).not.toBeNull();
    expect(support).not.toBeNull();
    expect(
      Boolean(moreActions!.compareDocumentPosition(support!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });
  it("keeps the compact Live badge inside a meta slot that exists before a run starts", () => {
    mockState.isMobile = false;
    let header: HTMLElement | null = null;
    const taskHeaderRef = (node: HTMLElement | null) => { header = node; };
    const crumbs = (live: boolean): Breadcrumb[] => [
      { label: "Tasks", href: "/issues" },
      {
        label: "Unify Core task run tracing",
        identifier: "PAP-15427",
        taskHeaderRef,
        ...(live ? { trailing: <span data-testid="live-badge">Live</span>, trailingKey: "live" } : {}),
      },
    ];
    const render = (live: boolean) => root.render(
      <MemoryRouter>
        <BreadcrumbProvider>
          <SeedBreadcrumbs crumbs={crumbs(live)} />
          <BreadcrumbBar taskDetailLayout />
        </BreadcrumbProvider>
      </MemoryRouter>,
    );
    act(() => render(false));
    const metaAtMount = [...header!.querySelectorAll('[data-slot="task-compact-meta"]')];

    act(() => render(true));
    const live = container.querySelector('[data-testid="live-badge"]');
    expect(live).not.toBeNull();
    expect(metaAtMount).toContain(live!.closest('[data-slot="task-compact-meta"]'));
  });
});

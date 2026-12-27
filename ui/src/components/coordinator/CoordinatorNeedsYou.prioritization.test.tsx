// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem, AttentionPrioritizationMeta } from "@paperclipai/shared";
import { ATTENTION_SORT_KEY } from "@/lib/attention";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  isMobile: false,
  byView: {} as Record<string, AttentionItem[]>,
  prioritization: undefined as AttentionPrioritizationMeta | undefined,
  generatedAt: "2026-08-02T15:00:00.000Z",
  listCalls: [] as Array<{ view?: string }>,
  resetPrioritization: vi.fn(async (_companyId: string) => ({ ok: true })),
  resolverRendered: vi.fn(),
  navigate: vi.fn(),
  breadcrumbs: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  setPanelVisible: vi.fn(),
  boardAccess: {
    userId: "reviewer",
    source: "session",
    isInstanceAdmin: false,
    companyIds: ["company"],
    memberships: [{ companyId: "company", membershipRole: "admin", status: "active" }],
  },
}));

vi.mock("@/api/inboxDismissals", () => ({
  inboxDismissalsApi: { restore: vi.fn(async () => ({})), dismiss: vi.fn(async () => ({})) },
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }) }));
vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({
    openPanel: fixture.openPanel,
    closePanel: fixture.closePanel,
    setPanelVisible: fixture.setPanelVisible,
    panelVisible: false,
  }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: fixture.isMobile }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "reviewer" }) }));
vi.mock("@/lib/router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/router")>()),
  useNavigate: () => fixture.navigate,
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [] } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: async () => ({ users: [] }),
    getCurrentBoardAccess: async () => fixture.boardAccess,
  },
}));
vi.mock("@/api/attention", () => ({
  attentionApi: {
    claim: vi.fn(async () => ({})),
    close: vi.fn(async () => ({ until: null })),
    resetPrioritization: (companyId: string) => fixture.resetPrioritization(companyId),
    list: async (_companyId: string, options: { view?: string }) => {
      fixture.listCalls.push(options);
      const view = options.view ?? "mine";
      const items = fixture.byView[view] ?? [];
      return {
        companyId: "company",
        generatedAt: fixture.generatedAt,
        items: [...items],
        viewCounts: { mine: items.length, unassigned: 0, company: 0, archived: 0, all: items.length },
        receipts: [],
        ...(view === "mine" && fixture.prioritization ? { prioritization: fixture.prioritization } : {}),
      };
    },
    history: async () => ({ items: [], nextCursor: null }),
    runHistory: async () => ({ items: [], nextCursor: null }),
  },
}));
vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  LayoutGroup: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => true,
  motion: {
    div: ({ children, id, tabIndex }: { children: ReactNode; id?: string; tabIndex?: number }) => (
      <div id={id} tabIndex={tabIndex}>{children}</div>
    ),
  },
}));
vi.mock("@/components/PropertiesPanel", () => ({ PROPERTIES_PANE_HEADER_SLOT_ID: "test-sidebar" }));
vi.mock("@/components/DecisionResolver", () => ({ DecisionResolver: () => null }));
vi.mock("@/components/AttentionInteractionResolver", () => ({
  AttentionInteractionResolver: ({ interactionId }: { interactionId: string }) => {
    fixture.resolverRendered(interactionId);
    return <span>{interactionId}</span>;
  },
}));

function card(
  id: string,
  options: {
    rank: number;
    activityAt: string;
    decideBy?: string | null;
    stale?: boolean;
  },
): AttentionItem {
  return {
    id,
    rank: options.rank,
    sourceKind: "issue_thread_interaction",
    inlineResolvable: true,
    subject: {
      id,
      kind: "interaction",
      title: `Card ${id}`,
      metadata: { issueId: `task-${id}` },
    },
    relatedIssue: {
      id: `task-${id}`,
      identifier: `PAP-${id}`,
      title: `Task ${id}`,
      href: `/PAP/issues/PAP-${id}`,
    },
    project: null,
    originAgentName: null,
    activityAt: options.activityAt,
    createdAt: options.activityAt,
    decideBy: options.decideBy ?? null,
    stale: options.stale ?? false,
    audience: { kind: "user", userId: "reviewer", reason: "addressee" },
  } as unknown as AttentionItem;
}

function prioritizationMeta(active: boolean, scoredCount: number): AttentionPrioritizationMeta {
  return {
    active,
    experimentalEnabled: active,
    decisionModelReady: active,
    profileSource: active ? "llm" : null,
    profileUpdatedAt: active ? "2026-08-02T14:00:00.000Z" : null,
    scoredCount,
    pendingCount: 0,
  };
}

describe("CoordinatorNeedsYou personalized prioritization", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient | null = null;

  beforeEach(() => {
    fixture.isMobile = false;
    fixture.byView = {};
    fixture.prioritization = undefined;
    fixture.listCalls = [];
    fixture.resetPrioritization.mockClear();
    fixture.resolverRendered.mockReset();
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client?.clear();
    client = null;
    container.remove();
    vi.restoreAllMocks();
  });

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function visit(url = "/decisions") {
    if (client) {
      await act(async () => root.unmount());
      client.clear();
      root = createRoot(container);
    }
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client!}>
          <MemoryRouter initialEntries={[url]}>
            <CoordinatorNeedsYou />
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    );
    await flush();
    await flush();
  }

  const cards = () =>
    [...container.querySelectorAll("[data-attention-card]")].map((node) => node.getAttribute("data-attention-card"));
  const sortTrigger = () => container.querySelector<HTMLButtonElement>("button[data-decisions-sort-trigger]");
  const filterTrigger = () => container.querySelector<HTMLButtonElement>("button[data-decisions-filter-trigger]")!;

  async function openSort() {
    const trigger = sortTrigger();
    expect(trigger).not.toBeNull();
    if (trigger!.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        trigger!.click();
      });
      await flush();
    }
    return document.querySelector<HTMLElement>('[aria-label="Sort"]')!;
  }

  async function chooseSort(label: string) {
    const popover = await openSort();
    const button = [...popover.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) => node.textContent?.trim() === label,
    );
    expect(button, `sort option -> ${label}`).toBeDefined();
    await act(async () => {
      button!.click();
    });
    await flush();
  }

  async function chooseGroupBy(label: string) {
    if (filterTrigger().getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        filterTrigger().click();
      });
      await flush();
    }
    const button = [...document.querySelectorAll<HTMLButtonElement>('[data-filter-options="group-by"] button')].find(
      (node) => node.textContent?.trim() === label,
    );
    expect(button, `group-by -> ${label}`).toBeDefined();
    await act(async () => {
      button!.click();
    });
    await flush();
  }

  it("sorts by priority with Decide-now pinned first when active, respects sort switching, and resets learned priorities", async () => {
    fixture.prioritization = prioritizationMeta(true, 3);
    fixture.byView = {
      mine: [
        card("newest-low-priority", { rank: 3, activityAt: "2026-08-02T14:55:00.000Z" }),
        card("older-top-priority", { rank: 1, activityAt: "2026-08-02T10:00:00.000Z" }),
        card("due-today", { rank: 2, activityAt: "2026-08-02T12:00:00.000Z", decideBy: "today" }),
        card("stale-item", { rank: 4, activityAt: "2026-07-01T10:00:00.000Z", stale: true }),
      ],
    };

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["due-today", "older-top-priority", "newest-low-priority"]));

    const popover = await openSort();
    const optionTexts = [...popover.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(optionTexts).toEqual(["Priority", "Newest first", "Oldest first", "Reset learned priorities"]);

    await chooseSort("Newest first");
    expect(cards()).toEqual(["newest-low-priority", "due-today", "older-top-priority"]);
    expect(localStorage.getItem(ATTENTION_SORT_KEY)).toBe("newest");

    await chooseSort("Oldest first");
    expect(cards()).toEqual(["older-top-priority", "due-today", "newest-low-priority"]);

    await chooseSort("Priority");
    expect(cards()).toEqual(["due-today", "older-top-priority", "newest-low-priority"]);

    const callsBeforeReset = fixture.listCalls.length;
    await chooseSort("Reset learned priorities");
    expect(fixture.resetPrioritization).toHaveBeenCalledWith("company");
    await vi.waitFor(() => expect(fixture.listCalls.length).toBeGreaterThan(callsBeforeReset));
  });

  it("renders Decide now and Prioritized shelves when ungrouped in priority mode", async () => {
    fixture.prioritization = prioritizationMeta(true, 2);
    fixture.byView = {
      mine: [
        card("top-ranked", { rank: 1, activityAt: "2026-08-02T10:00:00.000Z" }),
        card("due-today", { rank: 2, activityAt: "2026-08-02T11:00:00.000Z", decideBy: "today" }),
      ],
    };

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["due-today", "top-ranked"]));

    await chooseGroupBy("No grouping");

    const headings = [...container.querySelectorAll("h2")].map((h) => h.textContent?.trim());
    expect(headings).toContain("Decide now");
    expect(headings).toContain("Prioritized");
    expect(cards()).toEqual(["due-today", "top-ranked"]);
  });

  it("bounds render work for a 320-card prioritized feed with ungrouped shelves and paging", async () => {
    const baseMs = Date.parse("2026-08-02T14:55:00.000Z");
    const largeFeed = Array.from({ length: 320 }, (_, i) =>
      card(`item-${i}`, {
        rank: 320 - i,
        activityAt: new Date(baseMs - i * 60_000).toISOString(),
        decideBy: i === 250 ? "today" : null,
      }),
    );
    fixture.prioritization = prioritizationMeta(true, largeFeed.length);
    fixture.byView = { mine: largeFeed };

    let renders = 0;
    const renderBudget = 400;
    fixture.resolverRendered.mockImplementation(() => {
      if (++renders > renderBudget) {
        throw new Error(`Exceeded bounded resolver render budget (${renderBudget})`);
      }
    });

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toHaveLength(40));
    expect(cards()[0]).toBe("item-250");
    expect(cards()[1]).toBe("item-319");

    await chooseGroupBy("No grouping");
    const headings = [...container.querySelectorAll("h2")].map((h) => h.textContent?.trim());
    expect(headings).toEqual(["Decide now", "Prioritized"]);
    expect(cards()).toHaveLength(40);

    const more = [...container.querySelectorAll("button")].find((el) => el.textContent === "Show more decisions");
    expect(more).toBeDefined();
    await act(async () => {
      more!.click();
    });
    await flush();
    expect(cards()).toHaveLength(80);
    expect(cards()[0]).toBe("item-250");
    expect(cards()[1]).toBe("item-319");
    expect(renders).toBeGreaterThan(0);
    expect(renders).toBeLessThanOrEqual(renderBudget);
  });

  it("falls back to newest-first and hides Priority controls when prioritization is inactive or on non-mine views", async () => {
    localStorage.setItem(ATTENTION_SORT_KEY, "priority");
    fixture.prioritization = prioritizationMeta(false, 0);
    fixture.byView = {
      mine: [
        card("older-rank-1", { rank: 1, activityAt: "2026-08-02T10:00:00.000Z" }),
        card("newer-rank-2", { rank: 2, activityAt: "2026-08-02T14:55:00.000Z" }),
      ],
      all: [
        card("older-rank-1", { rank: 1, activityAt: "2026-08-02T10:00:00.000Z" }),
        card("newer-rank-2", { rank: 2, activityAt: "2026-08-02T14:55:00.000Z" }),
      ],
    };

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["newer-rank-2", "older-rank-1"]));

    const popover = await openSort();
    const optionTexts = [...popover.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(optionTexts).toEqual(["Newest first", "Oldest first"]);

    fixture.prioritization = prioritizationMeta(true, 2);
    await visit("/decisions?view=all");
    await vi.waitFor(() => expect(cards()).toEqual(["newer-rank-2", "older-rank-1"]));
    const allPopover = await openSort();
    expect([...allPopover.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual([
      "Newest first",
      "Oldest first",
    ]);
  });

  it("prioritizes items and exposes Sort and Reset controls on mobile", async () => {
    fixture.isMobile = true;
    fixture.prioritization = prioritizationMeta(true, 2);
    fixture.byView = {
      mine: [
        card("newest-low", { rank: 2, activityAt: "2026-08-02T14:55:00.000Z" }),
        card("older-high", { rank: 1, activityAt: "2026-08-02T10:00:00.000Z" }),
      ],
    };

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["older-high", "newest-low"]));

    const popover = await openSort();
    const optionTexts = [...popover.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(optionTexts).toEqual(["Priority", "Newest first", "Oldest first", "Reset learned priorities"]);
  });
});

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
      return {
        companyId: "company",
        generatedAt: fixture.generatedAt,
        items: [...(fixture.byView[view] ?? [])],
        viewCounts: { mine: 3, unassigned: 0, company: 0, archived: 0, all: 3 },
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
  AttentionInteractionResolver: ({ interactionId }: { interactionId: string }) => <span>{interactionId}</span>,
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

  it("sorts by priority with Decide-now pinned first when active, respects sort switching, and resets learned priorities", async () => {
    fixture.prioritization = prioritizationMeta(true, 3);
    fixture.byView = {
      mine: [
        // Newest activity, lowest priority rank
        card("newest-low-priority", { rank: 3, activityAt: "2026-08-02T14:55:00.000Z" }),
        // Older activity, highest priority rank
        card("older-top-priority", { rank: 1, activityAt: "2026-08-02T10:00:00.000Z" }),
        // Explicit decide-by today should pin before non-decide-now items
        card("due-today", { rank: 2, activityAt: "2026-08-02T12:00:00.000Z", decideBy: "today" }),
        // Stale card remains in the collapsed stale group
        card("stale-item", { rank: 4, activityAt: "2026-07-01T10:00:00.000Z", stale: true }),
      ],
    };

    await visit("/decisions");
    await vi.waitFor(() => expect(cards()).toEqual(["due-today", "older-top-priority", "newest-low-priority"]));

    // Sort popover exposes Priority, Newest first, Oldest first, and Reset learned priorities
    const popover = await openSort();
    const optionTexts = [...popover.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(optionTexts).toEqual(["Priority", "Newest first", "Oldest first", "Reset learned priorities"]);

    // Switch to Newest first -> respects user preference and persists
    await chooseSort("Newest first");
    expect(cards()).toEqual(["newest-low-priority", "due-today", "older-top-priority"]);
    expect(localStorage.getItem(ATTENTION_SORT_KEY)).toBe("newest");

    // Switch to Oldest first
    await chooseSort("Oldest first");
    expect(cards()).toEqual(["older-top-priority", "due-today", "newest-low-priority"]);

    // Switch back to Priority
    await chooseSort("Priority");
    expect(cards()).toEqual(["due-today", "older-top-priority", "newest-low-priority"]);

    // Reset learned priorities triggers the API and refetches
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

    // Switch Group by -> No grouping
    await act(async () => {
      filterTrigger().click();
    });
    await flush();
    const noGroupBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-filter-options="group-by"] button')].find(
      (btn) => btn.textContent?.trim() === "No grouping",
    );
    expect(noGroupBtn).toBeDefined();
    await act(async () => {
      noGroupBtn!.click();
    });
    await flush();

    const headings = [...container.querySelectorAll("h2")].map((h) => h.textContent?.trim());
    expect(headings).toContain("Decide now");
    expect(headings).toContain("Prioritized");
    expect(cards()).toEqual(["due-today", "top-ranked"]);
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

    // Even when active on mine, switching to ?view=all falls back cleanly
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

// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AttentionItem } from "@paperclipai/shared";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  items: [] as AttentionItem[],
  primaryClicks: [] as string[],
  navigate: vi.fn(),
  breadcrumbs: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  setPanelVisible: vi.fn(),
  closeCalls: [] as Array<{ sourceKind: string; sourceId: string; mode: string }>,
  restoreCalls: [] as string[],
}));

vi.mock("@/api/inboxDismissals", () => ({
  inboxDismissalsApi: {
    restore: vi.fn(async (_companyId: string, key: string) => {
      fixture.restoreCalls.push(key);
      return {};
    }),
    dismiss: vi.fn(async () => ({})),
  },
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }) }));
vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({
    openPanel: fixture.openPanel,
    closePanel: fixture.closePanel,
    setPanelVisible: fixture.setPanelVisible,
    panelVisible: true,
  }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ userId: "reviewer" }),
}));
vi.mock("@/lib/router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/router")>()),
  useNavigate: () => fixture.navigate,
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { list: async () => [{ id: "agent-cos", name: "Chief of Staff" }] as Agent[] },
}));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: async () => ({
      users: [{ principalId: "reviewer", status: "active", user: { name: "Dotta" } }],
    }),
    getCurrentBoardAccess: async () => ({
      userId: "reviewer",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company"],
      memberships: [{ companyId: "company", membershipRole: "owner", status: "active" }],
    }),
  },
}));
vi.mock("@/api/attention", () => ({
  attentionApi: {
    claim: vi.fn(async () => ({})),
    close: vi.fn(async (_companyId: string, sourceKind: string, sourceId: string, payload: { mode: string }) => {
      fixture.closeCalls.push({ sourceKind, sourceId, mode: payload.mode });
      fixture.items = fixture.items.filter((item) => item.id !== sourceId);
      return { until: null };
    }),
    list: async () => ({
      items: [...fixture.items],
      viewCounts: { mine: fixture.items.length, unassigned: 0, company: 0, archived: 0, all: fixture.items.length },
      receipts: [],
    }),
    history: async () => ({ items: [], nextCursor: null }),
    runHistory: async () => ({ items: [], nextCursor: null }),
  },
}));
vi.mock("motion/react", () => ({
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
  AttentionInteractionResolver: ({
    interactionId,
    footerSlot,
    artifactRow,
  }: {
    interactionId: string;
    footerSlot?: ReactNode;
    artifactRow?: ReactNode;
  }) => (
    <div>
      {artifactRow}
      <textarea data-testid={`note-${interactionId}`} aria-label={`Note for ${interactionId}`} />
      <div data-decision-footer>
        {footerSlot}
        <div data-decision-actions>
          <button type="button" data-slot="button" data-variant="outline">
            Reject
          </button>
          <button
            type="button"
            data-slot="button"
            data-variant="default"
            onClick={() => fixture.primaryClicks.push(interactionId)}
          >
            Approve {interactionId}
          </button>
        </div>
      </div>
    </div>
  ),
}));

function makeCard(id: string, minutesAgo: number, extra: { withArtifact?: boolean } = {}): AttentionItem {
  return {
    id,
    dismissalKey: `key:${id}`,
    changeFingerprint: `fp:${id}`,
    sourceKind: "issue_thread_interaction",
    inlineResolvable: true,
    closeModes: ["archive", "snooze"],
    subject: {
      id,
      kind: "interaction",
      title: `Card ${id}`,
      href: `/PAP/issues/PAP-${id}`,
      metadata: {
        issueId: `task-${id}`,
        ...(extra.withArtifact ? { targetDocumentKey: "plan" } : {}),
      },
    },
    relatedIssue: {
      id: `task-${id}`,
      identifier: `PAP-${id}`,
      title: `Task ${id}`,
      href: `/PAP/issues/PAP-${id}`,
    },
    project: null,
    originAgentName: null,
    activityAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    audience: { kind: "user", userId: "reviewer", reason: "addressee" },
  } as unknown as AttentionItem;
}

let root: Root;
let container: HTMLDivElement;
let client: QueryClient | null = null;

beforeEach(() => {
  fixture.items = [makeCard("1", 1, { withArtifact: true }), makeCard("2", 2), makeCard("3", 3)];
  fixture.primaryClicks = [];
  fixture.closeCalls = [];
  fixture.restoreCalls = [];
  fixture.navigate.mockReset();
  fixture.openPanel.mockReset();
  fixture.closePanel.mockReset();
  localStorage.clear();
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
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

async function renderPage() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client!}>
        <MemoryRouter initialEntries={["/PAP/decisions"]}>
          <CoordinatorNeedsYou />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
  await flush();
}

function selectedCardId(): string | null {
  return container.querySelector<HTMLElement>('[data-attention-card][data-keyboard-selected="true"]')?.dataset.attentionCard ?? null;
}

function dispatchKey(key: string, init: KeyboardEventInit = {}, target: EventTarget = window) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

describe("CoordinatorNeedsYou keyboard shortcuts", () => {
  it("uses explicit selection only — hovering does not target a card and j/k/Esc/click manage selection", async () => {
    await renderPage();
    expect(selectedCardId()).toBeNull();

    const firstCard = container.querySelector<HTMLElement>('[data-attention-card="1"]')!;
    act(() => {
      firstCard.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(selectedCardId()).toBeNull();

    // Unselected y and Cmd+Enter do nothing
    dispatchKey("y");
    dispatchKey("Enter", { metaKey: true });
    expect(fixture.closeCalls).toEqual([]);
    expect(fixture.primaryClicks).toEqual([]);

    // j selects first, then second; k moves back; Esc clears
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");
    dispatchKey("ArrowDown");
    expect(selectedCardId()).toBe("2");
    dispatchKey("k");
    expect(selectedCardId()).toBe("1");
    dispatchKey("Escape");
    expect(selectedCardId()).toBeNull();

    // Clicking a card selects it explicitly
    const thirdCard = container.querySelector<HTMLElement>('[data-attention-card="3"]')!;
    act(() => {
      thirdCard.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(selectedCardId()).toBe("3");
  });

  it("archives the selected card with y, advances selection, and undoes with u", async () => {
    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    dispatchKey("y");
    await flush();

    expect(fixture.closeCalls).toEqual([{ sourceKind: "issue_thread_interaction", sourceId: "1", mode: "archive" }]);
    // Selection advances to card 2 after card 1 leaves the list
    expect(selectedCardId()).toBe("2");

    dispatchKey("u");
    await flush();
    expect(fixture.restoreCalls).toEqual(["key:1"]);
  });

  it("runs the selected card's primary action on Cmd+Enter (including from a card textarea, not from toolbar search)", async () => {
    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Cmd+Enter on the page triggers primary button of selected card
    dispatchKey("Enter", { metaKey: true });
    expect(fixture.primaryClicks).toEqual(["1"]);

    // Cmd+Enter inside the selected card's textarea also triggers its primary action
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="note-1"]')!;
    textarea.focus();
    dispatchKey("Enter", { metaKey: true }, textarea);
    expect(fixture.primaryClicks).toEqual(["1", "1"]);

    // Cmd+Enter inside the toolbar search input does NOT trigger the card's primary action
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search decisions"]')!;
    searchInput.focus();
    dispatchKey("Enter", { metaKey: true }, searchInput);
    expect(fixture.primaryClicks).toEqual(["1", "1"]);
  });

  it("reveals Cmd shortcut hints only while holding Cmd with a card selected", async () => {
    await renderPage();
    const section = container.querySelector<HTMLElement>(".coordinator-needs-you")!;

    // No card selected: holding Meta does not enable hints
    dispatchKey("Meta");
    expect(section.dataset.shortcutHints).toBeUndefined();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", bubbles: true }));
    });

    // Select card 1: holding Meta enables hints, keyup and blur clear them
    dispatchKey("j");
    dispatchKey("Meta");
    expect(section.dataset.shortcutHints).toBe("cmd");
    expect(section.dataset.shortcutPlatform).toBe("mac");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", bubbles: true }));
    });
    expect(section.dataset.shortcutHints).toBeUndefined();

    dispatchKey("Meta");
    expect(section.dataset.shortcutHints).toBe("cmd");
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(section.dataset.shortcutHints).toBeUndefined();
  });

  it("opens linked task with o and opens artifact review or task with Enter", async () => {
    await renderPage();
    // Card 1 has a plan artifact; Enter opens review panel, o opens linked task
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    dispatchKey("Enter");
    expect(fixture.openPanel).toHaveBeenCalled();

    dispatchKey("o");
    expect(fixture.navigate).toHaveBeenCalledWith("/PAP/issues/PAP-1");

    // Card 2 has no artifact; Enter navigates to the task
    dispatchKey("j");
    expect(selectedCardId()).toBe("2");
    dispatchKey("Enter");
    expect(fixture.navigate).toHaveBeenCalledWith("/PAP/issues/PAP-2");
  });
});

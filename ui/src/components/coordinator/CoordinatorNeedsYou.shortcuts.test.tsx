// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { MemoryRouter, useLocation, useSearchParams } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AttentionItem } from "@paperclipai/shared";
import { KeyboardShortcutsCheatsheetContent } from "@/components/KeyboardShortcutsCheatsheet";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  selectedCompanyId: "company",
  items: [] as AttentionItem[],
  itemsByView: null as null | Record<string, AttentionItem[]>,
  holdListViews: new Set<string>(),
  primaryClicks: [] as string[],
  navigate: vi.fn(),
  breadcrumbs: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  setPanelVisible: vi.fn(),
  pushToast: vi.fn(),
  closeCalls: [] as Array<{ sourceKind: string; sourceId: string; mode: string }>,
  restoreCalls: [] as string[],
  closeHandler: null as null | ((sourceId: string) => Promise<{ until: null }>),
  restoreHandler: null as null | ((key: string) => Promise<object>),
  primaryActionHandler: null as null | ((interactionId: string) => Promise<void>),
  reducedMotion: true,
  motionProps: [] as Array<{ initial: unknown; exit: unknown }>,
}));

vi.mock("@/api/inboxDismissals", () => ({
  inboxDismissalsApi: {
    restore: vi.fn(async (_companyId: string, key: string) => {
      fixture.restoreCalls.push(key);
      if (fixture.restoreHandler) {
        return fixture.restoreHandler(key);
      }
      return {};
    }),
    dismiss: vi.fn(async () => ({})),
  },
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: fixture.selectedCompanyId }) }));
vi.mock("@/context/ToastContext", () => ({
  useOptionalToastActions: () => ({ pushToast: fixture.pushToast }),
  useToastActions: () => ({ pushToast: fixture.pushToast }),
}));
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
      if (fixture.closeHandler) {
        return fixture.closeHandler(sourceId);
      }
      fixture.items = fixture.items.filter((item) => item.id !== sourceId);
      return { until: null };
    }),
    list: async (_companyId: string, options?: { view?: string }) => {
      if (options?.view && fixture.holdListViews.has(options.view)) {
        return new Promise<never>(() => {});
      }
      const items = options?.view && fixture.itemsByView && options.view in fixture.itemsByView
        ? [...fixture.itemsByView[options.view]!]
        : [...fixture.items];
      return {
        items,
        viewCounts: { mine: fixture.items.length, unassigned: 0, company: 0, archived: 0, all: fixture.items.length },
        receipts: [],
      };
    },
    history: async () => ({ items: [], nextCursor: null }),
    runHistory: async () => ({ items: [], nextCursor: null }),
  },
}));
vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  LayoutGroup: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => fixture.reducedMotion,
  motion: {
    div: ({ children, id, tabIndex, initial, exit }: { children: ReactNode; id?: string; tabIndex?: number; initial?: unknown; exit?: unknown }) => {
      fixture.motionProps.push({ initial, exit });
      return <div id={id} tabIndex={tabIndex}>{children}</div>;
    },
  },
}));
vi.mock("@/components/PropertiesPanel", () => ({ PROPERTIES_PANE_HEADER_SLOT_ID: "test-sidebar" }));
vi.mock("@/components/DecisionResolver", () => ({ DecisionResolver: () => null }));
vi.mock("@/components/AttentionInteractionResolver", () => ({
  AttentionInteractionResolver: ({
    interactionId,
    footerSlot,
    artifactRow,
    onResolving,
    onResolveFailed,
    onResolved,
  }: {
    interactionId: string;
    footerSlot?: ReactNode;
    artifactRow?: ReactNode;
    onResolving?: (optimistic?: { label?: string; outcome?: string }) => void;
    onResolveFailed?: (error?: unknown) => void;
    onResolved?: (resolved?: { status: string }) => void;
  }) => {
    const [draftNote, setDraftNote] = useState("");
    const [selectedChoice, setSelectedChoice] = useState<string | null>(null);
    return (
      <div>
        {artifactRow}
        <button
          type="button"
          role="radio"
          aria-checked={selectedChoice === "option-a"}
          data-testid={`choice-${interactionId}`}
          onClick={() => setSelectedChoice("option-a")}
        >
          Option A
        </button>
        <textarea
          data-testid={`note-${interactionId}`}
          aria-label={`Note for ${interactionId}`}
          value={draftNote}
          onChange={(event) => setDraftNote(event.target.value)}
        />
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
              onClick={() => {
                fixture.primaryClicks.push(interactionId);
                if (fixture.primaryActionHandler) {
                  onResolving?.({ label: "Approved", outcome: "accepted" });
                  void fixture.primaryActionHandler(interactionId).then(
                    () => onResolved?.({ status: "accepted" }),
                    (err) => onResolveFailed?.(err),
                  );
                }
              }}
            >
              Approve {interactionId}
            </button>
          </div>
        </div>
      </div>
    );
  },
}));

function makeCard(
  id: string,
  minutesAgo: number,
  extra: { withArtifact?: boolean; audienceUserId?: string; stale?: boolean } = {},
): AttentionItem {
  return {
    id,
    dismissalKey: `key:${id}`,
    changeFingerprint: `fp:${id}`,
    sourceKind: "issue_thread_interaction",
    inlineResolvable: true,
    closeModes: extra.stale ? ["archive", "snooze", "withdraw"] : ["archive", "snooze"],
    ...(extra.stale ? { stale: { ageDays: 14, reason: "inactive" }, required: false } : {}),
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
    audience: { kind: "user", userId: extra.audienceUserId ?? "reviewer", reason: "addressee" },
  } as unknown as AttentionItem;
}

function makeRetryLimitCard(id: string, taskId: string, minutesAgo: number): AttentionItem {
  return {
    id,
    dismissalKey: `key:${id}`,
    changeFingerprint: `fp:${id}`,
    sourceKind: "failed_run",
    inlineResolvable: false,
    closeModes: ["archive"],
    subject: {
      id,
      kind: "run",
      title: `Limit ${id}`,
      href: `/PAP/issues/${taskId}`,
      metadata: {},
    },
    relatedIssue: {
      id: taskId,
      identifier: taskId,
      title: `Task ${taskId}`,
      href: `/PAP/issues/${taskId}`,
    },
    providerLimit: {
      grouping: "retry_chain",
      state: "scheduled",
      attempts: 1,
      resetAt: null,
      retryAt: null,
      agentId: "agent-cos",
      agentName: "Chief of Staff",
      runId: `run-${id}`,
    },
    project: null,
    originAgentName: "Chief of Staff",
    activityAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    audience: { kind: "user", userId: "reviewer", reason: "addressee" },
  } as unknown as AttentionItem;
}

let root: Root;
let container: HTMLDivElement;
let client: QueryClient | null = null;
let currentPath = "/PAP/decisions";
let setRouterSearchParams: ReturnType<typeof useSearchParams>[1] | null = null;

function LocationProbe() {
  currentPath = useLocation().pathname;
  setRouterSearchParams = useSearchParams()[1];
  return null;
}

beforeEach(() => {
  fixture.selectedCompanyId = "company";
  fixture.items = [makeCard("1", 1, { withArtifact: true }), makeCard("2", 2), makeCard("3", 3)];
  fixture.itemsByView = null;
  fixture.holdListViews.clear();
  fixture.primaryClicks = [];
  fixture.closeCalls = [];
  fixture.restoreCalls = [];
  fixture.closeHandler = null;
  fixture.restoreHandler = null;
  fixture.primaryActionHandler = null;
  fixture.reducedMotion = true;
  fixture.motionProps = [];
  document.documentElement.style.removeProperty("--decision-card-motion-travel");
  document.documentElement.style.removeProperty("--decision-card-motion-enter-scale");
  document.documentElement.style.removeProperty("--decision-card-motion-exit-scale");
  currentPath = "/PAP/decisions";
  fixture.navigate.mockReset();
  fixture.openPanel.mockReset();
  fixture.closePanel.mockReset();
  fixture.pushToast.mockReset();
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

async function rerenderPage(initialEntry = "/PAP/decisions") {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client!}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <CoordinatorNeedsYou />
          <LocationProbe />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
  await flush();
}

async function renderPage(initialEntry = "/PAP/decisions") {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await rerenderPage(initialEntry);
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
    expect(currentPath).toBe("/PAP/issues/PAP-1");

    // Card 2 has no artifact; Enter navigates to the task
    dispatchKey("j");
    expect(selectedCardId()).toBe("2");
    dispatchKey("Enter");
    expect(currentPath).toBe("/PAP/issues/PAP-2");
  });

  it("does not allow u to race an in-flight archive and preserves undo if restore fails", async () => {
    let resolveClose!: () => void;
    fixture.closeHandler = (sourceId: string) =>
      new Promise<{ until: null }>((resolve) => {
        resolveClose = () => {
          fixture.items = fixture.items.filter((item) => item.id !== sourceId);
          resolve({ until: null });
        };
      });
    let failRestore = true;
    fixture.restoreHandler = async () => {
      if (failRestore) {
        failRestore = false;
        throw new Error("temporary failure");
      }
      return {};
    };

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Start archive (hides immediately); pressing u while close is in flight
    // optimistically brings the card back without racing the close request.
    dispatchKey("y");
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();
    dispatchKey("u");
    expect(container.querySelector('[data-attention-card="1"]')).not.toBeNull();
    expect(selectedCardId()).toBe("1");
    await flush();
    expect(fixture.closeCalls).toHaveLength(1);
    expect(fixture.restoreCalls).toEqual([]);

    // Once archive settles, the queued restore runs; a failed restore preserves undo for retry.
    resolveClose();
    await flush();
    await flush();
    expect(fixture.restoreCalls).toEqual(["key:1"]);

    // Retry u succeeds
    dispatchKey("u");
    await flush();
    expect(fixture.restoreCalls).toEqual(["key:1", "key:1"]);
  });

  it("skips cards hidden inside a collapsed usage-limit details group until expanded", async () => {
    fixture.items = [
      makeCard("1", 1),
      makeRetryLimitCard("lim-1", "PAP-10", 2),
      makeRetryLimitCard("lim-2", "PAP-11", 3),
      makeCard("2", 4),
    ];
    await renderPage();

    // Closed <details> hides lim-1 and lim-2 from keyboard selection
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");
    dispatchKey("j");
    expect(selectedCardId()).toBe("2");
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Expanding the <details> makes the grouped problem cards navigable after Decisions
    const details = container.querySelector<HTMLDetailsElement>("details")!;
    act(() => {
      details.open = true;
    });
    dispatchKey("j");
    expect(selectedCardId()).toBe("2");
    dispatchKey("j");
    expect(selectedCardId()).toBe("lim-1");
    dispatchKey("j");
    expect(selectedCardId()).toBe("lim-2");
  });

  it("moves DOM focus to the selected card on j/k so Enter never activates a button on the previous card", async () => {
    await renderPage();
    const card1Approve = container.querySelector<HTMLButtonElement>('[data-attention-card="1"] [data-variant="default"]')!;
    card1Approve.focus();
    expect(document.activeElement).toBe(card1Approve);

    // Select card 1, then move to card 2; focus must move off card 1's button onto card 2
    dispatchKey("j", {}, card1Approve);
    dispatchKey("j", {}, document.activeElement ?? window);
    expect(selectedCardId()).toBe("2");
    const card2 = container.querySelector<HTMLElement>('[data-attention-card="2"]')!;
    expect(document.activeElement).toBe(card2);

    // Pressing Enter acts on card 2 (navigating to PAP-2), NOT card 1's Approve button
    dispatchKey("Enter", {}, document.activeElement ?? window);
    expect(fixture.primaryClicks).toEqual([]);
    expect(currentPath).toBe("/PAP/issues/PAP-2");
  });

  it("ignores held-key repeat events for actionable shortcuts while allowing j/k navigation", async () => {
    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    dispatchKey("y", { repeat: true });
    dispatchKey("Enter", { repeat: true });
    dispatchKey("Enter", { metaKey: true, repeat: true });
    expect(fixture.closeCalls).toEqual([]);
    expect(fixture.openPanel).not.toHaveBeenCalled();
    expect(fixture.primaryClicks).toEqual([]);

    dispatchKey("j", { repeat: true });
    expect(selectedCardId()).toBe("2");
  });

  it("honors AttentionForOtherGate when Cmd+Enter triggers a card addressed to another user", async () => {
    fixture.items = [makeCard("1", 1, { audienceUserId: "other-user" })];
    await renderPage();

    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    dispatchKey("Enter", { metaKey: true });
    expect(fixture.primaryClicks).toEqual([]);
    expect(container.querySelector("[data-attention-for-other-prompt]")).not.toBeNull();
  });

  it("ignores late archive callbacks after switching companies so u never restores into the wrong company", async () => {
    fixture.selectedCompanyId = "company-a";
    fixture.items = [makeCard("1", 1), makeCard("2", 2)];
    let resolveArchive!: (value: { until: null }) => void;
    fixture.closeHandler = () => new Promise<{ until: null }>((resolve) => {
      resolveArchive = resolve;
    });

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Start archiving card 1 in company-a, then switch to company-b before the request resolves.
    dispatchKey("y");
    await flush();
    expect(fixture.closeCalls).toEqual([
      { sourceKind: "issue_thread_interaction", sourceId: "1", mode: "archive" },
    ]);

    fixture.selectedCompanyId = "company-b";
    fixture.items = [makeCard("b-1", 1)];
    await rerenderPage();

    // Now the late archive response from company-a arrives.
    await act(async () => {
      resolveArchive({ until: null });
    });
    await flush();

    // Pressing u in company-b must NOT call restore for company-a's card against company-b.
    dispatchKey("u");
    await flush();
    expect(fixture.restoreCalls).toEqual([]);
  });

  it("shows classic Decisions shortcuts (including x) when coordinator layout is disabled", async () => {
    await act(async () => {
      root.render(<KeyboardShortcutsCheatsheetContent coordinatorDecisions={false} />);
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Dismiss decision");
    expect(text).toContain("Expand or collapse decision");
    expect(text).not.toContain("Undo last archive");
    expect(text).not.toContain("Open card actions menu");
  });

  it("optimistically hides cards and advances selection immediately on y before the roundtrip finishes, and rolls back on failure", async () => {
    let resolveFirst!: () => void;
    let rejectSecond!: (error: Error) => void;
    fixture.closeHandler = (sourceId: string) =>
      new Promise<{ until: null }>((resolve, reject) => {
        if (sourceId === "1") {
          resolveFirst = () => {
            fixture.items = fixture.items.filter((item) => item.id !== sourceId);
            resolve({ until: null });
          };
        } else {
          rejectSecond = reject;
        }
      });

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Press y on card 1 — must hide immediately and advance to card 2 BEFORE close resolves.
    dispatchKey("y");
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();
    expect(selectedCardId()).toBe("2");

    // Rapid-fire second y on card 2 while card 1's request is still in flight.
    dispatchKey("y");
    expect(container.querySelector('[data-attention-card="2"]')).toBeNull();
    expect(selectedCardId()).toBe("3");
    await flush();
    expect(fixture.closeCalls).toEqual([
      { sourceKind: "issue_thread_interaction", sourceId: "1", mode: "archive" },
      { sourceKind: "issue_thread_interaction", sourceId: "2", mode: "archive" },
    ]);

    // Card 2 fails on server -> rolls back into view; card 1 succeeds -> stays hidden.
    await act(async () => {
      resolveFirst();
      rejectSecond(new Error("server unavailable"));
    });
    await flush();
    await flush();

    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();
    expect(container.querySelector('[data-attention-card="2"]')).not.toBeNull();
  });

  it("optimistically restores an archived card immediately on u even after refetch removed it, before restore resolves", async () => {
    let resolveRestore!: () => void;
    fixture.restoreHandler = () =>
      new Promise<object>((resolve) => {
        resolveRestore = () => {
          fixture.items = [makeCard("1", 1, { withArtifact: true }), ...fixture.items];
          resolve({});
        };
      });

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Archive card 1 and let close + feed refetch remove it from server items.
    dispatchKey("y");
    await flush();
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();
    expect(selectedCardId()).toBe("2");

    // Press u — card 1 must reappear immediately and become selected BEFORE restore resolves.
    dispatchKey("u");
    expect(container.querySelector('[data-attention-card="1"]')).not.toBeNull();
    expect(selectedCardId()).toBe("1");
    expect(fixture.restoreCalls).toEqual(["key:1"]);

    await act(async () => {
      resolveRestore();
    });
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).not.toBeNull();
  });

  it("optimistically advances selection on Cmd+Enter primary action before mutation settles, and rolls back on failure", async () => {
    let rejectPrimary!: (error: Error) => void;
    fixture.primaryActionHandler = () =>
      new Promise<void>((_resolve, reject) => {
        rejectPrimary = reject;
      });

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Cmd+Enter immediately starts optimistic resolve and advances selection to card 2.
    dispatchKey("Enter", { metaKey: true });
    expect(fixture.primaryClicks).toEqual(["1"]);
    expect(selectedCardId()).toBe("2");

    // When the mutation rejects, card 1 rolls back into the list.
    await act(async () => {
      rejectPrimary(new Error("conflict"));
    });
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).not.toBeNull();
  });

  it("preserves per-card request order and hidden state when archive, restore, and second archive overlap", async () => {
    const order: string[] = [];
    let resolveRestore!: () => void;
    let resolveSecondClose!: () => void;
    let closeCalls = 0;

    fixture.closeHandler = (sourceId: string) => {
      closeCalls += 1;
      const callNum = closeCalls;
      order.push(`close:${callNum}:start`);
      if (callNum === 1) {
        fixture.items = fixture.items.filter((item) => item.id !== sourceId);
        order.push("close:1:end");
        return Promise.resolve({ until: null });
      }
      return new Promise<{ until: null }>((resolve) => {
        resolveSecondClose = () => {
          fixture.items = fixture.items.filter((item) => item.id !== sourceId);
          order.push("close:2:end");
          resolve({ until: null });
        };
      });
    };
    fixture.restoreHandler = () => {
      order.push("restore:1:start");
      return new Promise<object>((resolve) => {
        resolveRestore = () => {
          fixture.items = [makeCard("1", 1, { withArtifact: true }), ...fixture.items];
          order.push("restore:1:end");
          resolve({});
        };
      });
    };

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // 1. Archive card 1 and let archive1 finish.
    dispatchKey("y");
    await flush();
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();

    // 2. Press u to restore card 1 — card 1 returns optimistically while restore is still in flight.
    dispatchKey("u");
    expect(container.querySelector('[data-attention-card="1"]')).not.toBeNull();
    expect(selectedCardId()).toBe("1");
    expect(order).toEqual(["close:1:start", "close:1:end", "restore:1:start"]);

    // 3. Press y again while restore1 is still running — card 1 must hide immediately and queue behind restore1.
    dispatchKey("y");
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();
    expect(selectedCardId()).toBe("2");
    await flush();
    expect(order).toEqual(["close:1:start", "close:1:end", "restore:1:start"]);

    // 4. Restore1 finishes — must NOT resurrect card 1; only now does close2 start.
    await act(async () => {
      resolveRestore();
    });
    await flush();
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();
    expect(order).toEqual([
      "close:1:start",
      "close:1:end",
      "restore:1:start",
      "restore:1:end",
      "close:2:start",
    ]);

    // 5. Close2 finishes — card 1 stays hidden and server saw strict close -> restore -> close.
    await act(async () => {
      resolveSecondClose();
    });
    await flush();
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();
    expect(order).toEqual([
      "close:1:start",
      "close:1:end",
      "restore:1:start",
      "restore:1:end",
      "close:2:start",
      "close:2:end",
    ]);
  });

  it("preserves draft selections and typed answers when an optimistic submission fails", async () => {
    let rejectPrimary!: (error: Error) => void;
    fixture.primaryActionHandler = () =>
      new Promise<void>((_resolve, reject) => {
        rejectPrimary = reject;
      });

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Select a choice and type an answer into card 1's resolver before submitting.
    const choiceBtn = container.querySelector<HTMLButtonElement>('[data-testid="choice-1"]')!;
    const noteEl = container.querySelector<HTMLTextAreaElement>('[data-testid="note-1"]')!;
    act(() => {
      choiceBtn.click();
    });
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      valueSetter?.call(noteEl, "Keep this draft answer");
      noteEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(choiceBtn.getAttribute("aria-checked")).toBe("true");
    expect(noteEl.value).toBe("Keep this draft answer");

    // Submit optimistically — optimistic receipt takes over and selection advances to card 2.
    dispatchKey("Enter", { metaKey: true });
    expect(selectedCardId()).toBe("2");
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();

    // Submission fails — card 1 rolls back with both selection and typed draft intact.
    await act(async () => {
      rejectPrimary(new Error("server rejected"));
    });
    await flush();
    const restoredCard = container.querySelector<HTMLElement>('[data-attention-card="1"]');
    expect(restoredCard).not.toBeNull();
    expect(restoredCard!.querySelector<HTMLButtonElement>('[data-testid="choice-1"]')?.getAttribute("aria-checked")).toBe("true");
    expect(restoredCard!.querySelector<HTMLTextAreaElement>('[data-testid="note-1"]')?.value).toBe("Keep this draft answer");
  });

  it("reads decision card enter and exit motion values from shared CSS motion tokens", async () => {
    fixture.reducedMotion = false;
    document.documentElement.style.setProperty("--decision-card-motion-travel", "-14");
    document.documentElement.style.setProperty("--decision-card-motion-enter-scale", "0.94");
    document.documentElement.style.setProperty("--decision-card-motion-exit-scale", "0.91");

    await renderPage();

    expect(fixture.motionProps).toContainEqual({
      initial: { opacity: 0, y: -14, scale: 0.94 },
      exit: { opacity: 0, y: -14, scale: 0.91 },
    });
  });

  it("does not leak a failed archive rollback card into another folder after switching views", async () => {
    fixture.itemsByView = {
      mine: [makeCard("1", 1), makeCard("2", 2)],
      waiting: [],
    };
    let rejectArchive!: (error: Error) => void;
    fixture.closeHandler = () =>
      new Promise<{ until: null }>((_resolve, reject) => {
        rejectArchive = reject;
      });

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Start archiving card 1 in Needs attention.
    dispatchKey("y");
    await flush();
    expect(fixture.closeCalls).toHaveLength(1);

    // Switch to the Waiting folder before the archive request settles.
    const waitingLink = container.querySelector<HTMLAnchorElement>('a[href*="folder=waiting"]')!;
    expect(waitingLink).not.toBeNull();
    act(() => {
      waitingLink.click();
    });
    await flush();
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();

    // Hold any subsequent Waiting feed refetch so rollback cannot be masked by a fast refetch.
    fixture.holdListViews.add("waiting");

    // When the archive from Needs attention fails, card 1 must NOT appear in Waiting.
    await act(async () => {
      rejectArchive(new Error("network error"));
    });
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();
  });

  it("preserves keyboard u retry when a restore started from the archive toast Undo button fails", async () => {
    let failFirstRestore = true;
    fixture.restoreHandler = async () => {
      if (failFirstRestore) {
        failFirstRestore = false;
        throw new Error("temporary restore error");
      }
      fixture.items = [makeCard("1", 1, { withArtifact: true }), ...fixture.items];
      return {};
    };

    await renderPage();
    dispatchKey("j");
    expect(selectedCardId()).toBe("1");

    // Archive card 1 with y and let close settle.
    dispatchKey("y");
    await flush();
    await flush();
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();

    // Trigger Undo from the archive toast action button rather than the keyboard handler.
    const archiveToast = fixture.pushToast.mock.calls
      .map(([arg]) => arg as { id?: string; action?: { label?: string; onClick?: () => void } })
      .find((toast) => toast.id === "attention-close-1" && toast.action?.label === "Undo");
    expect(archiveToast?.action?.onClick).toBeTypeOf("function");

    await act(async () => {
      archiveToast!.action!.onClick!();
    });
    await flush();
    await flush();

    // The toast Undo failed and rolled the card back to hidden.
    expect(fixture.restoreCalls).toEqual(["key:1"]);
    expect(container.querySelector('[data-attention-card="1"]')).toBeNull();

    // Pressing u must still retry restoring card 1 and bring it back.
    dispatchKey("u");
    await flush();
    await flush();
    expect(fixture.restoreCalls).toEqual(["key:1", "key:1"]);
    expect(container.querySelector('[data-attention-card="1"]')).not.toBeNull();
  });

  it("does not leak a failed later bulk-withdraw card into another folder after switching views", async () => {
    fixture.itemsByView = {
      mine: [makeCard("1", 1, { stale: true }), makeCard("2", 2, { stale: true })],
      waiting: [],
    };
    let resolveFirst!: () => void;
    let rejectSecond!: (error: Error) => void;
    fixture.closeHandler = (sourceId: string) =>
      new Promise<{ until: null }>((resolve, reject) => {
        if (sourceId === "1") {
          resolveFirst = () => resolve({ until: null });
        } else {
          rejectSecond = reject;
        }
      });

    await renderPage();

    // Start "Withdraw all stale" for cards 1 and 2 from Needs attention.
    const openDialogButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Withdraw all stale"),
    );
    expect(openDialogButton).toBeDefined();
    await act(async () => {
      openDialogButton!.click();
    });
    await flush();

    const confirmButton = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Withdraw 2 requests"),
    );
    expect(confirmButton).toBeDefined();
    await act(async () => {
      confirmButton!.click();
    });
    await flush();
    expect(fixture.closeCalls).toEqual([
      { sourceKind: "issue_thread_interaction", sourceId: "1", mode: "withdraw" },
    ]);

    // Switch to Waiting while card 1's withdraw request is still in flight.
    const waitingLink = container.querySelector<HTMLAnchorElement>('a[href*="folder=waiting"]')!;
    expect(waitingLink).not.toBeNull();
    act(() => {
      waitingLink.click();
    });
    await flush();
    await flush();
    expect(container.querySelector('[data-attention-card="2"]')).toBeNull();

    // Hold any subsequent Waiting feed refetch so rollback cannot be masked by a fast refetch.
    fixture.holdListViews.add("waiting");

    // Card 1 succeeds, starting card 2; then card 2 fails. Card 2 must NOT appear in Waiting.
    await act(async () => {
      resolveFirst();
    });
    await flush();
    await flush();
    expect(fixture.closeCalls).toEqual([
      { sourceKind: "issue_thread_interaction", sourceId: "1", mode: "withdraw" },
      { sourceKind: "issue_thread_interaction", sourceId: "2", mode: "withdraw" },
    ]);

    await act(async () => {
      rejectSecond(new Error("network error"));
    });
    await flush();
    await flush();
    expect(container.querySelector("[data-attention-stale-group]")).toBeNull();
    expect(container.querySelector('[data-attention-card="2"]')).toBeNull();
  });

  it("clears the keyboard archive undo stack when switching people in Everyone view", async () => {
    fixture.itemsByView = {
      all: [
        makeCard("alice-1", 1, { audienceUserId: "alice" }),
        makeCard("bob-1", 2, { audienceUserId: "bob" }),
      ],
    };
    fixture.closeHandler = async (sourceId: string) => {
      fixture.itemsByView!.all = fixture.itemsByView!.all!.filter((entry) => entry.id !== sourceId);
      return { until: null };
    };

    await renderPage("/PAP/decisions?view=all&for=alice");
    expect(container.querySelector('[data-attention-card="alice-1"]')).not.toBeNull();
    expect(container.querySelector('[data-attention-card="bob-1"]')).toBeNull();

    // Select and archive Alice's card.
    dispatchKey("j");
    expect(selectedCardId()).toBe("alice-1");
    dispatchKey("y");
    await flush();
    await flush();
    expect(fixture.closeCalls).toEqual([
      { sourceKind: "issue_thread_interaction", sourceId: "alice-1", mode: "archive" },
    ]);
    expect(container.querySelector('[data-attention-card="alice-1"]')).toBeNull();

    // Switch the Everyone assignee filter from Alice to Bob (same view=all, different forUserId).
    await act(async () => {
      setRouterSearchParams!(new URLSearchParams("view=all&for=bob"), { replace: true });
    });
    await flush();
    await flush();
    expect(container.querySelector('[data-attention-card="bob-1"]')).not.toBeNull();

    // Pressing u in Bob's scope must NOT restore Alice's archived card.
    dispatchKey("u");
    await flush();
    await flush();
    expect(fixture.restoreCalls).toEqual([]);
    expect(container.querySelector('[data-attention-card="alice-1"]')).toBeNull();
  });
});

// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AttentionItem } from "@paperclipai/shared";
import type { DecisionOutcome } from "@/api/decisions";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  items: [] as AttentionItem[],
  decision: null as DecisionOutcome | null,
  decideHandler: null as null | (() => Promise<DecisionOutcome>),
  stalledReviewHandler: null as null | (() => Promise<object>),
  pushToast: vi.fn(),
  breadcrumbs: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  setPanelVisible: vi.fn(),
  selectedCompany: { id: "company", name: "Paperclip", issuePrefix: "PAP" },
}));

vi.mock("@/api/decisions", () => ({
  decisionsApi: {
    get: vi.fn(async () => fixture.decision),
    list: vi.fn(async () => []),
    decide: vi.fn(async () => {
      if (fixture.decideHandler) return fixture.decideHandler();
      throw new Error("decide handler not set");
    }),
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    decideStalledReview: vi.fn(async () => {
      if (fixture.stalledReviewHandler) return fixture.stalledReviewHandler();
      throw new Error("stalledReview handler not set");
    }),
    get: vi.fn(async () => null),
  },
}));
vi.mock("@/api/inboxDismissals", () => ({
  inboxDismissalsApi: {
    restore: vi.fn(async () => ({})),
    dismiss: vi.fn(async () => ({})),
  },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company",
    selectedCompany: fixture.selectedCompany,
  }),
}));
vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: fixture.pushToast }),
  useOptionalToastActions: () => ({ pushToast: fixture.pushToast }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }) }));
vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({
    openPanel: fixture.openPanel,
    closePanel: fixture.closePanel,
    setPanelVisible: fixture.setPanelVisible,
    panelVisible: false,
  }),
}));
vi.mock("@/components/AttentionInteractionResolver", () => ({ AttentionInteractionResolver: () => null }));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ userId: "reviewer" }),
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
    close: vi.fn(async () => ({ until: null })),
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

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

let root: Root;
let container: HTMLDivElement;
let client: QueryClient | null = null;

beforeEach(() => {
  fixture.items = [];
  fixture.decision = null;
  fixture.decideHandler = null;
  fixture.stalledReviewHandler = null;
  fixture.pushToast.mockReset();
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

async function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false, retryDelay: 0 },
    },
  });
  client = queryClient;
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/PAP/decisions"]}>
          <CoordinatorNeedsYou />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
  await flush();
}

describe("CoordinatorNeedsYou failed-submission draft retention", () => {
  it("preserves selected option and typed input answers in CompactDecision when decide fails", async () => {
    fixture.decision = {
      id: "dec-1",
      companyId: "company",
      originAgentId: "agent-cos",
      originIssueId: "issue-1",
      status: "open",
      title: "Choose rollout strategy",
      body: "Pick one option and include notes.",
      inputs: [{ id: "rationale", label: "Rationale", required: true, placeholder: "Why?" }],
      options: [
        { id: "opt-canary", label: "Canary rollout", description: "10% first", effects: [] },
        { id: "opt-full", label: "Full rollout", description: "100% now", effects: [] },
      ],
      targetSnapshots: {},
      executions: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as DecisionOutcome;

    fixture.items = [{
      id: "dec-1",
      dismissalKey: "decision:dec-1",
      changeFingerprint: "fp:dec-1",
      sourceKind: "decision",
      inlineResolvable: true,
      closeModes: ["archive", "snooze"],
      subject: {
        id: "dec-1",
        kind: "decision",
        title: "Choose rollout strategy",
        href: "/PAP/issues/PAP-1",
        metadata: {},
      },
      relatedIssue: { id: "issue-1", identifier: "PAP-1", title: "Rollout", href: "/PAP/issues/PAP-1" },
      project: null,
      originAgentName: "Chief of Staff",
      activityAt: new Date().toISOString(),
      audience: { kind: "user", userId: "reviewer", reason: "addressee" },
    } as unknown as AttentionItem];

    let rejectDecide!: (error: Error) => void;
    let attempts = 0;
    fixture.decideHandler = () => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise<DecisionOutcome>((_resolve, reject) => {
          rejectDecide = reject;
        });
      }
      return Promise.reject(new Error("decision save failed"));
    };

    await renderPage();

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const canaryRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((btn) => btn.textContent?.includes("Canary rollout"))!;
    expect(textarea).not.toBeNull();
    expect(canaryRadio).not.toBeNull();

    act(() => {
      setTextareaValue(textarea, "Start with canary for safety");
      canaryRadio.click();
    });
    expect(textarea.value).toBe("Start with canary for safety");
    expect(canaryRadio.getAttribute("aria-checked")).toBe("true");

    const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((btn) => btn.textContent?.includes("Submit choice"))!;
    act(() => {
      submitBtn.click();
    });
    // Optimistic receipt replaces visible card while request is in flight.
    expect(container.querySelector('[data-attention-card="dec-1"]')).toBeNull();
    await flush();

    // Reject the decision mutation (and flush retries with 0ms delay).
    await act(async () => {
      rejectDecide(new Error("decision save failed"));
    });
    await flush();
    await flush();
    await flush();

    const restoredCard = container.querySelector<HTMLElement>('[data-attention-card="dec-1"]');
    expect(restoredCard).not.toBeNull();
    const restoredTextarea = restoredCard!.querySelector<HTMLTextAreaElement>("textarea");
    const restoredRadio = Array.from(restoredCard!.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((btn) => btn.textContent?.includes("Canary rollout"));
    expect(restoredTextarea?.value).toBe("Start with canary for safety");
    expect(restoredRadio?.getAttribute("aria-checked")).toBe("true");
  });

  it("preserves typed review note in StalledReviewActions when submission fails", async () => {
    fixture.items = [{
      id: "review-1",
      dismissalKey: "review:review-1",
      changeFingerprint: "fp:review-1",
      sourceKind: "review",
      inlineResolvable: true,
      closeModes: ["archive"],
      subject: {
        id: "issue-review-1",
        kind: "issue",
        title: "Stalled PR review",
        href: "/PAP/issues/PAP-42",
        metadata: { reviewAttentionState: "stalled" },
      },
      relatedIssue: { id: "issue-review-1", identifier: "PAP-42", title: "Stalled PR review", href: "/PAP/issues/PAP-42" },
      project: null,
      originAgentName: "Chief of Staff",
      activityAt: new Date().toISOString(),
      audience: { kind: "user", userId: "reviewer", reason: "addressee" },
    } as unknown as AttentionItem];

    let rejectReview!: (error: Error) => void;
    fixture.stalledReviewHandler = () =>
      new Promise<object>((_resolve, reject) => {
        rejectReview = reject;
      });

    await renderPage();

    const noteEl = container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(noteEl).not.toBeNull();
    act(() => {
      setTextareaValue(noteEl, "Please add regression tests for the retry path.");
    });
    expect(noteEl.value).toBe("Please add regression tests for the retry path.");

    const requestChangesBtn = container.querySelector<HTMLButtonElement>('[data-testid="stalled-review-request-changes"]')!;
    expect(requestChangesBtn).not.toBeNull();
    act(() => {
      requestChangesBtn.click();
    });
    expect(container.querySelector('[data-attention-card="review-1"]')).toBeNull();
    await flush();

    await act(async () => {
      rejectReview(new Error("review save failed"));
    });
    await flush();

    const restoredCard = container.querySelector<HTMLElement>('[data-attention-card="review-1"]');
    expect(restoredCard).not.toBeNull();
    const restoredNote = restoredCard!.querySelector<HTMLTextAreaElement>("textarea");
    expect(restoredNote?.value).toBe("Please add regression tests for the retry path.");
  });
});

// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, ReceivedChatShareSummary } from "@paperclipai/shared";
import * as inboxLib from "@/lib/inbox";
import { queryKeys } from "@/lib/queryKeys";
import { Inbox } from "./Inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  compact: vi.fn(),
  inboxMine: vi.fn(),
  approvals: vi.fn(),
  joinRequests: vi.fn(),
  agents: vi.fn(),
  projects: vi.fn(),
  directory: vi.fn(),
  labels: vi.fn(),
  dismissals: vi.fn(),
  experimentalSettings: vi.fn(),
  attentionSummary: vi.fn(),
  liveRuns: vi.fn(),
  receivedShares: vi.fn(),
  markShareRead: vi.fn(),
  directChats: vi.fn(),
  markDirectChatRead: vi.fn(),
}));
const route = vi.hoisted(() => ({
  params: new URLSearchParams("view=mine"),
  pathname: "/issues",
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listCompact: api.compact,
    inboxMine: api.inboxMine,
    list: vi.fn(async () => []),
    listLabels: api.labels,
    archiveFromInbox: vi.fn(),
  },
}));
vi.mock("@/api/approvals", () => ({ approvalsApi: { list: api.approvals } }));
vi.mock("@/api/chatShares", () => ({ chatSharesApi: { listReceivedPage: api.receivedShares, markRead: api.markShareRead } }));
vi.mock("@/api/directChats", () => ({ directChatsApi: { list: api.directChats, markRead: api.markDirectChatRead } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: api.agents } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: api.projects } }));
vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: api.directory,
    listJoinRequests: api.joinRequests,
  },
}));
vi.mock("@/api/inboxDismissals", () => ({ inboxDismissalsApi: { list: api.dismissals } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: api.experimentalSettings } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { list: vi.fn(async () => []), liveRunsForCompany: api.liveRuns } }));
vi.mock("@/api/attention", () => ({ attentionApi: { summary: api.attentionSummary, taskIndex: vi.fn(async () => ({ taskIds: [] })) } }));
vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/usePreloadTaskChats", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/usePreloadTaskChats")>(),
  usePreloadTaskChats: () => {},
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "user-1", loaded: true }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: true }) }));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => false }));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useUpdateIssueMutation", () => ({ useUpdateIssueMutation: () => ({ mutate: vi.fn() }) }));
vi.mock("@/hooks/useTaskCancellation", () => ({ useTaskCancellation: () => vi.fn(), TaskCancellationDismissedError: class extends Error {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({ useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }) }));
vi.mock("@/hooks/useSharedPolling", () => ({ useSharedPollingQuery: () => ({ enabled: false }), usePublishSharedQueryData: () => {} }));
vi.mock("@/lib/router", () => ({
  useSearchParams: () => [route.params, vi.fn()],
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: route.pathname, search: `?${route.params}`, hash: "" }),
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("@/components/TaskList", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/TaskList")>(),
  TaskList: ({ items }: { items: { issue: Issue }[] }) => (
    <div>{items.map(({ issue }) => <span data-task key={issue.id}>{issue.title}</span>)}</div>
  ),
}));
vi.mock("@/components/TaskListToolbar", () => ({ TaskListToolbar: () => null }));
vi.mock("@/components/TruncatedText", () => ({ TruncatedTextMarqueeProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/ui/flyout", () => ({ FlyoutAppearanceProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/IssueRow", () => ({
  IssueRow: ({ issue }: { issue: Issue }) => <span data-task>{issue.title}</span>,
  InboxArchiveButton: () => null,
}));
vi.mock("@/components/QueryView", () => ({
  useQueryView: (query: { data?: unknown; error?: unknown; refetch: unknown }) => ({
    kind: query.error ? "error" : query.data ? "ready" : "loading",
    error: query.error,
    retry: query.refetch,
  }),
}));

function receivedShare(overrides: Partial<ReceivedChatShareSummary> = {}): ReceivedChatShareSummary {
  return {
    id: "share-1",
    companyId: "company-1",
    issueId: "issue-9",
    issueIdentifier: "PAP-42",
    issueTitle: "Quarterly budget",
    note: "Worth a look before Friday",
    createdByUserId: "user-2",
    createdAt: new Date().toISOString(),
    messageCount: 2,
    artifactCount: 1,
    readAt: null,
    ...overrides,
  };
}

/** Key lookups allowed for each Inbox row in the large-list test. */
const WORK_PER_ROW = 20;

describe("Inbox received chat shares", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  let createIssue: typeof import("../../storybook/fixtures/paperclipData").createIssue;

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    ({ createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>("../../storybook/fixtures/paperclipData"));
    route.params = new URLSearchParams("view=mine");
    route.pathname = "/inbox/mine";
    api.agents.mockResolvedValue([]);
    api.projects.mockResolvedValue([]);
    api.directory.mockResolvedValue({
      users: [{ principalId: "user-2", status: "active", user: { id: "user-2", name: "Dana Sender", email: null, image: null } }],
    });
    api.labels.mockResolvedValue([]);
    api.dismissals.mockResolvedValue([]);
    api.attentionSummary.mockImplementation(() => new Promise<never>(() => {}));
    api.liveRuns.mockResolvedValue([]);
    api.approvals.mockResolvedValue([]);
    api.joinRequests.mockResolvedValue([]);
    api.inboxMine.mockResolvedValue({
      userId: "user-1",
      issues: [createIssue({ id: "task-1", companyId: "company-1", title: "Mine task", parentId: null })],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    });
    api.receivedShares.mockResolvedValue({ shares: [receivedShare()], nextBefore: null });
    api.markShareRead.mockResolvedValue({ readAt: "2026-12-02T00:00:00.000Z" });
    api.directChats.mockResolvedValue([]);
    api.markDirectChatRead.mockResolvedValue({ changed: true });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" }, session: { userId: "user-1" } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  async function renderInbox(tab: "mine" | "unread" = "mine") {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><Inbox tab={tab} surfaceLabel="Inbox" /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.querySelectorAll("[data-task]")).toHaveLength(1));
  }

  it("shows a received share on Mine with its sender, counts, source task and note, and marks it read from the dot", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    await renderInbox();

    await vi.waitFor(() => expect(container.querySelector('[data-chat-share-row="share-1"]')).not.toBeNull());
    const row = container.querySelector<HTMLElement>('[data-chat-share-row="share-1"]')!;
    // The query's signal goes with the request, so a switch of company cancels it.
    expect(api.receivedShares).toHaveBeenCalledWith("company-1", null, { signal: expect.any(AbortSignal) });
    expect(row.textContent).toContain("Dana Sender shared 2 messages and 1 artifact");
    expect(row.textContent).toContain("PAP-42");
    expect(row.textContent).toContain("Quarterly budget");
    expect(row.textContent).toContain("Worth a look before Friday");
    expect(row.querySelector("a")?.getAttribute("href")).toBe("/chats/people/user-2?share=share-1");

    const dot = row.querySelector<HTMLButtonElement>('button[aria-label="Mark as read"]');
    expect(dot).not.toBeNull();
    api.receivedShares.mockResolvedValue({ shares: [receivedShare({ readAt: "2026-12-02T00:00:00.000Z" })], nextBefore: null });
    await act(async () => dot!.click());
    expect(api.markShareRead).toHaveBeenCalledWith("company-1", "share-1");
    await vi.waitFor(() => expect(
      container.querySelector('[data-chat-share-row="share-1"] button[aria-label="Mark as read"]'),
    ).toBeNull());
    expect(container.querySelector('[data-chat-share-row="share-1"]')).not.toBeNull();
  });

  it("opens a share the viewer sent to themself on the share page, where no conversation exists", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    api.receivedShares.mockResolvedValue({ shares: [receivedShare({ createdByUserId: "user-1" })], nextBefore: null });
    await renderInbox();
    await vi.waitFor(() => expect(container.querySelector('[data-chat-share-row="share-1"]')).not.toBeNull());
    expect(container.querySelector('[data-chat-share-row="share-1"] a')?.getAttribute("href")).toBe("/shares/share-1");
  });

  it("keeps only unread shares on the Unread tab", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    api.receivedShares.mockResolvedValue({ shares: [
      receivedShare(),
      receivedShare({ id: "share-2", readAt: "2026-12-02T00:00:00.000Z" }),
    ], nextBefore: null });
    api.compact.mockResolvedValue([createIssue({ id: "task-1", companyId: "company-1", title: "Touched task", parentId: null, isUnreadForMe: true })]);
    await act(async () => {
      root.render(<QueryClientProvider client={client}><Inbox tab="unread" surfaceLabel="Inbox" /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.querySelector('[data-chat-share-row="share-1"]')).not.toBeNull());
    expect(container.querySelector('[data-chat-share-row="share-2"]')).toBeNull();
  });

  it("shows the first page at once and loads older shares on demand", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    api.receivedShares.mockImplementation(async (_companyId: string, before: string | null) =>
      before
        ? { shares: [receivedShare({ id: "share-old" })], nextBefore: null }
        : { shares: [receivedShare()], nextBefore: "2026-11-01T00:00:00.000Z" });
    await renderInbox();
    await vi.waitFor(() => expect(container.querySelector('[data-chat-share-row="share-1"]')).not.toBeNull());
    expect(container.querySelector('[data-chat-share-row="share-old"]')).toBeNull();
    const more = [...container.querySelectorAll("button")].find((button) => button.textContent === "Show more shared messages");
    expect(more).toBeDefined();
    await act(async () => { more!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await vi.waitFor(() => expect(container.querySelector('[data-chat-share-row="share-old"]')).not.toBeNull());
    expect(api.receivedShares).toHaveBeenLastCalledWith("company-1", "2026-11-01T00:00:00.000Z", { signal: expect.any(AbortSignal) });
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Show more shared messages")).toBe(false);
  });

  it("shows a conversation with unread text as a row that opens it, and reads it from the dot", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    const chat = (unreadText: { count: number; latestBody: string; latestAt: string } | null, userId = "user-2") => ({
      id: `chat-${userId}`, companyId: "company-1", userId, lastMessageAt: "2026-12-03T10:00:00.000Z",
      lastMessage: null, unreadCount: unreadText?.count ?? 0, unreadText,
    });
    api.directChats.mockResolvedValue([
      chat({ count: 2, latestBody: "Lunch at noon?", latestAt: "2026-12-03T10:00:00.000Z" }),
      chat(null, "user-3"),
    ]);
    await renderInbox();

    await vi.waitFor(() => expect(container.querySelector('[data-direct-chat-row="user-2"]')).not.toBeNull());
    const row = container.querySelector<HTMLElement>('[data-direct-chat-row="user-2"]')!;
    expect(row.textContent).toContain("Dana Sender sent 2 messages");
    expect(row.textContent).toContain("Lunch at noon?");
    expect(row.querySelector("a")?.getAttribute("href")).toBe("/chats/people/user-2");
    expect(container.querySelector('[data-direct-chat-row="user-3"]')).toBeNull();

    api.directChats.mockResolvedValue([chat(null)]);
    await act(async () => row.querySelector<HTMLButtonElement>('button[aria-label="Mark as read"]')!.click());
    expect(api.markDirectChatRead).toHaveBeenCalledWith("company-1", "user-2", "2026-12-03T10:00:00.000Z");
    await vi.waitFor(() => expect(container.querySelector('[data-direct-chat-row="user-2"]')).toBeNull());
  });

  it("does not say the Inbox is empty while conversations are still loading", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    api.inboxMine.mockResolvedValue({ userId: "user-1", issues: [], contextIssues: [], failureRuns: [], failureIssueIds: [] });
    api.receivedShares.mockResolvedValue({ shares: [], nextBefore: null });
    let answer: (chats: unknown[]) => void = () => {};
    api.directChats.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await act(async () => {
      root.render(<QueryClientProvider client={client}><Inbox tab="mine" surfaceLabel="Inbox" /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(api.directChats).toHaveBeenCalled());
    await vi.waitFor(() => expect(container.textContent).toContain("Loading messages"));
    expect(container.textContent).not.toMatch(/inbox zero/i);

    await act(async () => {
      answer([{
        id: "chat-user-2", companyId: "company-1", userId: "user-2", lastMessageAt: "2026-12-03T10:00:00.000Z", lastMessage: null,
        unreadCount: 1, unreadText: { count: 1, latestBody: "Lunch at noon?", latestAt: "2026-12-03T10:00:00.000Z" },
      }]);
    });
    await vi.waitFor(() => expect(container.querySelector('[data-direct-chat-row="user-2"]')).not.toBeNull());
  });

  it("shows loaded tasks at once while conversations are still loading", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    api.directChats.mockImplementation(() => new Promise(() => {}));
    await renderInbox();
    expect(api.directChats).toHaveBeenCalled();
    expect(container.querySelectorAll("[data-task]")).toHaveLength(1);
    expect(container.textContent).not.toContain("Loading messages");
  });

  it("keeps the work for a full list of unread conversations linear", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    const count = 200;
    api.directory.mockResolvedValue({
      users: Array.from({ length: count }, (_unused, index) => ({
        principalId: `person-${index}`, status: "active",
        user: { id: `person-${index}`, name: `Person ${index}`, email: null, image: null },
      })),
    });
    api.directChats.mockResolvedValue(Array.from({ length: count }, (_unused, index) => ({
      id: `chat-${index}`, companyId: "company-1", userId: `person-${index}`,
      lastMessageAt: new Date(1_800_000_000_000 - index * 60_000).toISOString(), lastMessage: null, unreadCount: 1,
      unreadText: { count: 1, latestBody: `Message ${index}`, latestAt: new Date(1_800_000_000_000 - index * 60_000).toISOString() },
    })));
    // Every row asks for its key a fixed number of times. The counter throws
    // if that grows with the square of the list, or on re-renders that change no data.
    const WORK_LIMIT = count * WORK_PER_ROW;
    let keyLookups = 0;
    const realKey = inboxLib.getInboxWorkItemKey;
    const keySpy = vi.spyOn(inboxLib, "getInboxWorkItemKey").mockImplementation((item) => {
      if (++keyLookups > WORK_LIMIT) throw new Error(`Exceeded linear work limit (${WORK_LIMIT})`);
      return realKey(item);
    });
    try {
      await renderInbox();
      await vi.waitFor(() => expect(container.querySelectorAll("[data-direct-chat-row]")).toHaveLength(count));
      expect(container.querySelector('[data-direct-chat-row="person-0"]')?.textContent).toContain("Person 0 sent a message");
      expect(keyLookups).toBeGreaterThan(0);
    } finally {
      keySpy.mockRestore();
    }
  });

  it("requests and shows nothing while Chat sharing is off", async () => {
    api.experimentalSettings.mockResolvedValue({});
    await renderInbox();
    // Give a wrongly enabled query the chance to fire before asserting it did not.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(api.experimentalSettings).toHaveBeenCalled();
    expect(api.receivedShares).not.toHaveBeenCalled();
    expect(api.directChats).not.toHaveBeenCalled();
    expect(container.querySelector("[data-chat-share-row]")).toBeNull();
  });
});

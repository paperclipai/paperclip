// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RequestConfirmationInteraction,
  ToolActionRequestListItem,
  ToolActionRequestsResponse,
} from "@paperclipai/shared";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { ReviewQueueCard } from "./ReviewQueueCard";
import { useReviewCount } from "./useReviewCount";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const api = vi.hoisted(() => ({
  listActionRequests: vi.fn(),
  approveActionRequest: vi.fn(),
  declineActionRequest: vi.fn(),
  listInteractions: vi.fn(),
  listAgents: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listActionRequests: api.listActionRequests,
    approveActionRequest: api.approveActionRequest,
    declineActionRequest: api.declineActionRequest,
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    listInteractions: api.listInteractions,
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: api.listAgents,
  },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
  }),
}));
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({
    pushToast: api.pushToast,
  }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [key: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
}));
vi.mock("./AppLogo", () => ({
  AppLogo: ({ name, brandKey }: { name: string; brandKey?: string }) => (
    <span data-app-logo data-app-logo-name={name} data-app-logo-brand-key={brandKey ?? ""} />
  ),
}));
vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

function makeInteraction(overrides?: Partial<RequestConfirmationInteraction["payload"]["toolAction"]>): RequestConfirmationInteraction {
  const now = new Date("2026-12-31T18:00:00.000Z");
  return {
    id: "interaction-1",
    companyId: COMPANY_ID,
    issueId: "issue-1",
    kind: "request_confirmation",
    status: "pending",
    title: "Approve tool action",
    summary: "This action needs your approval before it runs.",
    prompt: "This action needs your approval before it runs.",
    createdByAgentId: "agent-1",
    createdByUserId: null,
    resolvedByAgentId: null,
    resolvedByUserId: null,
    resolvedAt: null,
    dismissedAt: null,
    continuationPolicy: "none",
    requestedResolverPolicy: "human_only",
    effectiveResolverPolicy: "human_only",
    resolverPolicyProvenance: "explicit",
    effectiveResolverPolicySource: "requested",
    createdAt: now,
    updatedAt: now,
    payload: {
      version: 1,
      prompt: "This action needs your approval before it runs.",
      toolAction: {
        version: 1,
        actionRequestId: "req-1",
        invocationId: "inv-1",
        toolName: "github:start_pr_assessment",
        toolDisplayName: "Start a pull request assessment",
        appDisplayName: "GitHub bot",
        connectionId: "conn-1",
        risk: "write",
        previewMarkdown: "Run an automated assessment on PR #412.",
        argumentsSummaryJson: '{"pr":412,"repo":"paperclipai/paperclip"}',
        argumentsHash: "abc123",
        expiresAt: null,
        ...overrides,
      },
    },
    result: null,
  } as unknown as RequestConfirmationInteraction;
}

function makeItem(overrides?: Partial<ToolActionRequestListItem>): ToolActionRequestListItem {
  const now = new Date("2026-12-31T18:05:00.000Z");
  return {
    request: {
      id: "req-1",
      companyId: COMPANY_ID,
      invocationId: "inv-1",
      issueId: "issue-1",
      interactionId: "interaction-1",
      approvalId: null,
      status: "pending",
      canonicalArgumentsHash: "abc123",
      canonicalArgumentsSummary: { summary: "{}", sha256: "abc123", sizeBytes: 2 },
      signedArguments: "signed",
      previewMarkdown: "Run an automated assessment on PR #412.",
      requestedByAgentId: "agent-1",
      requestedByUserId: null,
      resolvedByAgentId: null,
      resolvedByUserId: null,
      decidedByAgentId: null,
      decidedByUserId: null,
      decidedAt: null,
      expiresAt: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    },
    toolName: "github:start_pr_assessment",
    toolTitle: "Start a pull request assessment",
    connectionId: "conn-1",
    connectionName: "GitHub bot",
    applicationName: "GitHub",
    brandKey: "github",
    riskLevel: "write",
    requestedByAgentId: "agent-1",
    requestedByAgent: {
      id: "agent-1",
      name: "Mayer",
      urlKey: "mayer",
      status: "active",
      appearance: null,
      avatarUrl: "/api/assets/agent-mayer.png",
    },
    responsibleUser: {
      id: "user-1",
      name: "Alex Morgan",
      avatarUrl: "https://cdn.example.com/avatars/alex.png",
    },
    task: {
      id: "issue-1",
      identifier: "PAP-16328",
      title: "Show provenance on plugin review cards",
      status: "in_progress",
    },
    runId: "run-1",
    ...overrides,
  };
}

async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("ReviewQueueCard provenance and polish", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    api.listActionRequests.mockReset();
    api.approveActionRequest.mockReset();
    api.declineActionRequest.mockReset();
    api.listInteractions.mockReset();
    api.listAgents.mockReset();
    api.pushToast.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders simplified /apps/review card layout with heading + connection icon on the left, agent + user attribution on the right, and unwrapped action body", async () => {
    const item = makeItem();
    api.listActionRequests.mockResolvedValue({ actionRequests: [item] });
    api.listInteractions.mockResolvedValue([makeInteraction({ expiresAt: null })]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ReviewQueueCard layout="decisions" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('[data-review-originating-task="issue-1"]')).not.toBeNull();
    });

    // 1. "Plugin review" removed; "from <agent>" moved to right-side attribution next to "for <user>"
    expect(container.textContent).not.toContain("Plugin review");
    const rightContext = container.querySelector('[data-review-provenance] [data-attention-context]');
    expect(rightContext).not.toBeNull();
    const agentLink = rightContext?.querySelector<HTMLAnchorElement>('[data-review-requester-agent="agent-1"]');
    expect(agentLink).not.toBeNull();
    expect(agentLink?.getAttribute("href")).toBe("/agents/mayer");
    expect(agentLink?.textContent).toContain("Mayer");
    expect(agentLink?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();

    // Responsible user avatar + name in the same right-side attribution container
    const userBadge = rightContext?.querySelector('[data-review-responsible-user="user-1"]');
    expect(userBadge).not.toBeNull();
    expect(userBadge?.textContent).toContain("Alex Morgan");
    expect(userBadge?.querySelector('[data-slot="avatar"]')).not.toBeNull();

    // 2 & 3. Heading moved into top row as "Approve tool action from <connection name>" with connection icon to its right
    const article = container.querySelector("article");
    expect(article?.className).toContain(ANALYTICS_MASK_CLASS);
    const heading = container.querySelector('[data-review-provenance] h2');
    expect(heading).not.toBeNull();
    expect(heading?.textContent).toBe("Approve tool action from GitHub bot");
    expect(heading?.querySelector("span")?.className).toContain(ANALYTICS_MASK_CLASS);
    const logo = heading?.querySelector('[data-app-logo]');
    expect(logo).not.toBeNull();
    expect(logo?.getAttribute("data-app-logo-name")).toBe("GitHub bot");
    expect(logo?.getAttribute("data-app-logo-brand-key")).toBe("github");
    // No duplicate heading inside the interaction body
    expect(container.querySelectorAll('[data-decision-prompt]')).toHaveLength(1);

    // 4 & 5. Helper subtitle and "Runs once when you allow it" removed
    expect(container.textContent).not.toContain("This action needs your approval before it runs.");
    expect(container.textContent).not.toContain("Runs once when you allow it");

    // 6. Inner shaded panel container removed; action details and Arguments render unwrapped
    expect(container.querySelector('[data-needs-you-panel]')).toBeNull();
    const body = container.querySelector('[data-review-tool-action-body]');
    expect(body).not.toBeNull();
    expect(body?.textContent).toContain("Start a pull request assessment");
    const details = body?.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    await act(async () => {
      details?.querySelector("summary")?.click();
    });
    expect(details?.open).toBe(true);
    expect(details?.textContent).toContain("paperclipai/paperclip");

    // Originating task clickable link with identifier + title
    const taskLink = container.querySelector<HTMLAnchorElement>('[data-review-originating-task="issue-1"]');
    expect(taskLink).not.toBeNull();
    expect(taskLink?.getAttribute("href")).toBe("/issues/PAP-16328");
    expect(taskLink?.textContent).toContain("PAP-16328");
    expect(taskLink?.textContent).toContain("Show provenance on plugin review cards");

    // No extra agents.list fetch needed when requestedByAgent is already provided
    expect(api.listAgents).not.toHaveBeenCalled();
  });

  it("preserves destructive warning and expiry timestamp on /apps/review while omitting the generic Runs once hint", async () => {
    const item = makeItem({ riskLevel: "destructive" });
    api.listActionRequests.mockResolvedValue({ actionRequests: [item] });
    api.listInteractions.mockResolvedValue([
      makeInteraction({
        risk: "destructive",
        expiresAt: "2027-01-10T18:00:00.000Z",
      }),
    ]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ReviewQueueCard layout="decisions" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('[data-review-tool-action-body]')).not.toBeNull();
    });

    expect(container.textContent).toContain("Destructive action");
    expect(container.textContent).toContain("Expires");
    expect(container.textContent).not.toContain("Runs once when you allow it");
    expect(container.querySelector('[data-needs-you-panel]')).toBeNull();
  });

  it("renders fallback decision cards with full provenance and graceful fallbacks when optional fields are missing", async () => {
    const itemWithInitials = makeItem({
      request: {
        ...makeItem().request,
        id: "req-2",
        interactionId: null,
      },
      responsibleUser: {
        id: "user-2",
        name: "Sam Rivera",
        avatarUrl: null,
      },
    });
    const minimalItem = makeItem({
      request: {
        ...makeItem().request,
        id: "req-3",
        interactionId: null,
        issueId: null,
        requestedByAgentId: null,
      },
      requestedByAgentId: null,
      requestedByAgent: null,
      responsibleUser: null,
      connectionName: null,
      applicationName: null,
      brandKey: null,
      task: null,
    });

    api.listActionRequests.mockResolvedValue({ actionRequests: [itemWithInitials, minimalItem] });
    api.listInteractions.mockResolvedValue([]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ReviewQueueCard layout="decisions" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('[data-review-originating-task="issue-1"]')).not.toBeNull();
    });

    // Fallback decision card renders heading + icon, agent link, user initials fallback, task link, and no inner panel
    const articles = container.querySelectorAll("article");
    expect(articles.length).toBe(2);
    expect(articles[0]!.querySelector('[data-review-provenance] h2')?.textContent).toBe("Approve tool action from GitHub bot");
    expect(articles[0]!.querySelector('[data-review-provenance] [data-app-logo]')).not.toBeNull();
    expect(articles[0]!.querySelector('[data-needs-you-panel]')).toBeNull();
    expect(container.querySelector('[data-review-requester-agent="agent-1"]')?.getAttribute("href")).toBe("/agents/mayer");
    const userBadge = container.querySelector('[data-review-responsible-user="user-2"]');
    expect(userBadge?.textContent).toContain("Sam Rivera");
    expect(userBadge?.textContent).toContain("SR");
    expect(container.querySelector('[data-review-originating-task="issue-1"]')?.getAttribute("href")).toBe("/issues/PAP-16328");

    // Minimal item gracefully falls back to "Approve tool action" with no icon or orphan links
    expect(articles[1]!.querySelector('[data-review-provenance] h2')?.textContent).toBe("Approve tool action");
    expect(articles[1]!.querySelector('[data-review-provenance] [data-app-logo]')).toBeNull();
    expect(articles[1]!.querySelector("[data-review-requester-agent]")).toBeNull();
    expect(articles[1]!.querySelector("[data-review-responsible-user]")).toBeNull();
    expect(articles[1]!.querySelector("[data-review-originating-task]")).toBeNull();
  });

  it("falls back to fetching company agents when requestedByAgentId is present without requestedByAgent", async () => {
    const legacyItem = makeItem({
      request: {
        ...makeItem().request,
        id: "req-legacy",
        interactionId: null,
      },
      requestedByAgentId: "agent-fallback",
      requestedByAgent: null,
    });
    api.listActionRequests.mockResolvedValue({ actionRequests: [legacyItem] });
    api.listInteractions.mockResolvedValue([]);
    api.listAgents.mockResolvedValue([
      {
        id: "agent-fallback",
        name: "Fallback Bot",
        urlKey: "fallback-bot",
        status: "active",
        appearance: null,
      },
    ]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ReviewQueueCard layout="decisions" />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(api.listAgents).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-review-requester-agent="agent-fallback"]')).not.toBeNull();
    });

    const agentLink = container.querySelector<HTMLAnchorElement>('[data-review-requester-agent="agent-fallback"]');
    expect(agentLink?.getAttribute("href")).toBe("/agents/fallback-bot");
    expect(agentLink?.textContent).toContain("Fallback Bot");
  });
});

function ReviewPageHarness() {
  const count = useReviewCount();
  return (
    <div>
      <span data-testid="pending-count">{count}</span>
      <ReviewQueueCard layout="decisions" />
    </div>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function findButton(root: ParentNode, label: string): HTMLButtonElement {
  const match = Array.from(root.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === label,
  );
  if (!match) {
    throw new Error(`Button "${label}" not found. Found: ${Array.from(root.querySelectorAll("button")).map((b) => b.textContent?.trim()).join(", ")}`);
  }
  return match;
}

describe("ReviewQueueCard optimistic decisions and rollback", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    api.listActionRequests.mockReset();
    api.approveActionRequest.mockReset();
    api.declineActionRequest.mockReset();
    api.listInteractions.mockReset();
    api.listAgents.mockReset();
    api.pushToast.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("optimistically removes linked interaction card and decrements count on Allow once before roundtrip completes", async () => {
    const item1 = makeItem({
      request: { ...makeItem().request, id: "req-1", interactionId: "interaction-1", createdAt: new Date("2026-12-31T18:05:00.000Z") },
    });
    const item2 = makeItem({
      request: { ...makeItem().request, id: "req-2", interactionId: null, createdAt: new Date("2026-12-31T18:04:00.000Z") },
      toolTitle: "Second action",
    });
    const pendingApprove = deferred<unknown>();
    api.listActionRequests.mockResolvedValue({ actionRequests: [item1, item2] });
    api.listInteractions.mockResolvedValue([makeInteraction()]);
    api.approveActionRequest.mockReturnValue(pendingApprove.promise);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ReviewPageHarness />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("2");
      expect(container.querySelectorAll("article")).toHaveLength(2);
    });

    const firstArticle = container.querySelectorAll("article")[0]!;
    await act(async () => {
      findButton(firstArticle, "Allow once").click();
    });

    // Immediately removed from DOM and count decremented while approve request is still in-flight
    await vi.waitFor(() => {
      expect(container.querySelectorAll("article")).toHaveLength(1);
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
    });
    expect(api.approveActionRequest).toHaveBeenCalledWith(COMPANY_ID, "req-1", false, { deferExecution: true });
    // Should not trigger an immediate full-list refetch while in-flight
    expect(api.listActionRequests).toHaveBeenCalledTimes(1);

    api.listActionRequests.mockResolvedValue({ actionRequests: [item2] });
    await act(async () => {
      pendingApprove.resolve({ ...item1.request, status: "approved" });
    });
    await flush();

    expect(container.querySelectorAll("article")).toHaveLength(1);
    expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
  });

  it("restores card, restores count, and shows error toast when Allow once fails", async () => {
    const item = makeItem({
      request: { ...makeItem().request, id: "req-fail", interactionId: "interaction-1" },
    });
    const pendingApprove = deferred<unknown>();
    api.listActionRequests.mockResolvedValue({ actionRequests: [item] });
    api.listInteractions.mockResolvedValue([makeInteraction({ actionRequestId: "req-fail" })]);
    api.approveActionRequest.mockReturnValue(pendingApprove.promise);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ReviewPageHarness />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll("article")).toHaveLength(1);
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    });

    await act(async () => {
      findButton(container, "Allow once").click();
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll("article")).toHaveLength(0);
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("0");
    });

    await act(async () => {
      pendingApprove.reject(new Error("Upstream connection changed"));
    });
    await flush();

    await vi.waitFor(() => {
      expect(container.querySelectorAll("article")).toHaveLength(1);
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
    });
    expect(api.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn’t save that",
        tone: "error",
      }),
    );
  });

  it("supports rapid consecutive clicks without refetch storms, flicker, or cross-item rollback clobbering", async () => {
    const item1 = makeItem({
      request: { ...makeItem().request, id: "req-1", interactionId: null, createdAt: new Date("2026-12-31T18:05:00.000Z") },
      toolTitle: "First action",
    });
    const item2 = makeItem({
      request: { ...makeItem().request, id: "req-2", interactionId: null, createdAt: new Date("2026-12-31T18:04:00.000Z") },
      toolTitle: "Second action",
    });
    const item3 = makeItem({
      request: { ...makeItem().request, id: "req-3", interactionId: null, createdAt: new Date("2026-12-31T18:03:00.000Z") },
      toolTitle: "Third action",
    });
    const pending1 = deferred<unknown>();
    const pending2 = deferred<unknown>();
    api.listActionRequests.mockResolvedValue({ actionRequests: [item1, item2, item3] });
    api.listInteractions.mockResolvedValue([]);
    api.approveActionRequest.mockReturnValueOnce(pending1.promise);
    api.declineActionRequest.mockReturnValueOnce(pending2.promise);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ReviewPageHarness />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll("article")).toHaveLength(3);
    });

    // Rapid click 1: Allow once on item1
    await act(async () => {
      findButton(container.querySelectorAll("article")[0]!, "Allow once").click();
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll("article")).toHaveLength(2);
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("2");
    });

    // Rapid click 2: Decline on item2 while item1 is still in-flight
    await act(async () => {
      findButton(container.querySelectorAll("article")[0]!, "Decline").click();
    });
    await vi.waitFor(() => {
      expect(container.querySelectorAll("article")).toHaveLength(1);
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
    });
    expect(api.declineActionRequest).toHaveBeenCalledWith(COMPANY_ID, "req-2", undefined, { deferExecution: true });

    // Item1 succeeds while item2 is still in-flight: must NOT refetch full list yet
    await act(async () => {
      pending1.resolve({ ...item1.request, status: "approved" });
    });
    await flush();
    expect(api.listActionRequests).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll("article")).toHaveLength(1);

    // Item2 fails: ONLY item2 is restored, item1 stays dismissed
    api.listActionRequests.mockResolvedValue({ actionRequests: [item2, item3] });
    await act(async () => {
      pending2.reject(new Error("Decline failed"));
    });
    await flush();

    await vi.waitFor(() => {
      expect(container.querySelectorAll("article")).toHaveLength(2);
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("2");
    });
    expect(container.textContent).toContain("Second action");
    expect(container.textContent).toContain("Third action");
    expect(container.textContent).not.toContain("First action");
    expect(api.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn’t save that",
        tone: "error",
      }),
    );
  });

  it("optimistically cascades Always allow to matching cards for the same agent, connection, tool, and project without removing unrelated cards", async () => {
    const base = makeItem();
    const primary = makeItem({
      request: { ...base.request, id: "req-1", issueId: "issue-1", interactionId: null, createdAt: new Date("2026-12-31T18:05:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      task: { id: "issue-1", identifier: "PAP-101", title: "Task 1", status: "in_progress", projectId: "proj-1" },
    });
    const matchingSibling = makeItem({
      request: { ...base.request, id: "req-2", issueId: "issue-2", interactionId: null, createdAt: new Date("2026-12-31T18:04:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      task: { id: "issue-2", identifier: "PAP-102", title: "Task 2", status: "in_progress", projectId: "proj-1" },
    });
    const otherAgent = makeItem({
      request: { ...base.request, id: "req-3", issueId: "issue-3", interactionId: null, createdAt: new Date("2026-12-31T18:03:00.000Z") },
      requestedByAgentId: "agent-gauss",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-gauss", name: "Gauss", urlKey: "gauss" },
      task: { id: "issue-3", identifier: "PAP-103", title: "Other agent task", status: "in_progress", projectId: "proj-1" },
    });
    const otherTool = makeItem({
      request: { ...base.request, id: "req-4", issueId: "issue-4", interactionId: null, createdAt: new Date("2026-12-31T18:02:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      toolName: "github:merge_pull_request",
      toolTitle: "Merge pull request",
      task: { id: "issue-4", identifier: "PAP-104", title: "Other tool task", status: "in_progress", projectId: "proj-1" },
    });
    const otherProject = makeItem({
      request: { ...base.request, id: "req-5", issueId: "issue-5", interactionId: null, createdAt: new Date("2026-12-31T18:01:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      task: { id: "issue-5", identifier: "PAP-105", title: "Other project task", status: "in_progress", projectId: "proj-2" },
    });

    const pendingAlways = deferred<unknown>();
    api.listActionRequests.mockResolvedValue({
      actionRequests: [primary, matchingSibling, otherAgent, otherTool, otherProject],
    });
    api.listInteractions.mockResolvedValue([]);
    api.approveActionRequest.mockReturnValue(pendingAlways.promise);

    function QueueHarness() {
      const count = useReviewCount();
      return (
        <div>
          <span data-testid="pending-count">{count}</span>
          <ReviewQueueCard layout="queue" />
        </div>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QueueHarness />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("5");
    });

    // Click "Always allow" on primary (first card)
    const alwaysButtons = Array.from(container.querySelectorAll("button")).filter(
      (btn) => btn.textContent?.trim() === "Always allow",
    );
    expect(alwaysButtons.length).toBe(5);
    await act(async () => {
      alwaysButtons[0]!.click();
    });

    // Primary AND matchingSibling are immediately removed; otherAgent, otherTool, otherProject remain
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("3");
    });
    expect(container.querySelector('[data-review-originating-task="issue-1"]')).toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-2"]')).toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-3"]')).not.toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-4"]')).not.toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-5"]')).not.toBeNull();
    expect(api.approveActionRequest).toHaveBeenCalledWith(COMPANY_ID, "req-1", true, { deferExecution: true });

    api.listActionRequests.mockResolvedValue({
      actionRequests: [otherAgent, otherTool, otherProject],
    });
    await act(async () => {
      pendingAlways.resolve({
        ...primary.request,
        status: "approved",
        autoApprovedActionRequestIds: ["req-2"],
      });
    });
    await flush();

    expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("3");
    expect(api.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Always allowed",
        body: expect.stringContaining("Auto-approved 1 other matching request."),
        tone: "success",
      }),
    );
  });

  it("restores all optimistically cascade-removed cards and pending count when Always allow fails", async () => {
    const base = makeItem();
    const primary = makeItem({
      request: { ...base.request, id: "req-1", issueId: "issue-1", interactionId: null, createdAt: new Date("2026-12-31T18:05:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      task: { id: "issue-1", identifier: "PAP-101", title: "Task 1", status: "in_progress", projectId: "proj-1" },
    });
    const matchingSibling = makeItem({
      request: { ...base.request, id: "req-2", issueId: "issue-2", interactionId: null, createdAt: new Date("2026-12-31T18:04:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      task: { id: "issue-2", identifier: "PAP-102", title: "Task 2", status: "in_progress", projectId: "proj-1" },
    });
    const otherAgent = makeItem({
      request: { ...base.request, id: "req-3", issueId: "issue-3", interactionId: null, createdAt: new Date("2026-12-31T18:03:00.000Z") },
      requestedByAgentId: "agent-gauss",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-gauss", name: "Gauss", urlKey: "gauss" },
      task: { id: "issue-3", identifier: "PAP-103", title: "Other agent task", status: "in_progress", projectId: "proj-1" },
    });

    const pendingAlways = deferred<unknown>();
    api.listActionRequests.mockResolvedValue({
      actionRequests: [primary, matchingSibling, otherAgent],
    });
    api.listInteractions.mockResolvedValue([]);
    api.approveActionRequest.mockReturnValue(pendingAlways.promise);

    function QueueHarness() {
      const count = useReviewCount();
      return (
        <div>
          <span data-testid="pending-count">{count}</span>
          <ReviewQueueCard layout="queue" />
        </div>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QueueHarness />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("3");
    });

    const alwaysButtons = Array.from(container.querySelectorAll("button")).filter(
      (btn) => btn.textContent?.trim() === "Always allow",
    );
    await act(async () => {
      alwaysButtons[0]!.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
    });

    await act(async () => {
      pendingAlways.reject(new Error("Trust rule creation failed"));
    });
    await flush();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("3");
    });
    expect(container.querySelector('[data-review-originating-task="issue-1"]')).not.toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-2"]')).not.toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-3"]')).not.toBeNull();
    expect(api.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn’t save that",
        tone: "error",
      }),
    );
  });

  it("keeps a settled card hidden when a concurrent pending refetch returns it while another decision is still in flight", async () => {
    const item1 = makeItem({
      request: { ...makeItem().request, id: "req-1", issueId: "issue-1", interactionId: null, createdAt: new Date("2026-12-31T18:05:00.000Z") },
      toolTitle: "First action",
      task: { id: "issue-1", identifier: "PAP-101", title: "Task 1", status: "in_progress", projectId: "proj-1" },
    });
    const item2 = makeItem({
      request: { ...makeItem().request, id: "req-2", issueId: "issue-2", interactionId: null, createdAt: new Date("2026-12-31T18:04:00.000Z") },
      toolTitle: "Second action",
      task: { id: "issue-2", identifier: "PAP-102", title: "Task 2", status: "in_progress", projectId: "proj-1" },
    });
    const item3 = makeItem({
      request: { ...makeItem().request, id: "req-3", issueId: "issue-3", interactionId: null, createdAt: new Date("2026-12-31T18:03:00.000Z") },
      toolTitle: "Third action",
      task: { id: "issue-3", identifier: "PAP-103", title: "Task 3", status: "in_progress", projectId: "proj-1" },
    });

    const d1 = deferred<unknown>();
    const d2 = deferred<unknown>();
    api.listActionRequests.mockResolvedValue({ actionRequests: [item1, item2, item3] });
    api.listInteractions.mockResolvedValue([]);
    api.approveActionRequest.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ReviewPageHarness />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("3");
    });

    // Click Allow once on item1 and item2 rapidly
    await act(async () => {
      findButton(container.querySelectorAll("article")[0]!, "Allow once").click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("2");
    });
    await act(async () => {
      findButton(container.querySelectorAll("article")[0]!, "Allow once").click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
    });

    // Simulate a LiveUpdatesProvider invalidation refetch returning stale data
    // (still containing item1 & item2) while both decisions are in flight.
    api.listActionRequests.mockResolvedValueOnce({ actionRequests: [item1, item2, item3] });
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: queryKeys.tools.actionRequests(COMPANY_ID, "pending"),
      });
    });
    await flush();
    expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");

    // Now item1 succeeds while item2 is still in flight — item1 must NOT reappear!
    await act(async () => {
      d1.resolve({ ...item1.request, status: "approved" });
    });
    await flush();
    expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
    expect(container.querySelector('[data-review-originating-task="issue-1"]')).toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-2"]')).toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-3"]')).not.toBeNull();

    // Settle item2 with fresh server list
    api.listActionRequests.mockResolvedValue({ actionRequests: [item3] });
    await act(async () => {
      d2.resolve({ ...item2.request, status: "approved" });
    });
    await flush();
    expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
  });

  it("immediately restores cascade siblings that the server skipped on Always allow", async () => {
    const base = makeItem();
    const primary = makeItem({
      request: { ...base.request, id: "req-1", issueId: "issue-1", interactionId: null, createdAt: new Date("2026-12-31T18:05:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      task: { id: "issue-1", identifier: "PAP-101", title: "Task 1", status: "in_progress", projectId: "proj-1" },
    });
    const approvedSibling = makeItem({
      request: { ...base.request, id: "req-2", issueId: "issue-2", interactionId: null, createdAt: new Date("2026-12-31T18:04:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      task: { id: "issue-2", identifier: "PAP-102", title: "Approved sibling", status: "in_progress", projectId: "proj-1" },
    });
    const skippedSibling = makeItem({
      request: { ...base.request, id: "req-3", issueId: "issue-3", interactionId: null, createdAt: new Date("2026-12-31T18:03:00.000Z") },
      requestedByAgentId: "agent-feynman",
      requestedByAgent: { ...base.requestedByAgent!, id: "agent-feynman", name: "Feynman", urlKey: "feynman" },
      task: { id: "issue-3", identifier: "PAP-103", title: "Skipped sibling", status: "in_progress", projectId: "proj-1" },
    });

    const pendingAlways = deferred<unknown>();
    const pendingRefetch = deferred<ToolActionRequestsResponse>();
    api.listActionRequests
      .mockResolvedValueOnce({ actionRequests: [primary, approvedSibling, skippedSibling] })
      .mockReturnValue(pendingRefetch.promise);
    api.listInteractions.mockResolvedValue([]);
    api.approveActionRequest.mockReturnValue(pendingAlways.promise);

    function QueueHarness() {
      const count = useReviewCount();
      return (
        <div>
          <span data-testid="pending-count">{count}</span>
          <ReviewQueueCard layout="queue" />
        </div>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QueueHarness />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("3");
    });

    // Click Always allow on primary — optimistically hides all 3
    const alwaysButtons = Array.from(container.querySelectorAll("button")).filter(
      (btn) => btn.textContent?.trim() === "Always allow",
    );
    await act(async () => {
      alwaysButtons[0]!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("0");
    });

    // Server only auto-approved req-2 (skipped req-3 due to policy/schema/expiry).
    // Even before the follow-up refetch resolves, req-3 must be restored immediately!
    await act(async () => {
      pendingAlways.resolve({
        ...primary.request,
        status: "approved",
        autoApprovedActionRequestIds: ["req-2"],
      });
    });
    await flush();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-count"]')?.textContent).toBe("1");
    });
    expect(container.querySelector('[data-review-originating-task="issue-1"]')).toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-2"]')).toBeNull();
    expect(container.querySelector('[data-review-originating-task="issue-3"]')).not.toBeNull();
    expect(api.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Always allowed",
        body: expect.stringContaining("Auto-approved 1 other matching request."),
        tone: "success",
      }),
    );

    pendingRefetch.resolve({ actionRequests: [skippedSibling] });
    await flush();
  });
});

// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestConfirmationInteraction, ToolActionRequestListItem } from "@paperclipai/shared";
import { ReviewQueueCard } from "./ReviewQueueCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const api = vi.hoisted(() => ({
  listActionRequests: vi.fn(),
  approveActionRequest: vi.fn(),
  declineActionRequest: vi.fn(),
  listInteractions: vi.fn(),
  listAgents: vi.fn(),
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
    pushToast: vi.fn(),
  }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [key: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
}));
vi.mock("./AppLogo", () => ({
  AppLogo: () => <span data-app-logo />,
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
    applicationName: "GitHub bot",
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
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("shows requesting agent link, responsible user, originating task link, and no trailing separator on linked interaction cards", async () => {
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

    // Requesting agent avatar + profile link
    const agentLink = container.querySelector<HTMLAnchorElement>('[data-review-requester-agent="agent-1"]');
    expect(agentLink).not.toBeNull();
    expect(agentLink?.getAttribute("href")).toBe("/agents/mayer");
    expect(agentLink?.textContent).toContain("Mayer");
    expect(agentLink?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();

    // Responsible user avatar + name
    const userBadge = container.querySelector('[data-review-responsible-user="user-1"]');
    expect(userBadge).not.toBeNull();
    expect(userBadge?.textContent).toContain("Alex Morgan");
    expect(userBadge?.querySelector('[data-slot="avatar"]')).not.toBeNull();

    // Originating task clickable link with identifier + title
    const taskLink = container.querySelector<HTMLAnchorElement>('[data-review-originating-task="issue-1"]');
    expect(taskLink).not.toBeNull();
    expect(taskLink?.getAttribute("href")).toBe("/issues/PAP-16328");
    expect(taskLink?.textContent).toContain("PAP-16328");
    expect(taskLink?.textContent).toContain("Show provenance on plugin review cards");

    // No extra agents.list fetch needed when requestedByAgent is already provided
    expect(api.listAgents).not.toHaveBeenCalled();

    // No trailing separator artifact when expiresAt is absent
    expect(container.textContent).toContain("Runs once when you allow it");
    expect(container.textContent).not.toContain("Runs once when you allow it ·");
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

    // Fallback decision card renders agent link, user initials fallback, and task link
    expect(container.querySelector('[data-review-requester-agent="agent-1"]')?.getAttribute("href")).toBe("/agents/mayer");
    const userBadge = container.querySelector('[data-review-responsible-user="user-2"]');
    expect(userBadge?.textContent).toContain("Sam Rivera");
    expect(userBadge?.textContent).toContain("SR");
    expect(container.querySelector('[data-review-originating-task="issue-1"]')?.getAttribute("href")).toBe("/issues/PAP-16328");

    // Minimal item renders cleanly without crashing or showing orphan links
    const articles = container.querySelectorAll("article");
    expect(articles.length).toBe(2);
    expect(articles[1].querySelector("[data-review-requester-agent]")).toBeNull();
    expect(articles[1].querySelector("[data-review-responsible-user]")).toBeNull();
    expect(articles[1].querySelector("[data-review-originating-task]")).toBeNull();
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

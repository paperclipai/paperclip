// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReceivedChatShare } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";
import { chatShareSourceTaskPath } from "@/components/chat-sharing/ChatShareItems";
import { ChatShareDetail } from "./ChatShareDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  getShare: vi.fn(),
  markRead: vi.fn(),
  experimentalSettings: vi.fn(),
  directory: vi.fn(),
  agents: vi.fn(),
  session: vi.fn(),
}));

vi.mock("@/api/chatShares", () => ({ chatSharesApi: { get: api.getShare, markRead: api.markRead } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: api.experimentalSettings } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: api.directory } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: api.agents } }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: (...args: unknown[]) => api.session(...args) } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("@/lib/router", () => ({
  useParams: () => ({ shareId: "share-1" }),
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children, resolveImageSrc }: { children: string; resolveImageSrc?: (src: string) => string | null }) => (
    <div data-markdown data-image-src={resolveImageSrc?.("/api/attachments/a1/content") ?? "unsized"}>{children}</div>
  ),
}));
vi.mock("@/components/AgentIdentity", () => ({
  AgentIdentity: ({ agent }: { agent: { name: string } }) => <span data-agent>{agent.name}</span>,
}));

function share(overrides: Partial<ReceivedChatShare> = {}): ReceivedChatShare {
  const snapshot = {
    authorType: "user" as const, authorUserId: "user-2", authorAgentId: null, body: "Approved up to **$2,000**.",
    title: null, detail: null, createdAt: "2026-12-01T10:00:00.000Z", attachments: [{ name: "budget.csv", contentType: "text/csv" }],
  };
  return {
    id: "share-1",
    companyId: "company-1",
    issueId: "issue-9",
    issueIdentifier: "PAP-42",
    issueTitle: "Quarterly budget",
    note: "Worth a look before Friday",
    createdByUserId: "user-2",
    createdAt: "2026-12-01T12:00:00.000Z",
    items: [
      { id: "i1", type: "comment", sourceId: "comment-1", position: 0, snapshot },
      {
        id: "i2", type: "comment", sourceId: "comment-2", position: 1,
        snapshot: { ...snapshot, authorType: "agent", authorUserId: null, authorAgentId: "agent-1", body: "Filed the request.", attachments: [] },
      },
      {
        id: "i3", type: "document", sourceId: "doc-1", position: 2,
        snapshot: { ...snapshot, authorUserId: null, body: null, title: "Launch plan", detail: "Markdown", attachments: [] },
      },
    ],
    recipients: [{ type: "user", id: "user-1", readAt: null }],
    readAt: null,
    ...overrides,
  };
}

describe("ChatShareDetail", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    api.session.mockResolvedValue({ user: { id: "user-1" }, session: { userId: "user-1" } });
    api.directory.mockResolvedValue({
      users: [{ principalId: "user-2", status: "active", user: { id: "user-2", name: "Dana Sender", email: null, image: null } }],
    });
    api.agents.mockResolvedValue([{ id: "agent-1", name: "Coder" }]);
    api.getShare.mockResolvedValue(share());
    api.markRead.mockResolvedValue({ readAt: "2026-12-02T00:00:00.000Z" });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  async function render() {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><ChatShareDetail /></QueryClientProvider>);
    });
  }

  it("asks for the images in a shared message at the size of the page, not the full file", async () => {
    await render();
    await vi.waitFor(() => expect(container.querySelector("[data-markdown]")).not.toBeNull());

    const sources = [...container.querySelectorAll("[data-markdown]")].map((body) => body.getAttribute("data-image-src"));
    expect(sources).toEqual(["/api/attachments/a1/content?size=1024", "/api/attachments/a1/content?size=1024"]);
  });

  it("shows the share and marks it read once, refreshing the Inbox rows and the sidebar badge", async () => {
    client.setQueryData(queryKeys.chatShares.received("company-1"), [share()]);
    client.setQueryData(queryKeys.sidebarBadges("company-1"), { inbox: 1 });
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Quarterly budget"));

    // The query's signal goes with the request, so leaving the page cancels it.
    expect(api.getShare).toHaveBeenCalledWith("company-1", "share-1", { signal: expect.any(AbortSignal) });
    await vi.waitFor(() => expect(container.textContent).toContain("Dana Sender"));
    expect(container.textContent).toContain("Worth a look before Friday");
    expect(container.textContent).toContain("2 messages and 1 artifact");
    expect([...container.querySelectorAll("[data-markdown]")].map((node) => node.textContent))
      .toEqual(["Approved up to **$2,000**.", "Filed the request."]);
    expect(container.textContent).toContain("budget.csv");
    await vi.waitFor(() => expect(container.querySelector("[data-agent]")?.textContent).toBe("Coder"));
    const artifact = container.querySelector('[data-chat-share-item="document"]');
    expect(artifact?.textContent).toContain("Launch plan");
    expect(artifact?.textContent).toContain("Markdown");
    expect(container.querySelector('a[href="/issues/PAP-42#comment-comment-1"]')?.textContent).toContain("PAP-42");

    await vi.waitFor(() => expect(api.markRead).toHaveBeenCalledWith("company-1", "share-1"));
    await vi.waitFor(() => {
      expect(client.getQueryState(queryKeys.chatShares.received("company-1"))?.isInvalidated).toBe(true);
      expect(client.getQueryState(queryKeys.sidebarBadges("company-1"))?.isInvalidated).toBe(true);
    });
    expect(client.getQueryData<ReceivedChatShare>(queryKeys.chatShares.detail("company-1", "share-1"))?.readAt)
      .toBe("2026-12-02T00:00:00.000Z");
    expect(api.markRead).toHaveBeenCalledTimes(1);
  });

  it("shows the sender who has opened the share and marks nothing read for them", async () => {
    api.session.mockResolvedValue({ user: { id: "user-2" }, session: { userId: "user-2" } });
    api.getShare.mockResolvedValue(share({ recipients: [{ type: "user", id: "user-1", readAt: null }] }));
    await render();
    await vi.waitFor(() => expect(container.querySelector("[data-testid=chat-share-recipients]")).not.toBeNull());
    expect(container.querySelector("[data-testid=chat-share-recipients]")?.textContent).toContain("Not opened yet");
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it("does not mark an already read share", async () => {
    api.getShare.mockResolvedValue(share({ readAt: "2026-12-01T13:00:00.000Z" }));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Quarterly budget"));
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it("keeps a share unread when it is marked unread elsewhere while this page is open", async () => {
    api.getShare.mockResolvedValue(share({ readAt: "2026-12-01T13:00:00.000Z" }));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Quarterly budget"));

    api.getShare.mockResolvedValue(share({ readAt: null }));
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.chatShares.detail("company-1", "share-1") });
    });
    expect(api.getShare).toHaveBeenCalledTimes(2);
    expect(client.getQueryData<ReceivedChatShare>(queryKeys.chatShares.detail("company-1", "share-1"))?.readAt).toBeNull();
    // A mutation calls its function a tick after it starts.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it("marks a reopened share read when the saved copy still says read but the server says unread", async () => {
    const detailKey = queryKeys.chatShares.detail("company-1", "share-1");
    client.setQueryData(detailKey, share({ readAt: "2026-12-01T13:00:00.000Z" }));
    await client.invalidateQueries({ queryKey: detailKey });
    api.getShare.mockResolvedValue(share({ readAt: null }));

    await render();
    await vi.waitFor(() => expect(api.markRead).toHaveBeenCalledWith("company-1", "share-1"));
    expect(api.markRead).toHaveBeenCalledTimes(1);
  });

  it("waits for a refresh that succeeds before it takes the share as opened", async () => {
    const detailKey = queryKeys.chatShares.detail("company-1", "share-1");
    client.setQueryData(detailKey, share({ readAt: "2026-12-01T13:00:00.000Z" }));
    await client.invalidateQueries({ queryKey: detailKey });
    api.getShare.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(share({ readAt: null }));

    await render();
    await vi.waitFor(() => expect(api.getShare).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(api.markRead).not.toHaveBeenCalled();

    await act(async () => {
      await client.refetchQueries({ queryKey: detailKey });
    });
    await vi.waitFor(() => expect(api.markRead).toHaveBeenCalledTimes(1));
  });

  it("shows a failed read on the page with a retry", async () => {
    api.markRead.mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ readAt: "2026-12-02T00:00:00.000Z" });
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("boom"));
    const retry = [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!;
    await act(async () => retry.click());
    await vi.waitFor(() => expect(api.markRead).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(container.textContent).not.toContain("boom"));
  });

  it("keeps the messages and shows failed lookups of names with a retry", async () => {
    api.directory.mockRejectedValueOnce(new Error("people down"));
    api.agents.mockRejectedValueOnce(new Error("agents down"));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("people down"));
    await vi.waitFor(() => expect(container.textContent).toContain("agents down"));
    expect(container.querySelector("[data-chat-share-item]")).not.toBeNull();
    for (const button of [...container.querySelectorAll("button")].filter((entry) => /retry|try again/i.test(entry.textContent ?? ""))) {
      await act(async () => { button.click(); });
    }
    await vi.waitFor(() => expect(container.textContent).not.toContain("people down"));
    await vi.waitFor(() => expect(container.textContent).not.toContain("agents down"));
  });

  it("shows a failed read of who is signed in with a retry, and reads the share once it answers", async () => {
    api.session.mockReset();
    api.session.mockRejectedValueOnce(new Error("session down")).mockResolvedValue({ user: { id: "user-1" }, session: { userId: "user-1" } });
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("session down"));
    expect(container.querySelector("[data-chat-share-item]")).not.toBeNull();
    expect(api.markRead).not.toHaveBeenCalled();
    const retry = [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!;
    await act(async () => retry.click());
    await vi.waitFor(() => expect(container.textContent).not.toContain("session down"));
    await vi.waitFor(() => expect(api.markRead).toHaveBeenCalledTimes(1));
  });

  it("says not found when the server has no such share", async () => {
    api.getShare.mockRejectedValue(new ApiError("Not found", 404, { error: "Not found" }));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Shared messages not found."));
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it("shows a failed read of the settings with a retry, not as a missing share", async () => {
    api.experimentalSettings.mockRejectedValueOnce(new Error("settings down"));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("settings down"));
    expect(container.textContent).not.toContain("Shared messages not found.");
    expect(api.getShare).not.toHaveBeenCalled();
    await act(async () => {
      [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!.click();
    });
    await vi.waitFor(() => expect(api.getShare).toHaveBeenCalled());
  });

  it("requests nothing about the share while Chat sharing is off", async () => {
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: false });
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Shared messages not found."));
    expect(api.getShare).not.toHaveBeenCalled();
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it("links the task without an anchor when the first shared item is not a message", () => {
    expect(chatShareSourceTaskPath({ issueId: "issue-9", issueIdentifier: null, items: [share().items[2]!] })).toBe("/issues/issue-9");
  });
});

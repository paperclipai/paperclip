// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SentChatShareSummary } from "@paperclipai/shared";
import { ChatSharesSent, describeSentReadState } from "./ChatSharesSent";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ sent: vi.fn(), experimentalSettings: vi.fn(), directory: vi.fn(), agents: vi.fn() }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: api.agents } }));
vi.mock("@/api/chatShares", () => ({ chatSharesApi: { listSentPage: api.sent } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: api.experimentalSettings } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: api.directory } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => <a href={to} {...rest}>{children}</a>,
}));

function sent(overrides: Partial<SentChatShareSummary> = {}): SentChatShareSummary {
  return {
    id: "share-1",
    companyId: "company-1",
    issueId: "issue-9",
    issueIdentifier: "PAP-42",
    issueTitle: "Quarterly budget",
    note: "Worth a look before Friday",
    createdAt: new Date().toISOString(),
    messageCount: 2,
    artifactCount: 1,
    recipients: [
      { type: "user", id: "maya", readAt: "2026-12-02T00:00:00.000Z" },
      { type: "user", id: "dan", readAt: null },
    ],
    ...overrides,
  };
}

describe("ChatSharesSent", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const render = async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={client}><ChatSharesSent /></QueryClientProvider>);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    api.experimentalSettings.mockResolvedValue({ enableChatSharing: true });
    api.directory.mockResolvedValue({
      users: [
        { principalId: "maya", status: "active", membershipRole: "operator", user: { id: "maya", name: "Maya Okafor", email: null, image: null } },
        { principalId: "dan", status: "active", membershipRole: "operator", user: { id: "dan", name: "Daniel Reyes", email: null, image: null } },
      ],
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("describes how far a share has been read", () => {
    expect(describeSentReadState([{ readAt: null }])).toEqual({ label: "Not opened yet", allRead: false });
    expect(describeSentReadState([{ readAt: "x" }])).toEqual({ label: "Read", allRead: true });
    expect(describeSentReadState([{ readAt: "x" }, { readAt: null }, { readAt: null }])).toEqual({ label: "Read by 1 of 3", allRead: false });
    expect(describeSentReadState([{ readAt: "x" }, { readAt: "y" }])).toEqual({ label: "Read by everyone", allRead: true });
    // An agent has no read state: it is left out of the count, and a share to agents only says where it went.
    expect(describeSentReadState([{ type: "user", readAt: "x" }, { type: "agent", readAt: null }])).toEqual({ label: "Read", allRead: true });
    expect(describeSentReadState([{ type: "agent", readAt: null }])).toEqual({ label: "Sent to its chat", allRead: false });
    expect(describeSentReadState([{ type: "agent", readAt: null }, { type: "agent", readAt: null }])).toEqual({ label: "Sent to their chats", allRead: false });
  });

  it("names agent recipients, and shows a failed agent lookup with a retry", async () => {
    const toAgent = sent({ recipients: [{ type: "agent", id: "buyer", readAt: null }] });
    api.sent.mockResolvedValue({ shares: [toAgent], nextBefore: null });
    api.agents.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([{ id: "other", name: "Other" }]);
    await render();
    await vi.waitFor(() => expect(container.querySelector('[data-testid="sent-shares-agents-error"]')).not.toBeNull());
    const row = () => container.querySelector('[data-sent-share-row="share-1"]')!.textContent;
    expect(row()).toContain("To An agent");
    expect(row()).toContain("Sent to its chat");

    // Loaded without this agent: it was removed, which is not the same as unknown.
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="sent-shares-agents-error"] button')!.click());
    await vi.waitFor(() => expect(container.querySelector('[data-testid="sent-shares-agents-error"]')).toBeNull());
    expect(row()).toContain("To A removed agent");
  });

  it("shows a failed lookup of people's names with a retry", async () => {
    api.sent.mockResolvedValue({ shares: [sent()], nextBefore: null });
    const loaded = await api.directory();
    api.directory.mockReset();
    api.directory.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(loaded);
    await render();
    await vi.waitFor(() => expect(container.querySelector('[data-testid="sent-shares-people-error"]')).not.toBeNull());
    expect(container.querySelector('[data-sent-share-row="share-1"]')!.textContent).toContain("Someone");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="sent-shares-people-error"] button')!.click());
    await vi.waitFor(() => expect(container.querySelector('[data-testid="sent-shares-people-error"]')).toBeNull());
    expect(container.querySelector('[data-sent-share-row="share-1"]')!.textContent).not.toContain("Someone");
  });

  it("lists sent shares with their recipients and read state, and loads older ones on demand", async () => {
    api.sent.mockImplementation(async (_companyId: string, before: string | null) =>
      before ? { shares: [sent({ id: "share-old", recipients: [{ type: "user", id: "maya", readAt: null }] })], nextBefore: null }
        : { shares: [sent()], nextBefore: "2026-11-01T00:00:00.000Z" });
    await render();
    await vi.waitFor(() => expect(container.querySelector('[data-sent-share-row="share-1"]')).not.toBeNull());
    const row = container.querySelector('[data-sent-share-row="share-1"]')!;
    await vi.waitFor(() => expect(row.textContent).toContain("To Maya Okafor and Daniel Reyes"));
    expect(row.textContent).toContain("2 messages and 1 artifact");
    expect(row.textContent).toContain("Read by 1 of 2");
    expect(row.getAttribute("href")).toBe("/shares/share-1");

    const more = [...container.querySelectorAll("button")].find((button) => button.textContent === "Show more");
    await act(async () => { more!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await vi.waitFor(() => expect(container.querySelector('[data-sent-share-row="share-old"]')).not.toBeNull());
    expect(api.sent).toHaveBeenLastCalledWith("company-1", "2026-11-01T00:00:00.000Z");
  });

  it("explains an empty list and requests nothing while Chat sharing is off", async () => {
    api.sent.mockResolvedValue({ shares: [], nextBefore: null });
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Nothing shared yet"));

    act(() => root.unmount());
    root = createRoot(container);
    vi.clearAllMocks();
    api.experimentalSettings.mockResolvedValue({});
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Chat sharing is not turned on"));
    expect(api.sent).not.toHaveBeenCalled();
  });
});

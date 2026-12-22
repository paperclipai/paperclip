// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeartbeatRun } from "@paperclipai/shared";
import { evaluateBoardAccessPermission } from "@/api/access";
import { ApiError } from "@/api/client";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { LogViewer } from "@/components/run-log/LogViewer";
import { AuditFeed } from "./AuditFeed";
import { AuditFeed as ProductionAuditFeed } from "./AuditFeed.production";

const getCurrentBoardAccessMock = vi.hoisted(() => vi.fn());
const listUserDirectoryMock = vi.hoisted(() => vi.fn());
const listAgentsMock = vi.hoisted(() => vi.fn());
const listAgentActionsMock = vi.hoisted(() => vi.fn());
const getRunDecisionLookupMock = vi.hoisted(() => vi.fn());
const getExperimentalSettingsMock = vi.hoisted(() => vi.fn());
const listEventsMock = vi.hoisted(() => vi.fn());
const readLogMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/access")>();
  return {
    ...actual,
    accessApi: {
      getCurrentBoardAccess: () => getCurrentBoardAccessMock(),
      listUserDirectory: (...args: unknown[]) => listUserDirectoryMock(...args),
    },
  };
});

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => listAgentsMock(...args),
  },
}));

vi.mock("@/api/audit", () => ({
  auditApi: {
    listAgentActions: (...args: unknown[]) => listAgentActionsMock(...args),
    exportAgentActionsCsv: vi.fn(),
  },
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    getRunDecisionLookup: (...args: unknown[]) => getRunDecisionLookupMock(...args),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: () => getExperimentalSettingsMock(),
  },
}));

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: {
    events: (...args: unknown[]) => listEventsMock(...args),
    log: (...args: unknown[]) => readLogMock(...args),
  },
}));

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useTranscriptLiveStream: () => ({ healthy: true, epoch: 0 }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

async function flushReact() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
}

function makeRun(status: HeartbeatRun["status"] = "succeeded"): HeartbeatRun {
  const now = new Date().toISOString();
  return {
    id: "run-1",
    companyId: "company-1",
    agentId: "agent-1",
    invocationSource: "on_demand",
    triggerDetail: null,
    status,
    startedAt: now,
    finishedAt: status === "running" ? null : now,
    error: null,
    wakeupRequestId: null,
    exitCode: status === "running" ? null : 0,
    signal: null,
    usageJson: null,
    resultJson: null,
    sessionIdBefore: null,
    sessionIdAfter: null,
    logStore: null,
    logRef: null,
    logBytes: 0,
    logSha256: null,
    logCompressed: false,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    errorCode: null,
    externalRunId: null,
    contextSnapshot: null,
    createdAt: now,
    updatedAt: now,
  } as unknown as HeartbeatRun;
}

describe("permission-gated AuditFeed and LogViewer", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ConnectivityStore;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    listAgentsMock.mockResolvedValue([]);
    listUserDirectoryMock.mockResolvedValue({ users: [] });
    listAgentActionsMock.mockResolvedValue({ items: [], nextCursor: null, accessTier: "full" });
    getRunDecisionLookupMock.mockResolvedValue({ decisions: [] });
    getExperimentalSettingsMock.mockResolvedValue({ censorUsernameInLogs: false });
    listEventsMock.mockResolvedValue([]);
    readLogMock.mockResolvedValue({ content: "", nextOffset: undefined });
  });

  afterEach(() => {
    vi.useRealTimers();
    flushSync(() => root?.unmount());
    container.remove();
    store?.dispose();
    vi.clearAllMocks();
  });

  async function renderWithProviders(node: ReactNode) {
    store = createConnectivityStore({
      probe: async () => ({ reachable: true, retryAfterMs: null }),
      browserOnline: true,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <ConnectivityProvider store={store}>
          <QueryClientProvider client={client}>{node}</QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
    await flushReact();
    return client;
  }

  it("evaluates board access permissions across explicit grants, missing memberships, and legacy mocks", () => {
    expect(evaluateBoardAccessPermission(undefined, "company-1", "tools:view_audit")).toBe("unknown");
    expect(
      evaluateBoardAccessPermission(
        { user: null, userId: "u1", isInstanceAdmin: false, companyIds: [], source: "local_implicit", keyId: null },
        "company-1",
        "tools:view_audit",
      ),
    ).toBe("granted");
    expect(
      evaluateBoardAccessPermission(
        {
          user: null,
          userId: "u1",
          isInstanceAdmin: false,
          companyIds: ["company-1"],
          memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
          source: "session",
          keyId: null,
        },
        "company-1",
        "tools:view_audit",
      ),
    ).toBe("unknown");
  });

  it.each([
    ["AuditFeed", AuditFeed],
    ["AuditFeed.production", ProductionAuditFeed],
  ] as const)("renders AuditUpsell on Agent Activity (%s) with zero 403 requests when audit:view_agent_actions is absent", async (_label, Component) => {
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "owner",
          status: "active",
          permissionKeys: ["agents:configure", "tools:admin", "commentary:view"],
        },
      ],
    });

    await renderWithProviders(<Component companyId="company-1" lockedAgentId="agent-1" hideHeader />);

    expect(container.textContent).toContain("Agent audit is a Paperclip Enterprise view");
    expect(listAgentActionsMock).not.toHaveBeenCalled();
    expect(listAgentsMock).not.toHaveBeenCalled();
    expect(listUserDirectoryMock).not.toHaveBeenCalled();
  });

  it("gates lockedEntity and clears controlled URL filters without sending 403 requests when audit:view_agent_actions is absent", async () => {
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "viewer",
          status: "active",
          permissionKeys: ["commentary:view"],
        },
      ],
    });

    await renderWithProviders(
      <AuditFeed
        companyId="company-1"
        lockedEntity={{ type: "issue", id: "issue-1", label: "task" }}
        hideHeader
      />,
    );
    expect(container.textContent).toContain("Agent audit is a Paperclip Enterprise view");
    expect(listAgentActionsMock).not.toHaveBeenCalled();

    flushSync(() => root.unmount());
    vi.clearAllMocks();
    listAgentActionsMock.mockResolvedValue({ items: [], nextCursor: null, accessTier: "basic" });
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "viewer",
          status: "active",
          permissionKeys: ["commentary:view"],
        },
      ],
    });
    const onClearFilters = vi.fn();

    await renderWithProviders(
      <AuditFeed
        companyId="company-1"
        mode="all"
        actionDomain="issue."
        onClearFilters={onClearFilters}
      />,
    );
    expect(onClearFilters).toHaveBeenCalled();
    expect(listAgentActionsMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-canonical-toolbar="audit-activity"]')).toBeNull();
  });

  it("switches unlocked mode=agents to all without firing an actorScope=agents 403 request", async () => {
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "viewer",
          status: "active",
          permissionKeys: ["commentary:view"],
        },
      ],
    });
    const onModeChange = vi.fn();

    await renderWithProviders(
      <AuditFeed companyId="company-1" mode="agents" onModeChange={onModeChange} />,
    );

    expect(onModeChange).toHaveBeenCalledWith("all");
    expect(listAgentActionsMock).not.toHaveBeenCalled();
  });

  it("fetches agent audit actions when audit:view_agent_actions is present or in legacy mocks without permissionKeys", async () => {
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "operator",
          status: "active",
          permissionKeys: ["audit:view_agent_actions", "commentary:view"],
        },
      ],
    });

    await renderWithProviders(<AuditFeed companyId="company-1" lockedAgentId="agent-1" hideHeader />);
    expect(listAgentActionsMock).toHaveBeenCalledTimes(1);

    flushSync(() => root.unmount());
    vi.clearAllMocks();

    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
    });
    await renderWithProviders(<AuditFeed companyId="company-1" lockedAgentId="agent-1" hideHeader />);
    expect(listAgentActionsMock).toHaveBeenCalledTimes(1);
  });

  it("skips run tool-decision lookups and live polling when tools:view_audit is absent, and fetches when granted", async () => {
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "owner",
          status: "active",
          permissionKeys: ["tools:admin", "commentary:view"],
        },
      ],
    });

    await renderWithProviders(<LogViewer run={makeRun("running")} adapterType="process" />);
    expect(getRunDecisionLookupMock).not.toHaveBeenCalled();

    flushSync(() => root.unmount());
    vi.clearAllMocks();

    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "operator",
          status: "active",
          permissionKeys: ["tools:view_audit", "commentary:view"],
        },
      ],
    });

    await renderWithProviders(<LogViewer run={makeRun("succeeded")} adapterType="process" />);
    expect(getRunDecisionLookupMock).toHaveBeenCalledTimes(1);
  });

  it("halts live run decision polling immediately if the server returns 403", async () => {
    vi.useFakeTimers();
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "operator",
          status: "active",
          permissionKeys: ["tools:view_audit"],
        },
      ],
    });
    getRunDecisionLookupMock.mockRejectedValue(
      new ApiError("Missing permission: tools:view_audit", 403, { error: "Missing permission: tools:view_audit" }),
    );

    store = createConnectivityStore({
      probe: async () => ({ reachable: true, retryAfterMs: null }),
      browserOnline: true,
    });
    const client = new QueryClient();
    root = createRoot(container);
    await act(async () => {
      root.render(
        <ConnectivityProvider store={store}>
          <QueryClientProvider client={client}>
            <LogViewer run={makeRun("running")} adapterType="process" />
          </QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(getRunDecisionLookupMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(getRunDecisionLookupMock).toHaveBeenCalledTimes(1);
  });
});

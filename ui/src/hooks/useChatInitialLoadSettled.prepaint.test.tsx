// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnnouncementWell } from "@/components/AnnouncementWell";
import { McpAppIssueProvider, useMcpAppViewsForRun } from "@/components/mcp-app/McpAppIssueContext";
import { TaskVoiceLauncher } from "@/components/voice/TaskVoiceLauncher";
import { useAgentChatNavigation } from "@/hooks/useAgentChatNavigation";
import { markAgentChatPainted, resetAgentChatPaintedForTest } from "@/hooks/useChatInitialLoadSettled";
import { useCloudTrialStatus } from "@/hooks/useCloudTrialStatus";
import { useCompanyLiveRunsQuery } from "@/hooks/useCompanyLiveRunsQuery";
import { useResourceMemberships } from "@/hooks/useResourceMemberships";
import { queryKeys } from "@/lib/queryKeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const USER_ID = "user-1";
const ISSUE_ID = "issue-1";
const RUN_ID = "run-1";
const AGENT_ID = "agent-1";

const mocks = vi.hoisted(() => ({
  getCurrentAnnouncement: vi.fn(),
  listCompactIssues: vi.fn(),
  getCloudInferenceStatus: vi.fn(),
  getExperimentalSettings: vi.fn(),
  listAgentChats: vi.fn(),
  listAgents: vi.fn(),
  listResourceMemberships: vi.fn(),
  liveRunsForCompany: vi.fn(),
  listChatEndpoints: vi.fn(),
  listMcpAppViews: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("@/api/announcements", () => ({
  announcementsApi: {
    current: (...args: unknown[]) => mocks.getCurrentAnnouncement(...args),
    dismiss: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listCompact: (...args: unknown[]) => mocks.listCompactIssues(...args),
  },
}));

vi.mock("@/api/cloud-inference", () => ({
  cloudInferenceApi: {
    getStatus: (...args: unknown[]) => mocks.getCloudInferenceStatus(...args),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: (...args: unknown[]) => mocks.getExperimentalSettings(...args),
  },
}));

vi.mock("@/api/agentChats", () => ({
  agentChatsApi: {
    list: (...args: unknown[]) => mocks.listAgentChats(...args),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mocks.listAgents(...args),
  },
}));

vi.mock("@/api/resourceMemberships", () => ({
  resourceMembershipsApi: {
    listMine: (...args: unknown[]) => mocks.listResourceMemberships(...args),
  },
}));

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: (...args: unknown[]) => mocks.liveRunsForCompany(...args),
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: {
    list: (...args: unknown[]) => mocks.listChatEndpoints(...args),
  },
}));

vi.mock("@/api/mcpApps", () => ({
  mcpAppsApi: {
    list: (...args: unknown[]) => mocks.listMcpAppViews(...args),
  },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: (...args: unknown[]) => mocks.getSession(...args),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "ACME" },
    companies: [{ id: COMPANY_ID, issuePrefix: "ACME" }],
    loading: false,
  }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogState: () => ({ onboardingOpen: false, onboardingRouteDismissed: false }),
}));

vi.mock("@/context/ToastContext", () => ({
  useOptionalToastActions: () => null,
  useOptionalToastState: () => [],
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => ({ status: "ok", features: { trialInferenceAvailable: true } }),
}));

vi.mock("@/hooks/useSharedPolling", () => ({
  useSharedPollingQuery: ({ enabled }: { enabled: boolean }) => ({
    enabled,
    refetchInterval: false,
    publish: vi.fn(),
  }),
  usePublishSharedQueryData: vi.fn(),
}));

function DeferredQueriesHarness() {
  useCloudTrialStatus(COMPANY_ID);
  useAgentChatNavigation();
  useResourceMemberships(COMPANY_ID);
  useCompanyLiveRunsQuery(COMPANY_ID);
  useMcpAppViewsForRun(RUN_ID);
  return (
    <>
      <AnnouncementWell />
      <TaskVoiceLauncher companyId={COMPANY_ID} issueId={ISSUE_ID} agentId={AGENT_ID} />
    </>
  );
}

describe("pre-paint deferral on /:prefix/chats/:agentRef", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let rafQueue: FrameRequestCallback[];
  let origRaf: typeof window.requestAnimationFrame;
  let origCancelRaf: typeof window.cancelAnimationFrame;

  beforeEach(() => {
    resetAgentChatPaintedForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
    });
    mocks.getCurrentAnnouncement.mockReset().mockResolvedValue(null);
    mocks.listCompactIssues.mockReset().mockResolvedValue([]);
    mocks.getCloudInferenceStatus.mockReset().mockResolvedValue({ enabled: false });
    mocks.getExperimentalSettings.mockReset().mockResolvedValue({ enableCloudTrialInference: true });
    mocks.listAgentChats.mockReset().mockResolvedValue([]);
    mocks.listAgents.mockReset().mockResolvedValue([]);
    mocks.listResourceMemberships.mockReset().mockResolvedValue({
      projectMemberships: {},
      agentMemberships: {},
      starredProjectIds: [],
      starredAgentIds: [],
      starredDocumentIds: [],
      projectStarredAt: {},
      agentStarredAt: {},
      documentStarredAt: {},
      updatedAt: null,
    });
    mocks.liveRunsForCompany.mockReset().mockResolvedValue([]);
    mocks.listChatEndpoints.mockReset().mockResolvedValue([]);
    mocks.listMcpAppViews.mockReset().mockResolvedValue([]);
    mocks.getSession.mockReset().mockResolvedValue({
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
    });

    rafQueue = [];
    origRaf = window.requestAnimationFrame;
    origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    client.clear();
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancelRaf;
    resetAgentChatPaintedForTest();
  });

  function renderAt(path: string) {
    return root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <McpAppIssueProvider issueId={ISSUE_ID}>
            <Routes>
              <Route path="*" element={<DeferredQueriesHarness />} />
            </Routes>
          </McpAppIssueProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it("blocks non-essential shell and secondary queries before markAgentChatPainted() on /:prefix/chats/:agentRef and releases them after paint", async () => {
    await act(async () => {
      renderAt("/ACME/chats/ceo");
    });

    // None of the deferred queries should fire before conversation paint.
    expect(mocks.listCompactIssues).not.toHaveBeenCalled();
    expect(mocks.getCurrentAnnouncement).not.toHaveBeenCalled();
    expect(mocks.getCloudInferenceStatus).not.toHaveBeenCalled();
    expect(mocks.listAgentChats).not.toHaveBeenCalled();
    expect(mocks.listResourceMemberships).not.toHaveBeenCalled();
    expect(mocks.liveRunsForCompany).not.toHaveBeenCalled();
    expect(mocks.listChatEndpoints).not.toHaveBeenCalled();
    expect(mocks.listMcpAppViews).not.toHaveBeenCalled();

    // Signal conversation paint and flush the two-frame browser paint boundary.
    await act(async () => {
      markAgentChatPainted();
    });
    await act(async () => {
      rafQueue.splice(0).forEach((cb) => cb(16));
    });
    await act(async () => {
      rafQueue.splice(0).forEach((cb) => cb(32));
    });

    await vi.waitFor(() => {
      expect(mocks.listCompactIssues).toHaveBeenCalledTimes(1);
      expect(mocks.getCurrentAnnouncement).toHaveBeenCalledTimes(1);
      expect(mocks.getCloudInferenceStatus).toHaveBeenCalledTimes(1);
      expect(mocks.listAgentChats).toHaveBeenCalledTimes(1);
      expect(mocks.listResourceMemberships).toHaveBeenCalledTimes(1);
      expect(mocks.liveRunsForCompany).toHaveBeenCalledTimes(1);
      expect(mocks.listChatEndpoints).toHaveBeenCalledTimes(1);
      expect(mocks.listMcpAppViews).toHaveBeenCalledTimes(1);
    });
  });

  it("fires all queries immediately without waiting on non-chat routes", async () => {
    await act(async () => {
      renderAt("/ACME/dashboard");
    });

    await vi.waitFor(() => {
      expect(mocks.listCompactIssues).toHaveBeenCalledTimes(1);
      expect(mocks.getCurrentAnnouncement).toHaveBeenCalledTimes(1);
      expect(mocks.getCloudInferenceStatus).toHaveBeenCalledTimes(1);
      expect(mocks.listAgentChats).toHaveBeenCalledTimes(1);
      expect(mocks.listResourceMemberships).toHaveBeenCalledTimes(1);
      expect(mocks.liveRunsForCompany).toHaveBeenCalledTimes(1);
      expect(mocks.listChatEndpoints).toHaveBeenCalledTimes(1);
      expect(mocks.listMcpAppViews).toHaveBeenCalledTimes(1);
    });
  });
});

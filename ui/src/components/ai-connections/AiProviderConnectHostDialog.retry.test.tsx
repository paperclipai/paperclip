// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
  type Issue,
  type TaskInterruptionPresentation,
} from "@paperclipai/shared";
import {
  AI_PROVIDER_CONNECT_EVENT,
  AiProviderConnectHostDialog,
  type ConnectAiProviderEventDetail,
} from "./AiProviderConnectHostDialog";

const mockAdaptersList = vi.fn();
const mockAiConnectionsList = vi.fn();
const mockAgentsList = vi.fn();
const mockAgentsUpdate = vi.fn();
const mockAgentsResetSession = vi.fn();
const mockAgentsAdapterModels = vi.fn();
const mockIssuesListAll = vi.fn();
const mockIssuesRetryTask = vi.fn();

vi.mock("@/api/adapters", () => ({
  adaptersApi: {
    list: (...args: unknown[]) => mockAdaptersList(...args),
  },
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: (...args: unknown[]) => mockAiConnectionsList(...args),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
    update: (...args: unknown[]) => mockAgentsUpdate(...args),
    resetSession: (...args: unknown[]) => mockAgentsResetSession(...args),
    adapterModels: (...args: unknown[]) => mockAgentsAdapterModels(...args),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listAll: (...args: unknown[]) => mockIssuesListAll(...args),
    retryTask: (...args: unknown[]) => mockIssuesRetryTask(...args),
  },
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => false,
}));

vi.mock("@/hooks/useCloudHarnessPolicy", () => ({
  useCloudHarnessPolicy: () => ({
    isCloudHarnessAllowed: () => true,
    isCloudRunnerProviderAllowed: () => true,
  }),
}));

vi.mock("./AiConnectionCredentialStep", () => ({
  AiConnectionCredentialStep: (props: {
    onComplete?: (result: { connectionId: string; grantId: string; method: "subscription" | "api_key" }) => void;
  }) => (
    <button
      type="button"
      onClick={() =>
        props.onComplete?.({
          connectionId: "conn-claude-1",
          grantId: "grant-claude-1",
          method: "subscription",
        })
      }
    >
      Complete Auth
    </button>
  ),
}));

vi.mock("../onboarding/OnboardingGatewaySetup", () => ({
  OnboardingCloudProviderSetup: () => null,
}));

vi.mock("./AiProviderSetup", () => ({
  AiProviderSetup: () => null,
}));

describe("AiProviderConnectHostDialog auto-retry", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mockAgentsList.mockResolvedValue([
      {
        id: "agent-1",
        companyId: "company-1",
        name: "Ada",
        status: "idle",
        defaultEnvironmentId: "env-agent-1",
        adapterConfig: {
          provider: "opencode",
          model: "paperclip/default",
          cwd: "/repo",
        },
        runtimeConfig: {
          aiConnection: {
            connectionId: "conn-starter",
            grantId: "grant-starter",
            provider: "openrouter",
            method: "api_key",
            mode: "shared",
          },
        },
      },
    ]);
    mockAgentsUpdate.mockResolvedValue({ id: "agent-1" });
    mockAgentsResetSession.mockResolvedValue(undefined);
    mockAgentsAdapterModels.mockResolvedValue([]);
    mockAdaptersList.mockResolvedValue([
      { type: "claude_local", loaded: true, disabled: false },
    ]);
    mockAiConnectionsList.mockResolvedValue({
      canManageConnections: true,
      connections: [],
      pluginProviders: [],
    });
    mockIssuesListAll.mockResolvedValue([]);
    mockIssuesRetryTask.mockResolvedValue({
      requestId: "retry-req-1",
      accepted: true,
      stale: false,
      presentation: {
        intentId: "retry-req-1",
        responsibility: "system",
        state: "working",
        nextRetryAt: null,
        canRetry: false,
        userAction: null,
        sourceRunIds: ["run-1"],
        observedRunId: "run-1",
      } satisfies TaskInterruptionPresentation,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
    vi.clearAllMocks();
  });

  async function flushQueries() {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function openAndCompleteClaudeConnect(detail: Partial<ConnectAiProviderEventDetail> = {}) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AiProviderConnectHostDialog />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            agentIds: ["agent-1"],
            applyToAgents: true,
            onlyIfConnectionId: "conn-starter",
            ...detail,
          },
        }),
      );
    });
    await flushQueries();

    const claudeTile = Array.from(document.body.querySelectorAll("button[role='radio']")).find((b) =>
      b.textContent?.includes("Claude"),
    ) as HTMLButtonElement | undefined;
    expect(claudeTile).toBeDefined();
    await act(async () => {
      claudeTile!.click();
    });
    const completeBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete Auth"),
    );
    expect(completeBtn).toBeDefined();
    await act(async () => {
      completeBtn!.click();
    });
    await flushQueries();
  }

  it("auto-retries AI-interrupted tasks after updating the agent, updates cached detail interruption, and invalidates issue queries", async () => {
    const workingPresentation: TaskInterruptionPresentation = {
      intentId: "retry-req-1",
      responsibility: "system",
      state: "working",
      nextRetryAt: null,
      canRetry: false,
      userAction: null,
      sourceRunIds: ["run-reconnect"],
      observedRunId: "run-reconnect",
    };
    const cachedIssue = {
      id: "issue-reconnect",
      identifier: "DEV-1",
      interruption: {
        intentId: null,
        responsibility: "user",
        state: "waiting_for_user",
        nextRetryAt: null,
        canRetry: true,
        userAction: "reconnect",
        sourceRunIds: ["run-reconnect"],
        observedRunId: "run-reconnect",
      },
    } as unknown as Issue;
    queryClient.setQueryData(["issues", "detail", "DEV-1"], cachedIssue);

    const callOrder: string[] = [];
    mockAgentsUpdate.mockImplementation(async () => {
      callOrder.push("agents.update");
      return { id: "agent-1" };
    });
    mockAgentsResetSession.mockImplementation(async () => {
      callOrder.push("agents.resetSession");
    });
    mockIssuesRetryTask.mockImplementation(async (issueId: string) => {
      callOrder.push(`issues.retryTask:${issueId}`);
      return {
        requestId: `req-${issueId}`,
        accepted: true,
        stale: false,
        presentation: workingPresentation,
      };
    });

    mockIssuesListAll.mockResolvedValue([
      {
        id: "issue-reconnect",
        interruption: {
          state: "waiting_for_user",
          userAction: "reconnect",
          canRetry: true,
          observedRunId: "run-reconnect",
        },
      },
      {
        id: "issue-blocked-reconnect",
        interruption: {
          state: "waiting_for_user",
          userAction: "reconnect",
          canRetry: false,
          observedRunId: "run-blocked-reconnect",
        },
      },
      {
        id: "issue-budget",
        interruption: {
          state: "failed",
          userAction: null,
          canRetry: true,
          observedRunId: "run-budget",
          retryWait: {
            reason: AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
            message: "Credit limit reached.",
          },
        },
      },
      {
        id: "issue-billing",
        interruption: {
          state: "waiting_for_user",
          userAction: "provider_billing",
          canRetry: true,
          observedRunId: "run-billing",
        },
      },
      {
        id: "issue-unrelated-failure",
        interruption: {
          state: "failed",
          userAction: null,
          canRetry: true,
          observedRunId: "run-setup",
          setupFailure: { message: "Setup command exited 1" },
        },
      },
      {
        id: "issue-billing-cannot-retry",
        interruption: {
          state: "waiting_for_user",
          userAction: "provider_billing",
          canRetry: false,
          observedRunId: "run-no-retry",
        },
      },
      {
        id: "issue-working",
        interruption: {
          state: "working",
          userAction: null,
          canRetry: true,
          observedRunId: "run-working",
        },
      },
    ]);

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    await openAndCompleteClaudeConnect();

    expect(mockIssuesListAll).toHaveBeenCalledWith("company-1", {
      assigneeAgentId: "agent-1",
      status: "todo,in_progress,in_review,blocked",
      projection: "rows",
    });
    expect(mockIssuesRetryTask).toHaveBeenCalledTimes(4);
    expect(mockIssuesRetryTask).toHaveBeenCalledWith("issue-reconnect", {
      idempotencyKey: expect.any(String),
      observedRunId: "run-reconnect",
    });
    expect(mockIssuesRetryTask).toHaveBeenCalledWith("issue-blocked-reconnect", {
      idempotencyKey: expect.any(String),
      observedRunId: "run-blocked-reconnect",
    });
    expect(mockIssuesRetryTask).toHaveBeenCalledWith("issue-budget", {
      idempotencyKey: expect.any(String),
      observedRunId: "run-budget",
    });
    expect(mockIssuesRetryTask).toHaveBeenCalledWith("issue-billing", {
      idempotencyKey: expect.any(String),
      observedRunId: "run-billing",
    });
    // Retry must happen strictly after agent update and session reset.
    expect(callOrder.slice(0, 2)).toEqual(["agents.update", "agents.resetSession"]);
    expect(callOrder.slice(2)).toEqual(
      expect.arrayContaining([
        "issues.retryTask:issue-reconnect",
        "issues.retryTask:issue-blocked-reconnect",
        "issues.retryTask:issue-budget",
        "issues.retryTask:issue-billing",
      ]),
    );

    // Cached issue detail must immediately replace the stale reconnect banner.
    const updatedCachedIssue = queryClient.getQueryData<Issue>(["issues", "detail", "DEV-1"]);
    expect(updatedCachedIssue?.interruption).toEqual(workingPresentation);

    // Issue and run queries must be invalidated so active task views refresh.
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toEqual(
      expect.arrayContaining([
        ["issues", "detail"],
        ["issues", "runs"],
        ["issues", "live-runs"],
        ["issues", "active-run"],
        ["issues", "interactions"],
      ]),
    );
  });

  it("still finishes agent migration when listing or retrying interrupted issues fails", async () => {
    mockIssuesListAll.mockRejectedValueOnce(new Error("Issues list unavailable"));

    await openAndCompleteClaudeConnect();

    expect(mockAgentsUpdate).toHaveBeenCalledTimes(1);
    expect(mockAgentsResetSession).toHaveBeenCalledTimes(1);
    expect(mockIssuesRetryTask).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Model provider connected");
  });
});

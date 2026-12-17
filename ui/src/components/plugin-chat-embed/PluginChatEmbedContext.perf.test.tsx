// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, RunnerGoalProjection } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { pluginChatEmbedsApi } from "@/api/pluginChatEmbeds";
import { queryKeys } from "@/lib/queryKeys";
import { useRunnerGoalControl } from "@/components/task-chat/RunnerGoalWidget";
import { PluginChatEmbedProvider } from "./PluginChatEmbedContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({
    slots: [
      {
        id: "slot-1",
        pluginKey: "plugin-a",
        pluginDisplayName: "Plugin A",
        chatEmbed: {
          activation: { namespace: "ns", activityKey: "act" },
        },
      },
    ],
    errorMessage: null,
  }),
}));

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useTaskRunLiveUpdates: () => true,
  useTranscriptLiveStream: () => ({ healthy: true, epoch: 1 }),
  useCompanyLiveEvent: () => {},
}));

vi.mock("@/plugins/useAgentEnvironmentSlots", () => ({
  useRosterOrDetailAgents: () => ({ agentsById: new Map() }),
}));

const CANONICAL_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const IDENTIFIER = "CHAT-99";

function makeIssue(id: string, identifier = IDENTIFIER): Issue {
  return {
    id,
    identifier,
    companyId: "company-1",
    projectId: "project-1",
    assigneeAgentId: "agent-1",
    title: `Issue ${id}`,
    status: "in_progress",
    priority: "medium",
    createdAt: new Date("2026-10-06T12:00:00Z"),
    updatedAt: new Date("2026-10-06T12:00:00Z"),
  } as Issue;
}

function RunnerGoalHarness({ issueId }: { issueId: string }) {
  const control = useRunnerGoalControl(issueId, "agent-1", {
    adapterType: "paperclip_runner",
    adapterConfig: {},
  });
  return <div data-status={control.status}>{control.data?.issueId ?? "none"}</div>;
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  vi.restoreAllMocks();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    queryClient.clear();
  });
  container.remove();
});

describe("PluginChatEmbedProvider & RunnerGoalWidget canonicalization", () => {
  it("reuses canonical UUID query keys without aborting/restarting plugin-chat-embeds or live-runs across identifier -> UUID hydration", async () => {
    queryClient.setQueryData(queryKeys.agentChats.list("company-1", "user-1"), [
      makeIssue(CANONICAL_UUID, IDENTIFIER),
    ]);

    const embedSignals: Array<AbortSignal | undefined> = [];
    const liveRunsSpy = vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockResolvedValue([]);
    const embedsSpy = vi.spyOn(pluginChatEmbedsApi, "list").mockImplementation((_id, options) => {
      embedSignals.push(options?.signal);
      return Promise.resolve([]);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PluginChatEmbedProvider
            issue={makeIssue(IDENTIFIER, IDENTIFIER)}
            issueQueryRef={IDENTIFIER}
          >
            <div />
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(embedsSpy).toHaveBeenCalledTimes(1);
      expect(liveRunsSpy).toHaveBeenCalledTimes(1);
    });
    expect(embedsSpy).toHaveBeenCalledWith(CANONICAL_UUID, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(liveRunsSpy).toHaveBeenCalledWith(CANONICAL_UUID, expect.objectContaining({ signal: expect.any(AbortSignal) }));

    // Re-render with hydrated canonical UUID — must reuse the same cached query key with 0 extra fetches or aborts.
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PluginChatEmbedProvider
            issue={makeIssue(CANONICAL_UUID, IDENTIFIER)}
            issueQueryRef={CANONICAL_UUID}
          >
            <div />
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });

    expect(embedsSpy).toHaveBeenCalledTimes(1);
    expect(liveRunsSpy).toHaveBeenCalledTimes(1);
    expect(embedSignals[0]?.aborted).toBe(false);

    const embedsQuery = queryClient.getQueryCache().find({
      queryKey: queryKeys.pluginChatEmbeds.list(CANONICAL_UUID),
      exact: true,
    });
    expect(embedsQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);
  });

  it("canonicalizes RunnerGoalWidget issueId via agent-chats cache so identifier -> UUID hydration fires getRunnerGoal once", async () => {
    queryClient.setQueryData(queryKeys.agentChats.list("company-1", "user-1"), [
      makeIssue(CANONICAL_UUID, IDENTIFIER),
    ]);

    const projection: RunnerGoalProjection = {
      issueId: CANONICAL_UUID,
      agentId: "agent-1",
      adapterType: "paperclip_runner",
      sessionId: null,
      capability: {
        availability: "available",
        verified: true,
        actions: ["set"],
        autonomousUpdates: true,
        persistentAcrossResume: true,
        maxObjectiveChars: 4_000,
        tokenBudgetControl: false,
        usageReporting: false,
        reasonCode: null,
        reason: null,
      },
      goal: null,
      workingNow: false,
      activeRunId: null,
      pendingAction: null,
      revision: 0,
      observedAt: null,
    };
    const runnerGoalSpy = vi.spyOn(issuesApi, "getRunnerGoal").mockResolvedValue(projection);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RunnerGoalHarness issueId={IDENTIFIER} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(runnerGoalSpy).toHaveBeenCalledTimes(1);
    });
    expect(runnerGoalSpy).toHaveBeenCalledWith(CANONICAL_UUID, "agent-1");

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RunnerGoalHarness issueId={CANONICAL_UUID} />
        </QueryClientProvider>,
      );
    });

    expect(runnerGoalSpy).toHaveBeenCalledTimes(1);
    expect(
      queryClient.getQueryState(queryKeys.issues.runnerGoal(IDENTIFIER, "agent-1")),
    ).toBeUndefined();
    expect(
      queryClient.getQueryState(queryKeys.issues.runnerGoal(CANONICAL_UUID, "agent-1"))?.data,
    ).toEqual(projection);
  });
});

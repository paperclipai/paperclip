// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, RunnerGoalProjection } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heartbeatsApi } from "@/api/heartbeats";
import { environmentsApi } from "@/api/environments";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { issuesApi } from "@/api/issues";
import { pluginChatEmbedsApi } from "@/api/pluginChatEmbeds";
import { queryKeys } from "@/lib/queryKeys";
import { useRunnerGoalControl } from "@/components/task-chat/RunnerGoalWidget";
import { PluginChatEmbedProvider, usePluginChatEmbeds } from "./PluginChatEmbedContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockPluginSlots = vi.hoisted(() => ({
  slots: [
    {
      id: "slot-1",
      pluginKey: "plugin-a",
      pluginDisplayName: "Plugin A",
      chatEmbed: {
        activation: { namespace: "ns", activityKey: "act" },
      },
    },
  ] as Array<Record<string, unknown>>,
}));

const mockResolvedAgentsById = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({
    slots: mockPluginSlots.slots,
    errorMessage: null,
  }),
}));

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useTaskRunLiveUpdates: () => true,
  useTranscriptLiveStream: () => ({ healthy: true, epoch: 1 }),
  useCompanyLiveEvent: () => {},
}));

vi.mock("@/plugins/useAgentEnvironmentSlots", () => ({
  useRosterOrDetailAgents: () => ({ agentsById: mockResolvedAgentsById }),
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
  mockPluginSlots.slots = [
    {
      id: "slot-1",
      pluginKey: "plugin-a",
      pluginDisplayName: "Plugin A",
      chatEmbed: {
        activation: { namespace: "ns", activityKey: "act" },
      },
    },
  ];
  mockResolvedAgentsById.clear();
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

  it.each(["azure_foundry", "cursor_cloud"])(
    "does not inherit instanceDefaultEnvironmentId plugin chat embed slots for %s provider-hosted agents",
    async (provider) => {
      mockPluginSlots.slots = [
        {
          id: "computer-slot",
          pluginKey: "example.computer",
          pluginDisplayName: "Computer",
          agentEnvironmentDriver: "tasks",
          chatEmbed: {
            activation: { namespace: "computer", activityKey: "screen" },
          },
        },
      ];
      mockResolvedAgentsById.set("agent-provider", {
        id: "agent-provider",
        companyId: "company-1",
        adapterType: "paperclip_runner",
        adapterConfig: { provider },
        defaultEnvironmentId: null,
      });

      vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockResolvedValue([]);
      vi.spyOn(pluginChatEmbedsApi, "list").mockResolvedValue([
        {
          runId: "run-1",
          agentId: "agent-provider",
          pluginKey: "example.computer",
          slotId: "computer-slot",
          lastSeq: 1,
          recordedAt: "2026-10-06T12:00:00.000Z",
        },
      ]);
      vi.spyOn(environmentsApi, "list").mockResolvedValue([
        {
          id: "env-computer",
          name: "Agent Computer",
          description: null,
          driver: "plugin",
          config: {},
          envVars: {},
          metadata: null,
          status: "active",
          pluginDriver: { pluginKey: "example.computer", driverKey: "tasks" },
          createdAt: new Date("2026-10-06T12:00:00.000Z"),
          updatedAt: new Date("2026-10-06T12:00:00.000Z"),
        },
      ] as never);
      const instanceSettingsSpy = vi
        .spyOn(instanceSettingsApi, "get")
        .mockResolvedValue({ defaultEnvironmentId: "env-computer" } as never);

      let observedGroupCount = -1;
      function EmbedConsumer() {
        const ctx = usePluginChatEmbeds();
        observedGroupCount = ctx.groupsByRunId.get("run-1")?.length ?? 0;
        return null;
      }

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <PluginChatEmbedProvider issue={makeIssue(CANONICAL_UUID, IDENTIFIER)}>
              <EmbedConsumer />
            </PluginChatEmbedProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25));
      });

      expect(observedGroupCount).toBe(0);
      expect(instanceSettingsSpy).not.toHaveBeenCalled();
    },
  );
});

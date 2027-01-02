// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heartbeatsApi } from "@/api/heartbeats";
import { pluginChatEmbedsApi } from "@/api/pluginChatEmbeds";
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
}));

vi.mock("@/plugins/useAgentEnvironmentSlots", () => ({
  useRosterOrDetailAgents: () => ({ agentsById: new Map() }),
}));

function makeIssue(id: string): Issue {
  return {
    id,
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

describe("PluginChatEmbedProvider AbortSignal plumbing", () => {
  it("forwards AbortSignal to both liveRunsForIssue and pluginChatEmbedsApi.list and aborts on issue switch", async () => {
    let liveRunsSignal: AbortSignal | undefined;
    let embedsSignal: AbortSignal | undefined;

    vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockImplementation((_ref, options) => {
      liveRunsSignal = options?.signal;
      return new Promise(() => {});
    });
    vi.spyOn(pluginChatEmbedsApi, "list").mockImplementation((_id, options) => {
      embedsSignal = options?.signal;
      return new Promise(() => {});
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PluginChatEmbedProvider issue={makeIssue("issue-1")}>
            <div />
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(liveRunsSignal).toBeInstanceOf(AbortSignal);
      expect(embedsSignal).toBeInstanceOf(AbortSignal);
    });

    const firstLiveRunsSignal = liveRunsSignal!;
    const firstEmbedsSignal = embedsSignal!;
    expect(firstLiveRunsSignal.aborted).toBe(false);
    expect(firstEmbedsSignal.aborted).toBe(false);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PluginChatEmbedProvider issue={makeIssue("issue-2")}>
            <div />
          </PluginChatEmbedProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(firstLiveRunsSignal.aborted).toBe(true);
      expect(firstEmbedsSignal.aborted).toBe(true);
    });
  });
});

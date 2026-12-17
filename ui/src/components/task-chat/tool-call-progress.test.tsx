// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpAppsApi } from "@/api/mcpApps";
import { ToolCallProgressProvider, useToolCallProgress } from "./tool-call-progress";
import type { TaskChatToolItem } from "./task-chat-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useCompanyLiveEvent: vi.fn(),
}));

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

describe("ToolCallProgressProvider AbortSignal plumbing", () => {
  it("forwards AbortSignal to mcpAppsApi.toolCallProgress and aborts on issue switch", async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(mcpAppsApi, "toolCallProgress").mockImplementation((_issueId, options) => {
      capturedSignal = options?.signal;
      return new Promise(() => {});
    });

    const runningTool = {
      id: "tool-1",
      name: "slow_tool",
      status: "in_progress",
    } as TaskChatToolItem;

    function RunningRow() {
      useToolCallProgress(runningTool);
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToolCallProgressProvider issueId="issue-1">
            <RunningRow />
          </ToolCallProgressProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
    });
    const firstSignal = capturedSignal!;
    expect(firstSignal.aborted).toBe(false);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToolCallProgressProvider issueId="issue-2">
            <RunningRow />
          </ToolCallProgressProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(firstSignal.aborted).toBe(true);
    });
  });
});

// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpAppsApi } from "@/api/mcpApps";
import { directAppToolName } from "@paperclipai/shared";
import { rowShowsTool, ToolCallProgressProvider, useToolCallProgress } from "./tool-call-progress";
import type { TaskChatToolItem } from "./task-chat-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/LiveUpdatesProvider", () => ({
  useCompanyLiveEvent: vi.fn(),
}));

it("matches live and saved progress to a direct app revision by its stable name", () => {
  const entry = {
    nativeToolName: "app_mcp_app_galle_create_pull_request_1234567890ab",
    toolName: "mcp.app-gallery-github-a1b2c3d4:create_pull_request",
  };
  const name = directAppToolName(entry.nativeToolName, "a".repeat(64));
  expect(name.length).toBeLessThanOrEqual(50);
  const row = { name, rawName: "mcp__paperclip__" + name };
  const antigravityRow = { name, rawName: "mcp_paperclip_" + name };
  const legacyRow = {
    name: "app_mcp_app_gallery_gith_create_pull_request_1234567890ab",
    rawName: "mcp__paperclip__app_mcp_app_gallery_gith_create_pull_request_1234567890ab",
  };
  const legacyDirectRow = {
    name: "app_p_gallery_gith_create_pull_request_1234567890ab_vaaaaaaaaaaaa",
    rawName: "mcp__paperclip__app_p_gallery_gith_create_pull_request_1234567890ab_vaaaaaaaaaaaa",
  };
  expect(rowShowsTool(row, entry)).toBe(true);
  expect(rowShowsTool(antigravityRow, entry)).toBe(true);
  expect(rowShowsTool(legacyRow, entry)).toBe(true);
  expect(rowShowsTool(legacyDirectRow, entry)).toBe(true);
  expect(rowShowsTool(row, { ...entry, nativeToolName: "app_linear_1234567890ac" })).toBe(false);
});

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

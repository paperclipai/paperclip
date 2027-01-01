// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { mcpAppsApi } from "@/api/mcpApps";
import { McpAppIssueProvider, useMcpAppViewsForRun } from "./McpAppIssueContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe("mcpAppsApi AbortSignal forwarding", () => {
  it("forwards RequestOptions to api.get while keeping cache no-store", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue([] as never);
    const controller = new AbortController();

    await mcpAppsApi.list("issue-1", { signal: controller.signal, cache: "default" });
    await mcpAppsApi.toolCallProgress("issue-1", { signal: controller.signal, cache: "default" });

    expect(getSpy).toHaveBeenNthCalledWith(1, "/issues/issue-1/mcp-app-views", {
      cache: "no-store",
      signal: controller.signal,
    });
    expect(getSpy).toHaveBeenNthCalledWith(2, "/issues/issue-1/tool-call-progress", {
      cache: "no-store",
      signal: controller.signal,
    });
  });
});

describe("useMcpAppViewsForRun AbortSignal plumbing", () => {
  it("forwards AbortSignal to mcpAppsApi.list and aborts when switching issues", async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(mcpAppsApi, "list").mockImplementation((_issueId, options) => {
      capturedSignal = options?.signal;
      return new Promise(() => {});
    });

    function Child() {
      useMcpAppViewsForRun("run-1");
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <McpAppIssueProvider issueId="issue-1">
            <Child />
          </McpAppIssueProvider>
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
          <McpAppIssueProvider issueId="issue-2">
            <Child />
          </McpAppIssueProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(firstSignal.aborted).toBe(true);
    });
  });
});

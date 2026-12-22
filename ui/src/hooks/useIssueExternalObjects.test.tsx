// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { externalObjectsApi } from "@/api/externalObjects";
import { instanceSettingsApi } from "@/api/instanceSettings";
import {
  useIssueExternalObjects,
  useIssueExternalObjectSummary,
  useProjectExternalObjectSummary,
} from "./useIssueExternalObjects";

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
  vi.spyOn(instanceSettingsApi, "getExperimental").mockResolvedValue({
    enableExternalObjects: true,
  } as never);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    queryClient.clear();
  });
  container.remove();
});

describe("externalObjectsApi AbortSignal forwarding", () => {
  it("forwards RequestOptions to api.get for listForIssue, getIssueSummary, and getProjectSummary", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue([] as never);
    const controller = new AbortController();

    await externalObjectsApi.listForIssue("issue-1", { signal: controller.signal });
    await externalObjectsApi.getIssueSummary("issue-1", { signal: controller.signal });
    await externalObjectsApi.getProjectSummary("project-1", { signal: controller.signal });

    expect(getSpy).toHaveBeenNthCalledWith(1, "/issues/issue-1/external-objects", { signal: controller.signal });
    expect(getSpy).toHaveBeenNthCalledWith(2, "/issues/issue-1/external-object-summary", { signal: controller.signal });
    expect(getSpy).toHaveBeenNthCalledWith(3, "/projects/project-1/external-object-summary", { signal: controller.signal });
  });
});

describe("useIssueExternalObjects hooks AbortSignal plumbing", () => {
  it("forwards TanStack Query AbortSignal and cancels in-flight requests on task/project switch", async () => {
    let listSignal: AbortSignal | undefined;
    let issueSummarySignal: AbortSignal | undefined;
    let projectSummarySignal: AbortSignal | undefined;

    vi.spyOn(externalObjectsApi, "listForIssue").mockImplementation((_id, options) => {
      listSignal = options?.signal;
      return new Promise(() => {});
    });
    vi.spyOn(externalObjectsApi, "getIssueSummary").mockImplementation((_id, options) => {
      issueSummarySignal = options?.signal;
      return new Promise(() => {});
    });
    vi.spyOn(externalObjectsApi, "getProjectSummary").mockImplementation((_id, options) => {
      projectSummarySignal = options?.signal;
      return new Promise(() => {});
    });

    function Harness({ issueId, projectId }: { issueId: string; projectId: string }) {
      useIssueExternalObjects(issueId);
      useIssueExternalObjectSummary(issueId);
      useProjectExternalObjectSummary(projectId);
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness issueId="issue-1" projectId="project-1" />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(listSignal).toBeInstanceOf(AbortSignal);
      expect(issueSummarySignal).toBeInstanceOf(AbortSignal);
      expect(projectSummarySignal).toBeInstanceOf(AbortSignal);
    });

    const firstListSignal = listSignal!;
    const firstIssueSummarySignal = issueSummarySignal!;
    const firstProjectSummarySignal = projectSummarySignal!;
    expect(firstListSignal.aborted).toBe(false);
    expect(firstIssueSummarySignal.aborted).toBe(false);
    expect(firstProjectSummarySignal.aborted).toBe(false);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness issueId="issue-2" projectId="project-2" />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(firstListSignal.aborted).toBe(true);
      expect(firstIssueSummarySignal.aborted).toBe(true);
      expect(firstProjectSummarySignal.aborted).toBe(true);
    });
  });
});

// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentAnnotationsCountChip, IssueDocumentAnnotations } from "./IssueDocumentAnnotations";

const listMock = vi.hoisted(() => vi.fn());
const listForTargetMock = vi.hoisted(() => vi.fn());
const panelPropsSpy = vi.hoisted(() => vi.fn());

vi.mock("@/api/document-annotations", () => ({
  documentAnnotationsApi: {
    list: listMock,
    listForTarget: listForTargetMock,
  },
}));

vi.mock("./DocumentAnnotationLayer", () => ({
  DocumentAnnotationLayer: () => null,
}));

vi.mock("./DocumentAnnotationPanel", () => ({
  DocumentAnnotationPanel: (props: Record<string, unknown>) => {
    panelPropsSpy(props);
    return null;
  },
}));

vi.mock("./DocumentAnnotationPopover", () => ({
  DocumentAnnotationPopover: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("IssueDocumentAnnotations query AbortSignal & options", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    listMock.mockReset();
    listForTargetMock.mockReset();
    listMock.mockResolvedValue([]);
    listForTargetMock.mockResolvedValue([]);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("forwards AbortSignal to documentAnnotationsApi.list and disables window focus refetch", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IssueDocumentAnnotations
            issueId="issue-1"
            doc={{ key: "plan", latestRevisionId: "rev-1", latestRevisionNumber: 1 }}
            bodyMarkdown="Hello world"
            draftDirty={false}
            draftConflicted={false}
            historicalPreview={false}
            locationHash=""
            panelOpen={false}
            onPanelOpenChange={() => {}}
          >
            <div>Body</div>
          </IssueDocumentAnnotations>
        </QueryClientProvider>,
      );
    });

    expect(listMock).toHaveBeenCalledTimes(1);
    const [issueId, key, filterOptions, requestOptions] = listMock.mock.calls[0]!;
    expect(issueId).toBe("issue-1");
    expect(key).toBe("plan");
    expect(filterOptions).toEqual({ status: "all", includeComments: true });
    expect(requestOptions?.signal).toBeInstanceOf(AbortSignal);

    const query = queryClient.getQueryCache().getAll()[0];
    expect((query?.options as { staleTime?: number; refetchOnWindowFocus?: boolean })?.staleTime).toBe(30_000);
    expect((query?.options as { refetchOnWindowFocus?: boolean })?.refetchOnWindowFocus).toBe(false);

    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
  });

  it("forwards AbortSignal from DocumentAnnotationsCountChip for routine target", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);
    const target = { kind: "routine" as const, routineId: "routine-1", documentKey: "description" as const };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DocumentAnnotationsCountChip
            issueId=""
            docKey="description"
            target={target}
            panelOpen={false}
            onToggle={() => {}}
          />
        </QueryClientProvider>,
      );
    });

    expect(listForTargetMock).toHaveBeenCalledTimes(1);
    const [calledTarget, filterOptions, requestOptions] = listForTargetMock.mock.calls[0]!;
    expect(calledTarget).toEqual(target);
    expect(filterOptions).toEqual({ status: "all", includeComments: true });
    expect(requestOptions?.signal).toBeInstanceOf(AbortSignal);

    const query = queryClient.getQueryCache().getAll()[0];
    expect((query?.options as { staleTime?: number; refetchOnWindowFocus?: boolean })?.staleTime).toBe(30_000);
    expect((query?.options as { refetchOnWindowFocus?: boolean })?.refetchOnWindowFocus).toBe(false);

    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
  });

  it("opens and focuses the linked discussion from local locationHash and forwards annotationLinkPathname", async () => {
    panelPropsSpy.mockClear();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);
    const onPanelOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IssueDocumentAnnotations
            issueId="issue-right"
            doc={{ key: "spec", latestRevisionId: "rev-1", latestRevisionNumber: 1 }}
            bodyMarkdown="Hello world"
            draftDirty={false}
            draftConflicted={false}
            historicalPreview={false}
            locationHash="#document-spec&thread=thread-42&comment=comment-7"
            annotationLinkPathname="/PAP/issues/PAP-302"
            panelOpen
            onPanelOpenChange={onPanelOpenChange}
            panelPlacement="popover"
          >
            <div>Body</div>
          </IssueDocumentAnnotations>
        </QueryClientProvider>,
      );
    });

    expect(onPanelOpenChange).toHaveBeenCalledWith(true);
    const lastProps = panelPropsSpy.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
    expect(lastProps?.focusedThreadId).toBe("thread-42");
    expect(lastProps?.focusedCommentId).toBe("comment-7");
    expect(lastProps?.annotationLinkPathname).toBe("/PAP/issues/PAP-302");

    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import { CoordinatorReviewPanel } from "./CoordinatorReviewPanel";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeAttentionItem(images: Array<{ assetId: string; alt?: string }> = []): AttentionItem {
  return {
    id: "attn-1",
    companyId: "company-1",
    sourceKind: "review",
    severity: "medium",
    rank: 1,
    inlineResolvable: false,
    shelf: false,
    decideBy: null,
    whyNow: "Please review",
    originAgentName: null,
    project: null,
    workspace: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    activityAt: "2026-01-01T00:00:00.000Z",
    subject: {
      kind: "issue",
      id: "issue-1",
      identifier: "ACM-1",
      title: "Review screenshots",
      href: "/ACM/issues/ACM-1",
      metadata: {},
    },
    relatedIssue: {
      id: "issue-1",
      identifier: "ACM-1",
      title: "Review screenshots",
      href: "/ACM/issues/ACM-1",
    },
    detail: {
      kind: "generic",
      summaryExcerpt: "Screenshots attached",
      images,
    },
  } as unknown as AttentionItem;
}

describe("CoordinatorReviewPanel preview thumbnails", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("renders attachment review preview with ?size=512, lazy loading, and async decoding while keeping Open file at original URL", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CoordinatorReviewPanel
            companyId="company-1"
            item={makeAttentionItem()}
            artifact={{ kind: "attachment", assetId: "att-42", name: "preview.png" }}
            agentMap={new Map()}
            currentUserId="user-1"
            onOpenTask={vi.fn()}
            onResolved={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });

    const img = container.querySelector<HTMLImageElement>('img[alt="preview.png"]');
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("/api/attachments/att-42/content?size=512");
    expect(img!.getAttribute("loading")).toBe("lazy");
    expect(img!.getAttribute("decoding")).toBe("async");

    const openLink = container.querySelector<HTMLAnchorElement>("a");
    expect(openLink).not.toBeNull();
    expect(openLink!.getAttribute("href")).toBe("/api/attachments/att-42/content");
  });

  it("renders ImagesArtifact local assets with ?size=512 while leaving data: and external URLs unchanged", async () => {
    const item = makeAttentionItem([
      { assetId: "asset-99", alt: "Local screenshot" },
      { assetId: "data:image/png;base64,abc", alt: "Inline data preview" },
      { assetId: "https://cdn.example.test/ext.png", alt: "External preview" },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CoordinatorReviewPanel
            companyId="company-1"
            item={item}
            artifact={{ kind: "images" }}
            agentMap={new Map()}
            currentUserId="user-1"
            onOpenTask={vi.fn()}
            onResolved={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });

    const imgs = Array.from(container.querySelectorAll<HTMLImageElement>("img"));
    expect(imgs).toHaveLength(3);
    expect(imgs[0]!.getAttribute("src")).toBe("/api/assets/asset-99/content?size=512");
    expect(imgs[0]!.getAttribute("loading")).toBe("lazy");
    expect(imgs[0]!.getAttribute("decoding")).toBe("async");
    expect(imgs[1]!.getAttribute("src")).toBe("data:image/png;base64,abc");
    expect(imgs[1]!.getAttribute("decoding")).toBe("async");
    expect(imgs[2]!.getAttribute("src")).toBe("https://cdn.example.test/ext.png");
    expect(imgs[2]!.getAttribute("decoding")).toBe("async");
  });
});

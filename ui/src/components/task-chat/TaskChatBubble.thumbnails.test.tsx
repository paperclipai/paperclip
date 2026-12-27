// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TaskChatBubble } from "./TaskChatBubble";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
  useLocation: () => ({ pathname: "/issues/ISS-1", search: "", hash: "", state: null }),
}));

vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useAgentChatRead", () => ({
  useAgentChatRead: () => () => undefined,
}));

vi.mock("@/components/coordinator/CoordinatorPresentation", () => ({
  useCoordinatorPresentation: () => false,
}));

vi.mock("@/components/EmailMessageCard", () => ({
  useEmailComment: () => null,
}));

describe("TaskChatBubble media preview thumbnails", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it("requests ?size=512 with lazy async decoding for local image grid previews while keeping lightbox full-res", async () => {
    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TaskChatBubble
              item={{
                kind: "message",
                id: "msg-1",
                author: "agent",
                authorName: "Builder",
                text: [
                  "![Shot 1](/api/attachments/att-1/content)",
                  "![Shot 2](/api/assets/asset-2/content)",
                  "![External](https://cdn.example.test/shot.png)",
                ].join("\n\n"),
                timestamp: "12:00 PM",
              }}
            />
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const mediaGrid = container.querySelector('[data-testid="task-chat-bubble-media"]');
    expect(mediaGrid).not.toBeNull();
    const imgs = Array.from(mediaGrid!.querySelectorAll("img"));
    expect(imgs).toHaveLength(3);

    expect(imgs[0]?.getAttribute("src")).toBe("/api/attachments/att-1/content?size=512");
    expect(imgs[0]?.getAttribute("loading")).toBe("lazy");
    expect(imgs[0]?.getAttribute("decoding")).toBe("async");

    expect(imgs[1]?.getAttribute("src")).toBe("/api/assets/asset-2/content?size=512");
    expect(imgs[1]?.getAttribute("loading")).toBe("lazy");
    expect(imgs[1]?.getAttribute("decoding")).toBe("async");

    expect(imgs[2]?.getAttribute("src")).toBe("https://cdn.example.test/shot.png");

    // Clicking the thumbnail opens the lightbox at ?size=1600 fit preview and keeps Zoom-in full-res.
    const openButton = mediaGrid!.querySelector<HTMLButtonElement>('button[aria-label="Open Shot 1"]');
    expect(openButton).not.toBeNull();
    await act(async () => {
      openButton!.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const lightboxImg = dialog!.querySelector<HTMLImageElement>('img[alt="Shot 1"]');
    expect(lightboxImg?.getAttribute("src")).toBe("/api/attachments/att-1/content?size=1600");
    const zoomInBtn = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
    expect(zoomInBtn).not.toBeNull();
    await act(async () => {
      zoomInBtn!.click();
    });
    expect(lightboxImg?.getAttribute("src")).toBe("/api/attachments/att-1/content");
  });

  it("orders bound image attachments chronologically (oldest first) when API returns newest-first", async () => {
    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TaskChatBubble
              item={{
                kind: "message",
                id: "comment-1",
                author: "human",
                authorName: "Alice",
                text: "Here are the screenshots",
                timestamp: "12:00 PM",
              }}
              attachments={[
                {
                  id: "att-3",
                  companyId: "co-1",
                  issueId: "iss-1",
                  issueCommentId: "comment-1",
                  assetId: "asset-3",
                  provider: "local",
                  objectKey: "k3",
                  contentType: "image/png",
                  byteSize: 100,
                  sha256: "s3",
                  originalFilename: "03-third.png",
                  createdByAgentId: null,
                  createdByUserId: "u-1",
                  createdAt: new Date("2026-12-26T20:22:18.000Z"),
                  updatedAt: new Date("2026-12-26T20:22:18.000Z"),
                  contentPath: "/api/attachments/att-3/content",
                },
                {
                  id: "att-2",
                  companyId: "co-1",
                  issueId: "iss-1",
                  issueCommentId: "comment-1",
                  assetId: "asset-2",
                  provider: "local",
                  objectKey: "k2",
                  contentType: "image/png",
                  byteSize: 100,
                  sha256: "s2",
                  originalFilename: "02-second.png",
                  createdByAgentId: null,
                  createdByUserId: "u-1",
                  createdAt: new Date("2026-12-26T20:22:16.000Z"),
                  updatedAt: new Date("2026-12-26T20:22:16.000Z"),
                  contentPath: "/api/attachments/att-2/content",
                },
                {
                  id: "att-1",
                  companyId: "co-1",
                  issueId: "iss-1",
                  issueCommentId: "comment-1",
                  assetId: "asset-1",
                  provider: "local",
                  objectKey: "k1",
                  contentType: "image/png",
                  byteSize: 100,
                  sha256: "s1",
                  originalFilename: "01-first.png",
                  createdByAgentId: null,
                  createdByUserId: "u-1",
                  createdAt: new Date("2026-12-26T20:22:15.000Z"),
                  updatedAt: new Date("2026-12-26T20:22:15.000Z"),
                  contentPath: "/api/attachments/att-1/content",
                },
              ]}
            />
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const mediaGrid = container.querySelector('[data-testid="task-chat-bubble-media"]');
    expect(mediaGrid).not.toBeNull();
    const alts = Array.from(mediaGrid!.querySelectorAll("img")).map((img) => img.getAttribute("alt"));
    expect(alts).toEqual(["01-first.png", "02-second.png", "03-third.png"]);
  });
});

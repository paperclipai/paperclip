// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import { TaskChatBubble } from "./TaskChatBubble";
import { TaskChatRunnerReply } from "./TaskChatRunnerTurn";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
  useLocation: () => ({ pathname: "/issues/ISS-1", search: "", hash: "", state: null }),
}));

let mockArtifactsV1Enabled = false;

vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: mockArtifactsV1Enabled }),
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
    mockArtifactsV1Enabled = false;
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

  it("renders extensionless cross-task image links as thumbnail gallery using item.referencedAttachments while keeping non-images as file cards", async () => {
    const darkId = "2db7d97b-23ba-4015-a714-ef6881bc9926";
    const lightId = "659dd6a3-3995-475e-806b-0f08bb3b0b68";
    const logId = "77777777-7777-4777-8777-777777777777";
    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TaskChatBubble
              item={{
                kind: "message",
                id: "msg-cross-task",
                author: "agent",
                authorName: "Mayer",
                text: `Here are the screenshots ([dark mode](/api/attachments/${darkId}/content), [light mode](/api/attachments/${lightId}/content)) and the [\`build log\`](/api/attachments/${logId}/content).`,
                timestamp: "12:05 PM",
                referencedAttachments: [
                  {
                    id: darkId,
                    contentType: "image/png",
                    byteSize: 4096,
                    originalFilename: "dark-mode.png",
                    contentPath: `/api/attachments/${darkId}/content`,
                    openPath: `/api/attachments/${darkId}/content`,
                    downloadPath: `/api/attachments/${darkId}/content?download=1`,
                  },
                  {
                    id: lightId,
                    contentType: "image/png",
                    byteSize: 4096,
                    originalFilename: "light-mode.png",
                    contentPath: `/api/attachments/${lightId}/content`,
                    openPath: `/api/attachments/${lightId}/content`,
                    downloadPath: `/api/attachments/${lightId}/content?download=1`,
                  },
                  {
                    id: logId,
                    contentType: "text/plain",
                    byteSize: 512,
                    originalFilename: null,
                    contentPath: `/api/attachments/${logId}/content`,
                    openPath: `/api/attachments/${logId}/content`,
                    downloadPath: `/api/attachments/${logId}/content?download=1`,
                  },
                ],
              }}
              attachments={[]}
            />
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const mediaGrid = container.querySelector('[data-testid="task-chat-bubble-media"]');
    expect(mediaGrid).not.toBeNull();
    const imgs = Array.from(mediaGrid!.querySelectorAll("img"));
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute("src")).toBe(`/api/attachments/${darkId}/content?size=512`);
    expect(imgs[1]?.getAttribute("src")).toBe(`/api/attachments/${lightId}/content?size=512`);

    const fileGroup = container.querySelector('[data-testid="task-chat-bubble-attachments"]');
    expect(fileGroup).not.toBeNull();
    expect(fileGroup!.textContent).toContain("build log");
    expect(fileGroup!.textContent).not.toContain("`build log`");
    expect(fileGroup!.textContent).not.toContain("dark mode");
    expect(fileGroup!.textContent).not.toContain("light mode");
  });

  it("threads attachments through TaskChatRunnerReply so runner final responses render linked images as thumbnails", async () => {
    const imgId = "11111111-1111-4111-8111-111111111111";
    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TaskChatRunnerReply
              item={{
                kind: "message",
                id: "runner-final-1",
                author: "agent",
                authorName: "Builder",
                text: `Preview: [dark mode](/api/attachments/${imgId}/content)`,
                timestamp: "12:10 PM",
              }}
              attachments={[
                {
                  id: imgId,
                  companyId: "co-1",
                  issueId: "iss-1",
                  issueCommentId: null,
                  assetId: "asset-1",
                  provider: "local",
                  objectKey: "k1",
                  contentType: "image/png",
                  byteSize: 2048,
                  sha256: "s1",
                  originalFilename: "dark-mode.png",
                  createdByAgentId: "agent-1",
                  createdByUserId: null,
                  createdAt: new Date("2026-12-26T20:22:15.000Z"),
                  updatedAt: new Date("2026-12-26T20:22:15.000Z"),
                  contentPath: `/api/attachments/${imgId}/content`,
                },
              ]}
            />
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const mediaGrid = container.querySelector('[data-testid="task-chat-bubble-media"]');
    expect(mediaGrid).not.toBeNull();
    const img = mediaGrid!.querySelector("img");
    expect(img?.getAttribute("src")).toBe(`/api/attachments/${imgId}/content?size=512`);
    expect(container.querySelector('[data-testid="task-chat-bubble-attachments"]')).toBeNull();
  });

  it("renders extensionless linked record videos and images as typed Artifacts V1 thumbnails and opens the multi-item gallery on click", async () => {
    mockArtifactsV1Enabled = true;
    const v1Id = "a1b2c3d4-1111-4111-8111-abcdef123456";
    const v2Id = "22222222-2222-4222-8222-222222222222";
    const v3Id = "33333333-3333-4333-8333-333333333333";
    const pngId = "44444444-4444-4444-8444-444444444444";

    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TaskChatBubble
              item={{
                kind: "message",
                id: "msg-record-media",
                author: "agent",
                authorName: "Mayer",
                text: [
                  "Here are the social clips and keyframe sheet:",
                  `- [Variation 1 — Mental-Model First (MP4)](/api/assets/${v1Id.toUpperCase()}/content)`,
                  `- [Variation 2 — Workflow Engine (MP4)](/api/assets/${v2Id}/content)`,
                  `- [Variation 3 — Problem -> Superpower Contrast (MP4)](/api/assets/${v3Id}/content)`,
                  `- [Keyframe comparison sheet (PNG)](/api/assets/${pngId}/content?size=512)`,
                ].join("\n"),
                timestamp: "12:15 PM",
                referencedAttachments: [
                  {
                    id: v1Id,
                    contentType: "video/mp4",
                    byteSize: 4_200_000,
                    originalFilename: "variation-1.mp4",
                    contentPath: `/api/assets/${v1Id}/content`,
                    openPath: `/api/assets/${v1Id}/content`,
                    downloadPath: `/api/assets/${v1Id}/content?download=1`,
                  },
                  {
                    id: v2Id,
                    contentType: "video/mp4",
                    byteSize: 4_300_000,
                    originalFilename: "variation-2.mp4",
                    contentPath: `/api/assets/${v2Id}/content`,
                    openPath: `/api/assets/${v2Id}/content`,
                    downloadPath: `/api/assets/${v2Id}/content?download=1`,
                  },
                  {
                    id: v3Id,
                    contentType: "video/mp4",
                    byteSize: 4_400_000,
                    originalFilename: "variation-3.mp4",
                    contentPath: `/api/assets/${v3Id}/content`,
                    openPath: `/api/assets/${v3Id}/content`,
                    downloadPath: `/api/assets/${v3Id}/content?download=1`,
                  },
                  {
                    id: pngId,
                    contentType: "image/png",
                    byteSize: 320_000,
                    originalFilename: "keyframe-sheet.png",
                    contentPath: `/api/assets/${pngId}/content`,
                    openPath: `/api/assets/${pngId}/content`,
                    downloadPath: `/api/assets/${pngId}/content?download=1`,
                  },
                ],
              }}
              attachments={[]}
            />
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const v1Strip = container.querySelector('[data-testid="task-chat-bubble-artifacts-v1"]');
    expect(v1Strip).not.toBeNull();

    // All 4 cards render as buttons (gallery triggers), never bare external file links.
    const rowButtons = Array.from(v1Strip!.querySelectorAll<HTMLButtonElement>('button[data-testid="artifact-v1-row-open"]'));
    expect(rowButtons).toHaveLength(4);
    expect(v1Strip!.querySelectorAll('a[data-testid="artifact-v1-row-open"]')).toHaveLength(0);

    // 1 image thumbnail (?size=96) and 3 video thumbnails.
    const thumbImg = v1Strip!.querySelector<HTMLImageElement>('img[src*="/api/assets/"]');
    expect(thumbImg?.getAttribute("src")).toBe(`/api/assets/${pngId}/content?size=96`);
    const thumbVideos = Array.from(v1Strip!.querySelectorAll("video"));
    expect(thumbVideos).toHaveLength(3);

    // Clicking the PNG (whose markdown link had ?size=512) opens the full 4-item gallery, not a 1-item fallback.
    await act(async () => {
      rowButtons[0]!.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector<HTMLImageElement>('img[alt="keyframe-sheet.png"]')?.getAttribute("src")).toBe(
      `/api/assets/${pngId}/content?size=1600`,
    );

    // Navigating next reaches the first MP4 video with playback controls.
    const nextButton = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Next"]');
    expect(nextButton).not.toBeNull();
    await act(async () => {
      nextButton!.click();
    });
    const galleryVideo = dialog!.querySelector<HTMLVideoElement>("video");
    expect(galleryVideo).not.toBeNull();
    expect(galleryVideo?.getAttribute("src")).toBe(`/api/assets/${v1Id}/content`);
  });

  it("opens linked record text assets via their direct URL instead of calling openText, while task text attachments still open in the text panel", async () => {
    mockArtifactsV1Enabled = true;
    const assetTextId = "abcdef12-1111-4111-8111-1234567890ab";
    const taskTextId = "fedcba98-2222-4222-8222-0987654321fe";
    const openText = vi.fn();

    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TextAttachmentContext.Provider value={openText}>
              <TaskChatBubble
                item={{
                  kind: "message",
                  id: "msg-text-asset",
                  author: "agent",
                  authorName: "Mayer",
                  text: [
                    `- [Campaign brief](/api/assets/${assetTextId}/content)`,
                    `- [Task notes](/api/attachments/${taskTextId}/content)`,
                  ].join("\n"),
                  timestamp: "12:16 PM",
                  referencedAttachments: [
                    {
                      id: assetTextId,
                      contentType: "text/markdown",
                      byteSize: 1024,
                      originalFilename: "campaign-brief.md",
                      contentPath: `/api/assets/${assetTextId}/content`,
                      openPath: `/api/assets/${assetTextId}/content`,
                      downloadPath: `/api/assets/${assetTextId}/content?download=1`,
                    },
                  ],
                }}
                attachments={[
                  {
                    id: taskTextId,
                    companyId: "company-1",
                    issueId: "issue-1",
                    issueCommentId: null,
                    assetId: "asset-task-notes",
                    provider: "local_disk",
                    objectKey: "company-1/issues/issue-1/task-notes.md",
                    contentType: "text/markdown",
                    byteSize: 512,
                    sha256: "b".repeat(64),
                    originalFilename: "task-notes.md",
                    createdByAgentId: null,
                    createdByUserId: "user-1",
                    createdAt: new Date("2026-12-30T12:00:00Z"),
                    updatedAt: new Date("2026-12-30T12:00:00Z"),
                    contentPath: `/api/attachments/${taskTextId}/content`,
                    openPath: `/api/attachments/${taskTextId}/content`,
                    downloadPath: `/api/attachments/${taskTextId}/content?download=1`,
                  },
                ]}
              />
            </TextAttachmentContext.Provider>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const v1Strip = container.querySelector('[data-testid="task-chat-bubble-artifacts-v1"]');
    expect(v1Strip).not.toBeNull();
    const links = Array.from(v1Strip!.querySelectorAll<HTMLAnchorElement>('a[data-testid="artifact-v1-row-open"]'));
    expect(links).toHaveLength(2);

    const assetLink = links.find((link) => link.getAttribute("href") === `/api/assets/${assetTextId}/content`);
    const taskLink = links.find((link) => link.getAttribute("href") === `/api/attachments/${taskTextId}/content`);
    expect(assetLink).toBeDefined();
    expect(taskLink).toBeDefined();

    await act(async () => {
      assetLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(openText).not.toHaveBeenCalled();

    await act(async () => {
      taskLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(openText).toHaveBeenCalledTimes(1);
    expect(openText).toHaveBeenCalledWith(taskTextId, "task-notes.md");
  });
});

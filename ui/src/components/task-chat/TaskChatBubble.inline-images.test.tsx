// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TaskChatBubble } from "./TaskChatBubble";
import { RunFileCardsContext } from "./RunFileCardsContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
  useLocation: () => ({ pathname: "/issues/ISS-1", search: "", hash: "", state: null }),
}));

vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: true }),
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

describe("TaskChatBubble inline images between text", () => {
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

  it("keeps standalone images inline between text paragraphs in exact document order", async () => {
    const body = [
      "Here is the before screenshot:",
      "",
      "![before.png](/api/attachments/att-1/content)",
      "",
      "Notice the layout shift above. After the fix:",
      "",
      "![after.png](/api/attachments/att-2/content)",
      "",
      "Everything is aligned now.",
    ].join("\n");

    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <RunFileCardsContext.Provider value={new Map([["att-1", "run-1"], ["att-2", "run-1"]])}>
              <TaskChatBubble
                item={{
                  kind: "message",
                  id: "msg-inline-1",
                  author: "agent",
                  authorName: "Claude",
                  sourceRunId: "run-1",
                  text: body,
                  timestamp: "12:00 PM",
                }}
              />
            </RunFileCardsContext.Provider>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const bubble = container.querySelector('[data-testid="task-chat-agent-bubble"]');
    expect(bubble).not.toBeNull();
    const inlineImages = Array.from(bubble!.querySelectorAll<HTMLImageElement>('img[data-markdown-image="true"]'));
    expect(inlineImages).toHaveLength(2);
    expect(inlineImages[0]?.getAttribute("alt")).toBe("before.png");
    expect(inlineImages[1]?.getAttribute("alt")).toBe("after.png");
    expect(inlineImages[0]?.getAttribute("src")).toBe("/api/attachments/att-1/content?size=1024");
    expect(inlineImages[1]?.getAttribute("src")).toBe("/api/attachments/att-2/content?size=1024");

    // Verify DOM order: "before screenshot" -> img[0] -> "layout shift" -> img[1] -> "aligned now".
    const paragraphs = Array.from(bubble!.querySelectorAll("p"));
    expect(paragraphs.length).toBeGreaterThanOrEqual(5);
    const html = bubble!.innerHTML;
    const beforePos = html.indexOf("Here is the before screenshot:");
    const img1Pos = html.indexOf('alt="before.png"');
    const midPos = html.indexOf("Notice the layout shift above.");
    const img2Pos = html.indexOf('alt="after.png"');
    const endPos = html.indexOf("Everything is aligned now.");
    expect(img1Pos).toBeGreaterThan(beforePos);
    expect(midPos).toBeGreaterThan(img1Pos);
    expect(img2Pos).toBeGreaterThan(midPos);
    expect(endPos).toBeGreaterThan(img2Pos);

    // Inline images must not be duplicated into the footer artifact row.
    expect(container.querySelector('[data-testid="task-chat-bubble-artifacts-v1"]')).toBeNull();

    // Clicking the first inline image opens the lightbox containing both inline images in order.
    await act(async () => {
      inlineImages[0]!.click();
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const lightboxImg = dialog!.querySelector<HTMLImageElement>('img[alt="before.png"]');
    expect(lightboxImg?.getAttribute("src")).toBe("/api/attachments/att-1/content?size=1600");
  });

  it("keeps all images inline when an agent message interleaves images and ends with a paired image", async () => {
    const body = [
      "Step 1 result:",
      "",
      "![step-1.png](/api/attachments/att-1/content)",
      "",
      "Step 2 result:",
      "",
      "![step-2.png](/api/attachments/att-2/content)",
    ].join("\n");

    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TaskChatBubble
              item={{
                kind: "message",
                id: "msg-inline-2",
                author: "agent",
                authorName: "Claude",
                text: body,
                timestamp: "12:01 PM",
              }}
            />
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const bubble = container.querySelector('[data-testid="task-chat-agent-bubble"]');
    const inlineImages = Array.from(bubble!.querySelectorAll<HTMLImageElement>('img[data-markdown-image="true"]'));
    expect(inlineImages).toHaveLength(2);
    expect(inlineImages[0]?.getAttribute("alt")).toBe("step-1.png");
    expect(inlineImages[1]?.getAttribute("alt")).toBe("step-2.png");
    expect(container.querySelector('[data-testid="task-chat-bubble-artifacts-v1"]')).toBeNull();
  });

  it("still promotes trailing-only human composer image embeds to the footer row", async () => {
    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TaskChatBubble
              item={{
                kind: "message",
                id: "msg-human-tail",
                author: "human",
                isCurrentUser: true,
                text: "Check this screenshot\n\n![shot.png](/api/attachments/att-9/content)",
                timestamp: "12:02 PM",
              }}
            />
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const bubble = container.querySelector('[data-testid="task-chat-human-bubble"]');
    expect(bubble!.querySelector('img[data-markdown-image="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-bubble-artifacts-v1"]')).not.toBeNull();
  });

  it("caps inline image height and groups consecutive images into responsive rows while preserving gallery clicks", async () => {
    const body = [
      "Before screenshots:",
      "",
      "![before-1.png](/api/attachments/att-1/content) ![before-2.png](/api/attachments/att-2/content)",
      "",
      "After screenshots:",
      "",
      "![after-1.png](/api/attachments/att-3/content)",
      "",
      "![after-2.png](/api/attachments/att-4/content)",
      "![after-3.png](/api/attachments/att-5/content)",
      "",
      "All checks pass.",
    ].join("\n");

    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TaskChatBubble
              item={{
                kind: "message",
                id: "msg-inline-rows",
                author: "agent",
                authorName: "Claude",
                text: body,
                timestamp: "12:03 PM",
              }}
            />
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const bubble = container.querySelector('[data-testid="task-chat-agent-bubble"]');
    expect(bubble).not.toBeNull();
    expect(bubble!.querySelector(".paperclip-markdown-thread-images")).not.toBeNull();

    const rows = Array.from(bubble!.querySelectorAll<HTMLElement>('[data-markdown-image-row="true"]'));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.getAttribute("data-image-count")).toBe("2");
    expect(rows[1]?.getAttribute("data-image-count")).toBe("3");

    const row1Imgs = Array.from(rows[0]!.querySelectorAll<HTMLImageElement>('img[data-markdown-image="true"]'));
    const row2Imgs = Array.from(rows[1]!.querySelectorAll<HTMLImageElement>('img[data-markdown-image="true"]'));
    expect(row1Imgs.map((img) => img.getAttribute("alt"))).toEqual(["before-1.png", "before-2.png"]);
    expect(row2Imgs.map((img) => img.getAttribute("alt"))).toEqual(["after-1.png", "after-2.png", "after-3.png"]);
    expect(rows[1]!.querySelector("br")).toBeNull();

    // Clicking an image inside the second row opens the lightbox at that image.
    await act(async () => {
      row2Imgs[1]!.click();
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const lightboxImg = dialog!.querySelector<HTMLImageElement>('img[alt="after-2.png"]');
    expect(lightboxImg?.getAttribute("src")).toBe("/api/attachments/att-4/content?size=1600");
  });
});

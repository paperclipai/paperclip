// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskChatItem } from "../task-chat/task-chat-model";
import { ChatShareExcerpt } from "./ChatShareExcerpt";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/components/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children, resolveImageSrc }: { children: string; resolveImageSrc?: (src: string) => string | null }) => (
    <div data-markdown data-image-src={resolveImageSrc?.("/api/attachments/a1/content") ?? "unsized"}>{children}</div>
  ),
}));

const ITEMS: TaskChatItem[] = [
  { id: "m1", kind: "message", author: "agent", authorName: "Designer", text: "![Mock](/api/attachments/a1/content)" },
];

describe("chat share excerpt", () => {
  let container: HTMLDivElement | undefined;
  let root: ReturnType<typeof createRoot> | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
  });

  it("asks for images at the size of the preview, not the full file", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<ChatShareExcerpt rows={ITEMS} picked={ITEMS} />); });

    expect(container.querySelector("[data-markdown]")?.getAttribute("data-image-src")).toBe("/api/attachments/a1/content?size=512");
  });
});

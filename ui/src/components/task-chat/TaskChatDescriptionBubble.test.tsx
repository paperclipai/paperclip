// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import * as clipboard from "@/lib/clipboard";
import { TaskChatDescriptionBubble } from "./TaskChatDescriptionBubble";

vi.mock("../coordinator/CoordinatorPresentation", () => ({
  useCoordinatorPresentation: () => false,
}));

vi.mock("../AgentAvatar", () => ({
  AgentAvatar: ({ name }: { name?: string }) => <span data-testid="agent-avatar">{name}</span>,
}));

vi.mock("@/components/InlineEditor", () => ({
  InlineEditor: () => <div data-testid="mock-inline-editor" />,
}));

vi.mock("@/components/FoldCurtain", () => ({
  FoldCurtain: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({
    children,
    onImageClick,
  }: {
    children: React.ReactNode;
    onImageClick?: (src: string, image: HTMLImageElement) => void;
  }) => (
    <div className="paperclip-markdown">
      {children}
      {onImageClick ? (
        <img
          src="/api/attachments/desc-1/content"
          alt="Description screenshot"
          data-testid="mock-description-image"
          onClick={(event) => onImageClick("/api/attachments/desc-1/content", event.currentTarget)}
        />
      ) : null}
    </div>
  ),
}));

vi.mock("@/components/ImageGalleryModal", () => ({
  ImageGalleryModal: ({
    items,
    initialIndex,
    open,
  }: {
    items: Array<{ contentPath: string; originalFilename: string | null }>;
    initialIndex: number;
    open: boolean;
  }) =>
    open ? (
      <div
        data-testid="mock-image-gallery-modal"
        data-src={items[initialIndex]?.contentPath ?? ""}
        data-count={String(items.length)}
      />
    ) : null,
}));

vi.mock("@/components/SchemaBlockCard", () => ({
  StandaloneSchemaBlockList: () => null,
}));

describe("TaskChatDescriptionBubble", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function renderBubble(props: React.ComponentProps<typeof TaskChatDescriptionBubble>) {
    act(() => {
      root.render(
        <ThemeProvider>
          <TaskChatDescriptionBubble {...props} />
        </ThemeProvider>,
      );
    });
  }

  it("renders a hover-revealed copy button next to the timestamp on human initial messages and copies the original description", async () => {
    const copySpy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);
    const originalMessage = "Find every possible edge case in the auth flow.\n\nKeep notes along the way.";

    renderBubble({
      brief: {
        description: originalMessage,
        author: "human",
        createdAt: "2026-12-23T13:00:00.000Z",
        onSave: () => {},
      },
    });

    const bubble = container.querySelector('[data-testid="task-chat-description-bubble"]');
    expect(bubble).not.toBeNull();
    expect(bubble?.className).toContain("group/brief");

    const copyButton = bubble?.querySelector<HTMLButtonElement>('button[aria-label="Copy message"]');
    expect(copyButton).not.toBeNull();

    const hoverWrapper = copyButton?.closest('[data-testid="task-chat-bubble-actions"]')?.parentElement;
    expect(hoverWrapper?.className).toContain("sm:opacity-0");
    expect(hoverWrapper?.className).toContain("sm:group-hover/brief:opacity-100");
    expect(hoverWrapper?.className).toContain("sm:group-focus-within/brief:opacity-100");
    expect(hoverWrapper?.className).toContain("pointer-coarse:opacity-100");

    await act(async () => {
      copyButton!.click();
    });

    expect(copySpy).toHaveBeenCalledExactlyOnceWith(originalMessage);
  });

  it("still renders the copy button on human initial messages without a timestamp", async () => {
    const copySpy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);

    renderBubble({
      brief: {
        description: "Initial prompt without timestamp",
        author: "human",
        onSave: () => {},
      },
    });

    const copyButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="task-chat-description-bubble"] button[aria-label="Copy message"]',
    );
    expect(copyButton).not.toBeNull();

    await act(async () => {
      copyButton!.click();
    });

    expect(copySpy).toHaveBeenCalledExactlyOnceWith("Initial prompt without timestamp");
  });

  it("omits the copy button when a human initial message has no text description (schema blocks only)", () => {
    renderBubble({
      brief: {
        description: "   ",
        author: "human",
        createdAt: "2026-12-23T13:00:00.000Z",
        schemaBlocks: [{ schema: "test.block", version: 1, data: {} }],
        onSave: () => {},
      },
    });

    const copyButton = container.querySelector('button[aria-label="Copy message"]');
    expect(copyButton).toBeNull();
  });

  it("keeps agent-authored initial descriptions with their edit button and without the human hover copy toolbar", () => {
    renderBubble({
      brief: {
        description: "Agent-created task brief",
        author: "agent",
        authorName: "Planner",
        createdAt: "2026-12-23T13:00:00.000Z",
        onSave: () => {},
      },
    });

    expect(container.querySelector('[data-testid="task-chat-description-edit"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Copy message"]')).toBeNull();
  });

  it("opens the image gallery lightbox when an inline description image is clicked", async () => {
    renderBubble({
      brief: {
        description: "![Description screenshot](/api/attachments/desc-1/content)",
        author: "agent",
        authorName: "Planner",
        createdAt: "2026-12-23T13:00:00.000Z",
        onSave: () => {},
      },
    });

    const image = container.querySelector<HTMLImageElement>('[data-testid="mock-description-image"]');
    expect(image).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-image-gallery-modal"]')).toBeNull();

    await act(async () => {
      image!.click();
    });

    const modal = container.querySelector('[data-testid="mock-image-gallery-modal"]');
    expect(modal).not.toBeNull();
    expect(modal?.getAttribute("data-src")).toBe("/api/attachments/desc-1/content");
    expect(modal?.getAttribute("data-count")).toBe("1");
  });
});

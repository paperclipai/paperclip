// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import * as clipboard from "@/lib/clipboard";
import type { IssueAttachment } from "@paperclipai/shared";
import { TaskChatDescriptionBubble } from "./TaskChatDescriptionBubble";

const artifactsFlag = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: artifactsFlag.enabled, loaded: true }),
}));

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
  MarkdownBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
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
    artifactsFlag.enabled = false;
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

  it("shows thumbnails for images and chips for other files sent with a human first message", () => {
    renderBubble({
      brief: {
        description: "Here is the screen I mean",
        author: "human",
        createdAt: "2026-01-05T10:00:00.000Z",
        onSave: () => {},
        attachments: [
          firstMessageAttachment("shot", "image/png", "screen.png"),
          firstMessageAttachment("log", "text/plain", "server.log"),
        ],
      },
    });

    const media = container.querySelector('[data-testid="task-chat-bubble-media"]');
    expect(media).not.toBeNull();
    const img = media!.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/api/attachments/shot/content?size=512");
    expect(img?.getAttribute("alt")).toBe("screen.png");
    const chips = container.querySelector('[data-testid="task-chat-bubble-attachments"]');
    expect(chips?.textContent).toContain("server.log");
  });

  it("lists first-message files as artifact rows under the footer when Artifacts V1 is on", () => {
    artifactsFlag.enabled = true;
    renderBubble({
      brief: {
        description: "Here is the screen I mean",
        author: "human",
        createdAt: "2026-01-05T10:00:00.000Z",
        onSave: () => {},
        attachments: [firstMessageAttachment("shot", "image/png", "screen.png")],
      },
    });

    expect(container.querySelector('[data-testid="task-chat-bubble-media"]')).toBeNull();
    const rows = container.querySelector('[data-testid="task-chat-bubble-artifacts-v1"]');
    expect(rows).not.toBeNull();
    expect(rows!.textContent).toContain("screen.png");
  });

  it("shows files without a text bubble when the first message is only files", () => {
    renderBubble({
      brief: {
        description: "",
        author: "human",
        createdAt: "2026-01-05T10:00:00.000Z",
        onSave: () => {},
        attachments: [firstMessageAttachment("shot", "image/png", "screen.png")],
      },
    });

    expect(container.querySelector('[data-testid="task-chat-bubble-media"] img')).not.toBeNull();
    // The sender can still add text to a files-only first message.
    expect(container.querySelector('[data-testid="task-chat-description-ghost"]')).not.toBeNull();
    expect(container.querySelector(".bg-\\(--liveness-blue\\)")).toBeNull();
  });
});

function firstMessageAttachment(id: string, contentType: string, originalFilename: string): IssueAttachment {
  return {
    id,
    companyId: "company-1",
    issueId: "issue-1",
    issueCommentId: null,
    issueLevel: true,
    assetId: `asset-${id}`,
    provider: "local",
    objectKey: `key-${id}`,
    contentType,
    byteSize: 2048,
    sha256: "0".repeat(64),
    originalFilename,
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: new Date("2026-01-05T10:00:02.000Z"),
    updatedAt: new Date("2026-01-05T10:00:02.000Z"),
    contentPath: `/api/attachments/${id}/content`,
    openPath: `/api/attachments/${id}/content`,
  };
}

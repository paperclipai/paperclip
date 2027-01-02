// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TaskChatBubble } from "./TaskChatBubble";
import { TaskChatBubbleActions } from "./TaskChatBubbleActions";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
  useLocation: () => ({ pathname: "/PAP/chats/mayer", search: "", hash: "", state: null }),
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

describe("TaskChatBubble hover-revealed right-aligned footer", () => {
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

  function renderBubble(node: React.ReactNode) {
    act(() => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>{node}</ThemeProvider>
        </QueryClientProvider>,
      );
    });
  }

  it("places agent message timestamp next to action tools on the right and hides both until hover/focus/open", () => {
    renderBubble(
      <TaskChatBubble
        item={{
          kind: "message",
          id: "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77",
          author: "agent",
          authorName: "Mayer",
          text: "Here is the update.",
          timestamp: "1h ago",
        }}
        actions={
          <TaskChatBubbleActions
            copyText="Here is the update."
            message={{ id: "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77", text: "Here is the update.", authorName: "Mayer" }}
            fastResponse
          />
        }
      />,
    );

    const row = container.querySelector('[data-conversation-message="agent"]');
    expect(row?.className).toContain("group/message");

    const footer = container.querySelector('[data-testid="task-chat-bubble-footer"]');
    expect(footer).not.toBeNull();
    expect(footer?.className).toContain("justify-end");
    expect(footer?.className).not.toContain("justify-between");
    expect(footer?.className).toContain("min-h-7");
    expect(footer?.className).toContain("opacity-0");
    expect(footer?.className).toContain("group-hover/message:opacity-100");
    expect(footer?.className).toContain("group-focus-within/message:opacity-100");
    expect(footer?.className).toContain("has-[[data-state=open]]:opacity-100");
    expect(footer?.className).toContain("pointer-coarse:opacity-100");

    const children = Array.from(footer?.children ?? []);
    expect(children).toHaveLength(2);
    expect(children[0]?.textContent).toBe("1h ago");
    expect(children[1]?.getAttribute("data-testid")).toBe("task-chat-bubble-actions");
    expect(children[1]?.querySelector('[data-testid="task-chat-copy-link"]')).not.toBeNull();
  });

  it("places own-message timestamp next to action tools on the right and hides both until hover/focus/open", () => {
    renderBubble(
      <TaskChatBubble
        item={{
          kind: "message",
          id: "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a78",
          author: "human",
          isCurrentUser: true,
          text: "Can you check that?",
          timestamp: "2m ago",
        }}
      />,
    );

    const row = container.querySelector('[data-conversation-message="human"]');
    expect(row?.className).toContain("group/message");

    const footer = container.querySelector('[data-testid="task-chat-bubble-footer"]');
    expect(footer).not.toBeNull();
    expect(footer?.className).toContain("justify-end");
    expect(footer?.className).toContain("min-h-7");
    expect(footer?.className).toContain("opacity-0");
    expect(footer?.className).toContain("group-hover/message:opacity-100");
    expect(footer?.className).toContain("group-focus-within/message:opacity-100");
    expect(footer?.className).toContain("has-[[data-state=open]]:opacity-100");
    expect(footer?.className).toContain("pointer-coarse:opacity-100");

    const children = Array.from(footer?.children ?? []);
    expect(children[0]?.textContent).toBe("2m ago");
    expect(children[1]?.querySelector('[data-testid="task-chat-bubble-actions"]')).not.toBeNull();
    expect(children[1]?.querySelector('[data-testid="task-chat-copy-link"]')).not.toBeNull();
  });

  it("right-aligns and hover-reveals actionless message timestamps while keeping optimistic status always visible", () => {
    renderBubble(
      <>
        <TaskChatBubble
          item={{
            kind: "message",
            id: "msg-other-human",
            author: "human",
            isCurrentUser: false,
            authorName: "Alex",
            text: "Sounds good.",
            timestamp: "5m ago",
          }}
        />
        <TaskChatBubble
          item={{
            kind: "message",
            id: "msg-sending",
            author: "human",
            isCurrentUser: true,
            text: "Sending now",
            optimistic: "pending",
          }}
        />
      </>,
    );

    const footers = container.querySelectorAll('[data-testid="task-chat-bubble-footer"]');
    expect(footers).toHaveLength(1);
    expect(footers[0]?.className).toContain("justify-end");
    expect(footers[0]?.className).toContain("opacity-0");
    expect(footers[0]?.className).toContain("group-focus-within/message:opacity-100");
    expect(footers[0]?.textContent).toBe("5m ago");
    const timestampSpan = footers[0]?.querySelector("span");
    expect(timestampSpan?.getAttribute("tabindex")).toBe("0");

    const sendingRow = container.querySelectorAll('[data-conversation-message="human"]')[1];
    expect(sendingRow?.textContent).toContain("Sending…");
    expect(sendingRow?.querySelector('[data-testid="task-chat-bubble-footer"]')).toBeNull();
  });
});

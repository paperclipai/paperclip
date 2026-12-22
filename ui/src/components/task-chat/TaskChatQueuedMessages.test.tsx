// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appearanceForPalette } from "@paperclipai/shared";
import type { IssueQueuedCommentEntry, IssueQueuedCommentQueue } from "@paperclipai/shared";
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  TaskChatQueuedMessages,
  resolveQueuedMessageSender,
} from "./TaskChatQueuedMessages";

vi.mock("@/context/CompanyContext", async importOriginal => ({
  ...await importOriginal<typeof import("@/context/CompanyContext")>(),
  useCompany: () => ({ selectedCompany: null }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  window.matchMedia = () => ({
    matches: false,
    media: "",
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

function makeEntry(
  overrides: Partial<IssueQueuedCommentEntry["comment"]> & { id: string; body: string },
  entryOverrides: Partial<Omit<IssueQueuedCommentEntry, "comment">> = {},
): IssueQueuedCommentEntry {
  return {
    comment: {
      companyId: "company-1",
      issueId: "issue-1",
      authorType: overrides.authorAgentId ? "agent" : "user",
      authorAgentId: null,
      authorUserId: null,
      presentation: null,
      metadata: null,
      createdAt: new Date("2026-12-08T12:00:00Z"),
      updatedAt: new Date("2026-12-08T12:00:00Z"),
      ...overrides,
    },
    position: 0,
    canEdit: false,
    canDiscard: true,
    ...entryOverrides,
  };
}

function makeQueue(entries: IssueQueuedCommentEntry[], overrides: Partial<IssueQueuedCommentQueue> = {}): IssueQueuedCommentQueue {
  return {
    issueId: "issue-1",
    queueId: "queue-1",
    state: "deferred",
    targetRunId: "run-1",
    revision: "rev-1",
    protocol: "paperclip_runner_v1",
    steeringDisposition: "unsupported",
    entries: entries.map((entry, position) => ({ ...entry, position })),
    ...overrides,
  };
}

describe("resolveQueuedMessageSender", () => {
  const agentMap = new Map([
    ["agent-pr", { id: "agent-pr", name: "PR Follow-up" }],
  ]);
  const userProfileMap = new Map([
    ["user-me", { label: "Alex Rivera", image: "/api/assets/me/content" }],
    ["user-other", { label: "Dana Park", image: "/api/assets/dana/content" }],
    ["user-external", { label: "Sam Lee", image: "https://example.com/sam.png" }],
  ]);
  const userLabelMap = new Map([
    ["user-label-only", "Morgan Blake"],
  ]);

  it("omits sender for the viewer's own message", () => {
    const entry = makeEntry({ id: "c-own", body: "My follow-up", authorUserId: "user-me" });
    expect(
      resolveQueuedMessageSender({
        entry,
        currentUserId: "user-me",
        agentMap,
        userLabelMap,
        userProfileMap,
      }),
    ).toBeNull();
  });

  it("omits sender for a plain human message when currentUserId is unavailable", () => {
    const entry = makeEntry({ id: "c-human", body: "Pending session", authorUserId: "user-me" });
    expect(
      resolveQueuedMessageSender({
        entry,
        currentUserId: null,
        agentMap,
        userLabelMap,
        userProfileMap,
      }),
    ).toBeNull();
  });

  it("resolves an agent sender even when currentUserId is null", () => {
    const entry = makeEntry({
      id: "c-agent",
      body: "GitHub confirms PR #24216 merged into master.",
      authorType: "agent",
      authorAgentId: "agent-pr",
    });
    expect(
      resolveQueuedMessageSender({
        entry,
        currentUserId: null,
        agentMap,
      }),
    ).toEqual({
      kind: "agent",
      name: "PR Follow-up",
      agent: { id: "agent-pr", name: "PR Follow-up" },
    });
  });

  it("resolves another human sender and restricts avatar photos to Paperclip assets", () => {
    const paperclipPhoto = makeEntry({
      id: "c-other",
      body: "Please check mobile too",
      authorUserId: "user-other",
    });
    expect(
      resolveQueuedMessageSender({
        entry: paperclipPhoto,
        currentUserId: "user-me",
        userProfileMap,
      }),
    ).toEqual({
      kind: "human",
      name: "Dana Park",
      avatarUrl: "/api/assets/dana/content",
      initials: "DP",
    });

    const externalPhoto = makeEntry({
      id: "c-ext",
      body: "Check dark mode",
      authorUserId: "user-external",
    });
    expect(
      resolveQueuedMessageSender({
        entry: externalPhoto,
        currentUserId: "user-me",
        userProfileMap,
      }),
    ).toEqual({
      kind: "human",
      name: "Sam Lee",
      avatarUrl: null,
      initials: "SL",
    });

    const labelOnly = makeEntry({
      id: "c-label",
      body: "Fallback name",
      authorUserId: "user-label-only",
    });
    expect(
      resolveQueuedMessageSender({
        entry: labelOnly,
        currentUserId: "user-me",
        userLabelMap,
      }),
    ).toEqual({
      kind: "human",
      name: "Morgan Blake",
      avatarUrl: null,
      initials: "MB",
    });
  });

  it("handles interaction-sourced queued entries without faking an agent sender", () => {
    const interactionSource = {
      kind: "interaction" as const,
      interactionId: "int-1",
      interactionKind: "confirmation",
      summary: "Approved",
    };

    const unattributed = makeEntry(
      { id: "c-int-sys", body: "Approved", authorType: "agent", authorAgentId: null, authorUserId: null },
      { source: interactionSource },
    );
    expect(
      resolveQueuedMessageSender({ entry: unattributed, currentUserId: "user-me", agentMap, userProfileMap }),
    ).toBeNull();

    const otherUser = makeEntry(
      { id: "c-int-other", body: "Approved", authorType: "user", authorUserId: "user-other" },
      { source: interactionSource },
    );
    expect(
      resolveQueuedMessageSender({ entry: otherUser, currentUserId: "user-me", agentMap, userProfileMap }),
    ).toEqual({
      kind: "human",
      name: "Dana Park",
      avatarUrl: "/api/assets/dana/content",
      initials: "DP",
    });
  });

  it("resolves actor profile attribution even when authorUserId matches currentUserId", () => {
    const entry = makeEntry({
      id: "c-profile",
      body: "CLI update",
      authorUserId: "user-me",
      actorProfile: "release-bot",
    });
    expect(
      resolveQueuedMessageSender({
        entry,
        currentUserId: "user-me",
        userProfileMap,
      }),
    ).toEqual({
      kind: "human",
      name: "release-bot via Alex Rivera",
      avatarUrl: null,
      initials: "RB",
    });
  });
});

describe("TaskChatQueuedMessages sender avatar", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("keeps the agent name and avatar in pending conversation bubbles as identities refresh", async () => {
    const entry = makeEntry({ id: "q-agent", body: "Follow-up from agent", authorAgentId: "agent-pr" });
    const render = (name: string, customAvatarAssetId: string) => root.render(
      <MemoryRouter><ThemeProvider>
        <TooltipProvider>
          <TaskChatQueuedMessages
            queue={makeQueue([entry])}
            presentation="conversation"
            agentMap={new Map([["agent-pr", { id: "agent-pr", name,
              appearance: { ...appearanceForPalette("violet-ember"), customAvatarAssetId } }]])}
            onEdit={vi.fn()}
            onReorder={vi.fn(async () => {})}
            onSteer={vi.fn(async () => {})}
            onDiscard={vi.fn(async () => {})}
          />
        </TooltipProvider>
      </ThemeProvider></MemoryRouter>,
    );
    await act(async () => render("PR Follow-up", "22222222-2222-4222-8222-222222222222"));
    const bubble = () => container.querySelector('[data-conversation-message="agent"]');
    expect(bubble()?.textContent).toContain("PR Follow-up");
    expect(bubble()?.querySelector('img')?.getAttribute("src")).toContain("/api/assets/22222222-2222-4222-8222-222222222222/content");
    await act(async () => render("Updated agent", "33333333-3333-4333-8333-333333333333"));
    expect(bubble()?.textContent).toContain("Updated agent");
    expect(bubble()?.querySelector('img')?.getAttribute("src")).toContain("/api/assets/33333333-3333-4333-8333-333333333333/content");
  });

  it("shows avatars to the left of Interrupt only for messages from others and reveals names in tooltips", async () => {
    const ownEntry = makeEntry(
      { id: "q-own", body: "My own queued message", authorUserId: "user-me" },
      { canEdit: true },
    );
    const agentEntry = makeEntry({
      id: "q-agent",
      body: "GitHub confirms PR #24216 merged into master",
      authorType: "agent",
      authorAgentId: "agent-pr",
    });
    const teammateEntry = makeEntry({
      id: "q-human",
      body: "Can we double check the staging build?",
      authorUserId: "user-other",
    });

    const agentMap = new Map([["agent-pr", { id: "agent-pr", name: "PR Follow-up" }]]);
    const userProfileMap = new Map([
      ["user-me", { label: "Alex Rivera", image: null }],
      ["user-other", { label: "Dana Park", image: "/api/assets/dana/content" }],
    ]);

    await act(async () => {
      root.render(
        <ThemeProvider>
          <TooltipProvider>
            <TaskChatQueuedMessages
              queue={makeQueue([ownEntry, agentEntry, teammateEntry])}
              currentUserId="user-me"
              agentMap={agentMap}
              userProfileMap={userProfileMap}
              onEdit={vi.fn()}
              onReorder={vi.fn(async () => {})}
              onSteer={vi.fn(async () => {})}
              onInterrupt={vi.fn(async () => {})}
              onDiscard={vi.fn(async () => {})}
            />
          </TooltipProvider>
        </ThemeProvider>,
      );
    });

    expect(container.querySelector('[data-testid="task-chat-queued-sender-q-own"]')).toBeNull();

    const agentSender = container.querySelector<HTMLElement>('[data-testid="task-chat-queued-sender-q-agent"]');
    const agentInterrupt = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-interrupt-q-agent"]');
    expect(agentSender).not.toBeNull();
    expect(agentSender!.getAttribute("role")).toBe("img");
    expect(agentSender!.getAttribute("data-queued-sender-kind")).toBe("agent");
    expect(agentSender!.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
    expect(agentSender!.nextElementSibling).toBe(agentInterrupt);

    const humanSender = container.querySelector<HTMLElement>('[data-testid="task-chat-queued-sender-q-human"]');
    const humanInterrupt = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-interrupt-q-human"]');
    expect(humanSender).not.toBeNull();
    expect(humanSender!.getAttribute("role")).toBe("img");
    expect(humanSender!.getAttribute("data-queued-sender-kind")).toBe("human");
    expect(humanSender!.querySelector('[data-slot="avatar"]')).not.toBeNull();
    expect(humanSender!.nextElementSibling).toBe(humanInterrupt);

    await act(async () => {
      agentSender!.focus();
    });
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toBe("PR Follow-up");

    await act(async () => {
      humanSender!.focus();
    });
    const humanTooltip = document.body.querySelector('[role="tooltip"]');
    expect(humanTooltip?.textContent).toBe("Dana Park");
  });

  it("places sender avatar directly to the left of Steer when steering is available", async () => {
    const agentEntry = makeEntry({
      id: "q-steer-agent",
      body: "Follow-up from agent",
      authorType: "agent",
      authorAgentId: "agent-pr",
    });

    await act(async () => {
      root.render(
        <ThemeProvider>
          <TooltipProvider>
            <TaskChatQueuedMessages
              queue={makeQueue([agentEntry], { steeringDisposition: "available" })}
              currentUserId="user-me"
              agentMap={new Map([["agent-pr", { id: "agent-pr", name: "PR Follow-up" }]])}
              onEdit={vi.fn()}
              onReorder={vi.fn(async () => {})}
              onSteer={vi.fn(async () => {})}
              onInterrupt={vi.fn(async () => {})}
              onDiscard={vi.fn(async () => {})}
            />
          </TooltipProvider>
        </ThemeProvider>,
      );
    });

    const sender = container.querySelector<HTMLElement>('[data-testid="task-chat-queued-sender-q-steer-agent"]');
    const steerButton = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-steer-q-steer-agent"]');
    expect(sender).not.toBeNull();
    expect(steerButton).not.toBeNull();
    expect(sender!.nextElementSibling).toBe(steerButton);
  });

  it("renders queued image previews with ?size=64 thumbnails and async decoding", async () => {
    const imgEntry = makeEntry({
      id: "q-img",
      body: "Look at these:\n![shot.png](/api/attachments/att-1/content)\n![asset.png](/api/assets/asset-2/content)",
      authorUserId: "user-me",
    });

    await act(async () => {
      root.render(
        <ThemeProvider>
          <TooltipProvider>
            <TaskChatQueuedMessages
              queue={makeQueue([imgEntry])}
              currentUserId="user-me"
              onEdit={vi.fn()}
              onReorder={vi.fn(async () => {})}
              onSteer={vi.fn(async () => {})}
              onInterrupt={vi.fn(async () => {})}
              onDiscard={vi.fn(async () => {})}
            />
          </TooltipProvider>
        </ThemeProvider>,
      );
    });

    const imgs = Array.from(container.querySelectorAll<HTMLImageElement>('[aria-label="Queued images"] img'));
    expect(imgs).toHaveLength(2);
    expect(imgs[0]!.getAttribute("src")).toBe("/api/attachments/att-1/content?size=64");
    expect(imgs[0]!.getAttribute("decoding")).toBe("async");
    expect(imgs[0]!.getAttribute("loading")).toBe("lazy");
    expect(imgs[1]!.getAttribute("src")).toBe("/api/assets/asset-2/content?size=64");
    expect(imgs[1]!.getAttribute("decoding")).toBe("async");
  });
});

describe("TaskChatQueuedMessages inline error lifecycle", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function renderQueue(
    queue: IssueQueuedCommentQueue,
    handlers: Partial<{
      onSteer: (commentId: string, revision: string) => Promise<void>;
      onInterrupt: () => Promise<IssueQueuedCommentQueue | void>;
      onDiscard: (commentId: string, revision: string) => Promise<void>;
      onReorder: (orderedCommentIds: string[], revision: string) => Promise<void>;
    }> = {},
  ) {
    root.render(
      <ThemeProvider>
        <TooltipProvider>
          <TaskChatQueuedMessages
            queue={queue}
            currentUserId="user-me"
            onEdit={vi.fn()}
            onReorder={handlers.onReorder ?? vi.fn(async () => {})}
            onSteer={handlers.onSteer ?? vi.fn(async () => {})}
            onInterrupt={handlers.onInterrupt ?? vi.fn(async () => {})}
            onDiscard={handlers.onDiscard ?? vi.fn(async () => {})}
          />
        </TooltipProvider>
      </ThemeProvider>,
    );
  }

  it("clears a steer error when the queue drains and does not re-show it for a later queued message", async () => {
    const first = makeEntry({ id: "q-1", body: "First follow-up", authorUserId: "user-me" }, { canEdit: true });
    const second = makeEntry({ id: "q-2", body: "Second follow-up", authorUserId: "user-me" }, { canEdit: true });
    const onSteer = vi.fn(async () => {
      throw new Error("Connection lost");
    });

    await act(async () => {
      renderQueue(makeQueue([first], { steeringDisposition: "available" }), { onSteer });
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-steer-q-1"]')!.click();
    });

    expect(container.textContent).toContain("Couldn’t steer. Message is still queued.");

    await act(async () => {
      renderQueue(makeQueue([], { queueId: null, targetRunId: null, revision: "rev-2", steeringDisposition: "available" }), { onSteer });
    });

    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).toBeNull();
    expect(container.textContent).not.toContain("Couldn’t steer. Message is still queued.");

    await act(async () => {
      renderQueue(makeQueue([second], { queueId: "queue-2", targetRunId: "run-2", revision: "rev-3", steeringDisposition: "available" }), { onSteer });
    });

    expect(container.querySelector('[data-testid="task-chat-queued-message-q-2"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Couldn’t steer. Message is still queued.");
  });

  it("clears a steer error when only the failed entry leaves the queue", async () => {
    const first = makeEntry({ id: "q-1", body: "First follow-up", authorUserId: "user-me" }, { canEdit: true });
    const second = makeEntry({ id: "q-2", body: "Second follow-up", authorUserId: "user-me" }, { canEdit: true });
    const onSteer = vi.fn(async () => {
      throw new Error("Steering timed out");
    });

    await act(async () => {
      renderQueue(makeQueue([first, second], { steeringDisposition: "available" }), { onSteer });
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-steer-q-1"]')!.click();
    });

    expect(container.textContent).toContain("Couldn’t steer. Message is still queued.");

    await act(async () => {
      renderQueue(makeQueue([second], { revision: "rev-2", steeringDisposition: "available" }), { onSteer });
    });

    expect(container.querySelector('[data-testid="task-chat-queued-message-q-2"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Couldn’t steer. Message is still queued.");
  });

  it.each(["queued_comment_not_pending", "queued_comment_already_dispatching"] as const)(
    "does not show a still-queued or discard error when steer fails with %s",
    async (code) => {
      const entry = makeEntry({ id: "q-race", body: "Steered right at turn end", authorUserId: "user-me" }, { canEdit: true });
      const onSteer = vi.fn(async () => {
        throw Object.assign(new Error("Conflict"), { body: { details: { code } } });
      });

      await act(async () => {
        renderQueue(makeQueue([entry], { steeringDisposition: "available" }), { onSteer });
      });

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-steer-q-race"]')!.click();
      });

      expect(container.textContent).not.toContain("Couldn’t steer. Message is still queued.");
      expect(container.textContent).not.toContain("Too late to discard");
    },
  );

  it("shows the too-late-to-discard error only for discard and clears it once the entry leaves the queue", async () => {
    const entry = makeEntry({ id: "q-discard", body: "Too late", authorUserId: "user-me" }, { canEdit: true });
    const onDiscard = vi.fn(async () => {
      throw Object.assign(new Error("Conflict"), {
        body: { details: { code: "queued_comment_already_dispatching" } },
      });
    });

    await act(async () => {
      renderQueue(makeQueue([entry]), { onDiscard });
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-discard-q-discard"]')!.click();
    });

    expect(container.textContent).toContain("Too late to discard: this message is already being sent.");

    await act(async () => {
      renderQueue(makeQueue([], { queueId: null, targetRunId: null, revision: "rev-2" }), { onDiscard });
    });

    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).toBeNull();
  });

  async function triggerKeyboardReorderDown(firstCommentId: string) {
    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid^="task-chat-queued-message-"]'),
    );
    rows.forEach((row, index) => {
      const top = index * 44;
      row.getBoundingClientRect = () =>
        ({
          x: 0,
          y: top,
          top,
          left: 0,
          right: 400,
          bottom: top + 44,
          width: 400,
          height: 44,
          toJSON: () => ({}),
        }) as DOMRect;
    });
    const handle = container.querySelector<HTMLButtonElement>(
      `[data-testid="task-chat-queued-message-${firstCommentId}"] button[aria-label^="Reorder queued message"]`,
    );
    expect(handle).not.toBeNull();
    await act(async () => {
      handle!.focus();
      handle!.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }),
      );
    });
  }

  it("restores latestQueue entries when a reorder fails after the queue changes in flight", async () => {
    const first = makeEntry({ id: "q-1", body: "First message", authorUserId: "user-me" }, { canEdit: true });
    const second = makeEntry({ id: "q-2", body: "Second message", authorUserId: "user-me" }, { canEdit: true });
    const third = makeEntry({ id: "q-3", body: "Third message", authorUserId: "user-me" }, { canEdit: true });
    let rejectReorder!: (error: unknown) => void;
    const onReorder = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectReorder = reject;
        }),
    );

    await act(async () => {
      renderQueue(makeQueue([first, second], { revision: "rev-1" }), { onReorder });
    });

    await triggerKeyboardReorderDown("q-1");
    expect(onReorder).toHaveBeenCalledWith(["q-2", "q-1"], "rev-1");

    await act(async () => {
      renderQueue(makeQueue([second, third], { revision: "rev-2" }), { onReorder });
    });

    await act(async () => {
      rejectReorder(
        Object.assign(new Error("Conflict"), {
          body: { details: { code: "queued_comment_revision_conflict" } },
        }),
      );
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="task-chat-queued-message-q-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-queued-message-q-2"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-queued-message-q-3"]')).not.toBeNull();
    expect(container.textContent).toContain(
      "The queue changed in another session. Its latest order has been restored.",
    );

    await act(async () => {
      renderQueue(makeQueue([], { queueId: null, targetRunId: null, revision: "rev-3" }), { onReorder });
    });

    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).toBeNull();
  });

  it("suppresses the reorder error and keeps newer entries when all reordered entries leave in flight", async () => {
    const first = makeEntry({ id: "q-1", body: "First message", authorUserId: "user-me" }, { canEdit: true });
    const second = makeEntry({ id: "q-2", body: "Second message", authorUserId: "user-me" }, { canEdit: true });
    const third = makeEntry({ id: "q-3", body: "Third message", authorUserId: "user-me" }, { canEdit: true });
    let rejectReorder!: (error: unknown) => void;
    const onReorder = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectReorder = reject;
        }),
    );

    await act(async () => {
      renderQueue(makeQueue([first, second], { revision: "rev-1" }), { onReorder });
    });

    await triggerKeyboardReorderDown("q-1");
    expect(onReorder).toHaveBeenCalledWith(["q-2", "q-1"], "rev-1");

    await act(async () => {
      renderQueue(makeQueue([third], { revision: "rev-2" }), { onReorder });
    });

    await act(async () => {
      rejectReorder(new Error("Connection lost"));
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="task-chat-queued-message-q-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-queued-message-q-2"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-queued-message-q-3"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Couldn’t reorder");
    expect(container.textContent).not.toContain("The queue changed in another session");
  });
});

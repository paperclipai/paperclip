// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectChatRecipientContext } from "@/components/project-chat/project-chat-room";
import { saveDraft } from "@/lib/composer-draft";
import { buildMessageDeepLink, ComposerReplyTarget, createReplyDraft, MessageReactions, MessageReplyButton, MessageReplyLine, MessageThreadProvider, useMessageThreadControl, useThreadComposerRef } from "./MessageThreadControls";
import { TaskChatBubble } from "./TaskChatBubble";
import { TaskChatBubbleActions } from "./TaskChatBubbleActions";
import { TaskChatTurn } from "./TaskChatTurn";

const mockState = vi.hoisted(() => ({ artifactsV1: false }));

vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [], selectedCompany: null }), useOptionalCompany: () => null }));
vi.mock("@/context/ThemeContext", () => ({ useTheme: () => ({ theme: "dark", resolvedTheme: "dark", setTheme: vi.fn() }) }));
vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: mockState.artifactsV1, loaded: true }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Composer({ name }: { name: string }) {
  return (
    <div ref={useThreadComposerRef()} data-testid="task-chat-composer-stack">
      <ComposerReplyTarget />
      <textarea aria-label={name} />
    </div>
  );
}

function Thread({ name }: { name: string }) {
  const control = useMessageThreadControl({ issueRefs: [name], currentUserId: "me", scope: name });
  return (
    <MessageThreadProvider control={control}>
      <section data-thread={name}>
        <MessageReplyButton target={{ id: `${name}-message`, authorName: "Mayer", excerpt: "Friday works." }} />
        <Composer name={name} />
      </section>
    </MessageThreadProvider>
  );
}

const createThreadControl = () => ({ draft: createReplyDraft(), composerRef: { current: null }, currentUserId: "me", react: vi.fn(), nameOf: () => "" });

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  mockState.artifactsV1 = false;
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => { callback(); return 0; });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("focuses the composer of the thread whose message is replied to", () => {
  act(() => root.render(
    <QueryClientProvider client={new QueryClient()}><Thread name="chat" /><Thread name="task" /></QueryClientProvider>,
  ));
  for (const name of ["task", "chat"]) {
    const thread = container.querySelector(`[data-thread="${name}"]`)!;
    act(() => thread.querySelector<HTMLButtonElement>('[data-testid="task-chat-reply"]')!.click());
    expect(document.activeElement?.getAttribute("aria-label")).toBe(name);
    expect(thread.querySelector('[data-testid="composer-reply-target"]')?.textContent).toContain("Mayer");
  }
});

function Answer({ id }: { id: string }) {
  const control = useMessageThreadControl({ issueRefs: ["chat"], currentUserId: "me", scope: "chat" });
  return (
    <MessageThreadProvider control={control}>
      <TaskChatBubbleActions copyText="36." message={{ id, text: "36." }} />
    </MessageThreadProvider>
  );
}

it("offers reply and react only once the answer is saved", () => {
  const client = new QueryClient();
  const labels = (id: string) => {
    act(() => root.render(<QueryClientProvider client={client}><Answer id={id} /></QueryClientProvider>));
    return [...container.querySelectorAll("button")].map(button => button.getAttribute("aria-label"));
  };
  expect(labels("run-1:msg:4")).toEqual(["Copy message"]);
  expect(labels("6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77").length).toBeGreaterThan(1);
});

it.each([[undefined, "#comment-old"], ["/issues/PAP-2", "/issues/PAP-2#comment-old"]])("links to a reply's older message in its own thread (thread=%s)", async (threadHref, expected) => {
  const control = { ...createThreadControl(), threadHref };
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={new QueryClient()}><MessageThreadProvider control={control}>
      <MessageReplyLine target={{ id: "old", authorName: "Mayer", excerpt: "Friday works." }} />
    </MessageThreadProvider></QueryClientProvider></MemoryRouter>,
  ));
  expect(container.querySelector('[data-testid="task-chat-reply-line"]')?.getAttribute("href")).toBe(expected);
});

it("renders a chat bubble icon instead of literal 'You' for current-user reply references and preserves other authors", async () => {
  const control = createThreadControl();
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={new QueryClient()}><MessageThreadProvider control={control}>
      <MessageReplyLine target={{ id: "u1", authorName: "You", isCurrentUser: true, excerpt: "now that we have the connector aligned" }} />
      <MessageReplyLine target={{ id: "a1", authorName: "Mayer", excerpt: "Started investigating." }} />
      <MessageReplyLine target={{ id: "u2", authorName: "Alex", excerpt: "Can you check staging?" }} />
      <MessageReplyLine target={{ id: "d1", authorName: "", excerpt: "Earlier message" }} />
    </MessageThreadProvider></QueryClientProvider></MemoryRouter>,
  ));

  const lines = [...container.querySelectorAll<HTMLAnchorElement>('[data-testid="task-chat-reply-line"]')];
  expect(lines).toHaveLength(4);

  const [selfLine, agentLine, otherHumanLine, deletedLine] = lines;
  const icon = selfLine.querySelector('[data-testid="task-chat-reply-author-icon"]');
  expect(icon).not.toBeNull();
  expect(icon?.tagName.toLowerCase()).toBe("svg");
  expect(icon?.getAttribute("aria-hidden")).toBe("true");
  expect(selfLine.textContent).toBe("now that we have the connector aligned");
  expect(selfLine.textContent).not.toContain("You");
  expect(selfLine.getAttribute("aria-label")).toBe("Reply to your message: now that we have the connector aligned");

  expect(agentLine.querySelector('[data-testid="task-chat-reply-author-icon"]')).toBeNull();
  expect(agentLine.textContent).toBe("MayerStarted investigating.");
  expect(agentLine.getAttribute("aria-label")).toBeNull();

  expect(otherHumanLine.querySelector('[data-testid="task-chat-reply-author-icon"]')).toBeNull();
  expect(otherHumanLine.textContent).toBe("AlexCan you check staging?");

  expect(deletedLine.querySelector('[data-testid="task-chat-reply-author-icon"]')).toBeNull();
  expect(deletedLine.textContent).toBe("Earlier message");
});

it("brings the reply target of an unsent draft back after a reload, and not without a draft or after sending", () => {
  const key = "paperclip:agent-chat-draft:reload", target = { id: "m", authorName: "Mayer", excerpt: "Friday works." };
  createReplyDraft(key).set(target);
  expect(createReplyDraft(key).get()).toBeNull();
  saveDraft(key, "Make it shorter");
  expect(createReplyDraft(key).get()).toBeNull();
  createReplyDraft(key).set(target);
  expect(createReplyDraft(key).get()).toEqual(target);
  createReplyDraft(key).begin("attempt");
  expect(createReplyDraft(key).get()).toBeNull();
});

it("overlaps enlarged reaction pills with the viewer's blue bubble and enlarges agent reactions without overlap", async () => {
  const control = { ...createThreadControl(), nameOf: (actor: { type: string; id: string }) => (actor.id === "me" ? "You" : "Mayer") };
  const createdAt = "2026-12-29T04:00:00.000Z";
  const userReactions = [{ emoji: "👀", actors: [{ type: "agent" as const, id: "agent-1", createdAt }] }];
  const agentReactions = [
    { emoji: "👍", actors: [{ type: "user" as const, id: "me", createdAt }, { type: "agent" as const, id: "agent-1", createdAt }] },
  ];
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={new QueryClient()}><MessageThreadProvider control={control}>
      <TaskChatBubble item={{
        id: "msg-user", kind: "message", author: "human", isCurrentUser: true, text: "Check this out", timestamp: "1m ago", reactions: userReactions,
      }} />
      <TaskChatBubble item={{
        id: "msg-agent", kind: "message", author: "agent", authorName: "Mayer", text: "On it.", timestamp: "Just now", reactions: agentReactions,
      }} />
    </MessageThreadProvider></QueryClientProvider></MemoryRouter>,
  ));

  const reactionBars = [...container.querySelectorAll<HTMLElement>('[data-testid="task-chat-reactions"]')];
  expect(reactionBars).toHaveLength(2);

  const [userBar, agentBar] = reactionBars;
  expect(userBar.getAttribute("data-overlap-bubble")).toBe("true");
  expect(userBar.className).toContain("-translate-y-3.5");
  expect(userBar.className).not.toContain("-mt-3.5");
  const userPill = userBar.querySelector<HTMLButtonElement>("button")!;
  expect(userPill.className).toContain("h-7");
  expect(userPill.className).toContain("bg-background");
  expect(userPill.className).toContain("ring-2");
  expect(userPill.querySelector("span")?.className).toContain("text-base");

  expect(agentBar.getAttribute("data-overlap-bubble")).toBeNull();
  expect(agentBar.className).not.toContain("-translate-y-3.5");
  expect(agentBar.className).not.toContain("-mt-3.5");
  const agentPill = agentBar.querySelector<HTMLButtonElement>("button")!;
  expect(agentPill.className).toContain("h-7");
  expect(agentPill.textContent).toBe("👍2");
  expect(agentPill.querySelector("span")?.className).toContain("text-base");

  act(() => userPill.click());
  expect(control.react).toHaveBeenCalledWith("msg-user", userReactions, "👀");
});

it("keeps reactions inside the existing min-h-7 footer row without adding a new vertical row above tools or footer actions", async () => {
  const control = createThreadControl();
  const createdAt = "2026-12-29T04:00:00.000Z";
  const reactions = [{ emoji: "👍", actors: [{ type: "user" as const, id: "me", createdAt }] }];
  const renderPair = (withReactions: boolean) =>
    act(async () => root.render(
      <MemoryRouter><QueryClientProvider client={new QueryClient()}><MessageThreadProvider control={control}>
        <TaskChatBubble
          item={{
            id: "msg-own", kind: "message", author: "human", isCurrentUser: true, text: "Check this out", timestamp: "1m ago",
            reactions: withReactions ? reactions : [],
          }}
        />
        <TaskChatBubble
          item={{
            id: "msg-agent", kind: "message", author: "agent", authorName: "Mayer", text: "On it.", timestamp: "Just now",
            reactions: withReactions ? reactions : [],
          }}
          afterBody={<div data-testid="fake-tool-block">Tool call</div>}
          actions={<TaskChatBubbleActions copyText="On it." message={{ id: "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77", text: "On it." }} />}
        />
      </MessageThreadProvider></QueryClientProvider></MemoryRouter>,
    ));

  await renderPair(false);
  const ownBubbleBefore = container.querySelector<HTMLElement>('[data-conversation-message="human"]')!;
  const agentBubbleBefore = container.querySelector<HTMLElement>('[data-conversation-message="agent"]')!;
  const ownDirectChildrenBefore = ownBubbleBefore.children.length;
  const agentDirectChildrenBefore = agentBubbleBefore.children.length;

  await renderPair(true);
  const ownBubbleAfter = container.querySelector<HTMLElement>('[data-conversation-message="human"]')!;
  const agentBubbleAfter = container.querySelector<HTMLElement>('[data-conversation-message="agent"]')!;

  // Adding reactions must not insert a new vertical flex child into either bubble column.
  expect(ownBubbleAfter.children.length).toBe(ownDirectChildrenBefore);
  expect(agentBubbleAfter.children.length).toBe(agentDirectChildrenBefore);

  // Own-message reactions share the same min-h-7 row as task-chat-bubble-footer and allow wrapping (min-w-0, not shrink-0).
  const ownFooter = ownBubbleAfter.querySelector<HTMLElement>('[data-testid="task-chat-bubble-footer"]')!;
  const ownReactions = ownBubbleAfter.querySelector<HTMLElement>('[data-testid="task-chat-reactions"]')!;
  expect(ownReactions.parentElement).toBe(ownFooter.parentElement);
  expect(ownReactions.parentElement?.className).toContain("min-h-7");
  expect(ownReactions.className).toContain("min-w-0");
  expect(ownReactions.className).not.toContain("shrink-0");
  expect(ownFooter.className).toContain("shrink-0");

  // Agent-response reactions share the same min-h-7 row as task-chat-bubble-footer and sit below afterBody (tools).
  const agentFooter = agentBubbleAfter.querySelector<HTMLElement>('[data-testid="task-chat-bubble-footer"]')!;
  const agentReactions = agentBubbleAfter.querySelector<HTMLElement>('[data-testid="task-chat-reactions"]')!;
  const toolBlock = agentBubbleAfter.querySelector<HTMLElement>('[data-testid="fake-tool-block"]')!;
  expect(agentReactions.parentElement).toBe(agentFooter.parentElement);
  expect(agentReactions.parentElement?.className).toContain("min-h-7");
  expect(agentReactions.className).toContain("min-w-0");
  expect(toolBlock.compareDocumentPosition(agentReactions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("keeps saved reactions visible and removable when an agent reply gains hasContinuation", async () => {
  const control = createThreadControl();
  const createdAt = "2026-12-29T04:00:00.000Z";
  const savedReactions = [{ emoji: "👍", actors: [{ type: "user" as const, id: "me", createdAt }] }];

  const renderReply = (
    hasContinuation: boolean,
    reactions: typeof savedReactions = savedReactions,
  ) =>
    act(async () => root.render(
      <MemoryRouter><QueryClientProvider client={new QueryClient()}><MessageThreadProvider control={control}>
        <TaskChatBubble
          item={{
            id: "msg-fast-reply",
            kind: "message",
            author: "agent",
            authorName: "Mayer",
            text: "Working on it now.",
            timestamp: "Just now",
            hasContinuation,
            reactions,
          }}
        />
      </MessageThreadProvider></QueryClientProvider></MemoryRouter>,
    ));

  await renderReply(false);
  expect(container.querySelector('[data-testid="task-chat-reactions"] button')?.textContent).toContain("👍");

  await renderReply(true);
  const pill = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-reactions"] button');
  expect(pill).not.toBeNull();
  expect(pill?.textContent).toContain("👍");
  expect(container.querySelector('[data-testid="task-chat-bubble-footer"]')).toBeNull();
  const reservedSlotWithReaction = pill!.closest("div.min-h-7");
  expect(reservedSlotWithReaction).not.toBeNull();
  const bubbleColumnChildCount = reservedSlotWithReaction!.parentElement!.children.length;

  act(() => pill!.click());
  expect(control.react).toHaveBeenCalledWith("msg-fast-reply", savedReactions, "👍");

  await renderReply(true, []);
  expect(container.querySelector('[data-testid="task-chat-reactions"]')).toBeNull();
  const reservedSlotAfterRemoval = container.querySelector<HTMLElement>("div.min-h-7");
  expect(reservedSlotAfterRemoval).not.toBeNull();
  expect(reservedSlotAfterRemoval!.parentElement!.children.length).toBe(bubbleColumnChildCount);
});

it("renders attached-turn reactions inline on the turn summary row without adding a separate row above it", async () => {
  const control = createThreadControl();
  const createdAt = "2026-12-29T04:00:00.000Z";
  const reactions = [{ emoji: "🎉", actors: [{ type: "user" as const, id: "me", createdAt }] }];
  const turnItem = {
    id: "turn-1",
    kind: "turn" as const,
    settled: true,
    items: [],
    summary: { durationLabel: "12s", toolCount: 2, added: 0, removed: 0 },
  };
  const renderTurn = (withReactions: boolean) =>
    act(async () => root.render(
      <MemoryRouter><QueryClientProvider client={new QueryClient()}><MessageThreadProvider control={control}>
        <TaskChatTurn
          item={turnItem}
          timestampPrefix="2m ago"
          leading={<TaskChatBubbleActions copyText="Done" message={{ id: "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77", text: "Done" }} />}
          reactions={withReactions ? <MessageReactions messageId="msg-turn" reactions={reactions} className="min-w-0 px-0" /> : undefined}
          renderChild={() => null}
        />
      </MessageThreadProvider></QueryClientProvider></MemoryRouter>,
    ));

  await renderTurn(false);
  const turnRootBefore = container.querySelector<HTMLElement>('[data-testid="task-chat-turn"]')!;
  const childrenBefore = turnRootBefore.children.length;
  expect(turnRootBefore.querySelector('[data-testid="task-chat-reactions"]')).toBeNull();
  expect(turnRootBefore.querySelector('[data-testid="task-chat-turn-summary"]')?.closest("div.min-h-7")).not.toBeNull();

  await renderTurn(true);
  const turnRootAfter = container.querySelector<HTMLElement>('[data-testid="task-chat-turn"]')!;
  expect(turnRootAfter.children.length).toBe(childrenBefore);
  const summary = turnRootAfter.querySelector<HTMLElement>('[data-testid="task-chat-turn-summary"]')!;
  const reactionBar = turnRootAfter.querySelector<HTMLElement>('[data-testid="task-chat-reactions"]')!;
  expect(reactionBar.className).toContain("min-w-0");
  expect(reactionBar.className).not.toContain("shrink-0");
  const summaryRow = reactionBar.closest("div.min-h-7");
  expect(summaryRow).not.toBeNull();
  expect(summaryRow?.contains(summary)).toBe(true);
});

it("does not overlap reactions when MessageReactions is rendered standalone without overlapBubble", async () => {
  const control = createThreadControl();
  await act(async () => root.render(
    <MessageThreadProvider control={control}>
      <MessageReactions messageId="m1" reactions={[{ emoji: "🎉", actors: [{ type: "user", id: "me", createdAt: "2026-12-29T04:00:00.000Z" }] }]} />
    </MessageThreadProvider>,
  ));
  const bar = container.querySelector<HTMLElement>('[data-testid="task-chat-reactions"]')!;
  expect(bar.getAttribute("data-overlap-bubble")).toBeNull();
  expect(bar.querySelector("button")?.className).toContain("h-7");
});

it.each([
  { label: "text + image with artifactsV1 off", artifactsV1: false, text: "Look at this\n\n![shot](/api/attachments/a1/content)", expectedOverlap: false },
  { label: "text + file with artifactsV1 off", artifactsV1: false, text: "See attached\n\n[notes.pdf](/api/attachments/a2/content)", expectedOverlap: false },
  { label: "text + image with artifactsV1 on", artifactsV1: true, text: "Look at this\n\n![shot](/api/attachments/a1/content)", expectedOverlap: true },
  { label: "text + file with artifactsV1 on", artifactsV1: true, text: "See attached\n\n[notes.pdf](/api/attachments/a2/content)", expectedOverlap: true },
  { label: "image-only with artifactsV1 off", artifactsV1: false, text: "![shot](/api/attachments/a1/content)", expectedOverlap: false },
  { label: "image-only with artifactsV1 on", artifactsV1: true, text: "![shot](/api/attachments/a1/content)", expectedOverlap: false },
])("sets reaction bubble overlap appropriately for own message ($label)", async ({ artifactsV1, text, expectedOverlap }) => {
  mockState.artifactsV1 = artifactsV1;
  const control = createThreadControl();
  const reactions = [{ emoji: "👀", actors: [{ type: "agent" as const, id: "agent-1", createdAt: "2026-12-29T04:00:00.000Z" }] }];
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={new QueryClient()}><MessageThreadProvider control={control}>
      <TaskChatBubble item={{
        id: "msg-media", kind: "message", author: "human", isCurrentUser: true, text, timestamp: "1m ago", reactions,
      }} />
    </MessageThreadProvider></QueryClientProvider></MemoryRouter>,
  ));

  const bar = container.querySelector<HTMLElement>('[data-testid="task-chat-reactions"]')!;
  if (expectedOverlap) {
    expect(bar.getAttribute("data-overlap-bubble")).toBe("true");
    expect(bar.className).toContain("-translate-y-3.5");
  } else {
    expect(bar.getAttribute("data-overlap-bubble")).toBeNull();
    expect(bar.className).not.toContain("-translate-y-3.5");
  }
});

function stubClipboard(writeText: ReturnType<typeof vi.fn>) {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return () => {
    if (original) {
      Object.defineProperty(navigator, "clipboard", original);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  };
}

it("builds chat, project-chat, and embedded-panel message deep links without duplicating prefixes or hashes", () => {
  const id = "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77";
  expect(buildMessageDeepLink(id, { currentHref: "https://app.paperclip.ing/PAP/chats/mayer" }))
    .toBe(`https://app.paperclip.ing/PAP/chats/mayer#comment-${id}`);
  expect(buildMessageDeepLink(id, { currentHref: "https://app.paperclip.ing/PAP/chats/mayer#comment-old" }))
    .toBe(`https://app.paperclip.ing/PAP/chats/mayer#comment-${id}`);
  expect(buildMessageDeepLink(id, { currentHref: "https://app.paperclip.ing/PAP/projects/alpha", projectChatAgentId: "agent-2" }))
    .toBe(`https://app.paperclip.ing/PAP/projects/alpha?chat=agent-2#comment-${id}`);
  expect(buildMessageDeepLink(id, { currentHref: "https://app.paperclip.ing/PAP/projects/alpha?chat=agent-1", projectChatAgentId: "agent-2" }))
    .toBe(`https://app.paperclip.ing/PAP/projects/alpha?chat=agent-2#comment-${id}`);
  expect(buildMessageDeepLink(id, { currentHref: "https://app.paperclip.ing/PAP/chats/mayer", threadHref: "/issues/PAP-42", projectChatAgentId: "agent-2" }))
    .toBe(`https://app.paperclip.ing/PAP/issues/PAP-42#comment-${id}`);
});

it("copies the message deep link with inline feedback and resets after the timeout", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockResolvedValue(undefined);
  const restoreClipboard = stubClipboard(writeText);
  window.history.replaceState(null, "", "/PAP/chats/mayer");
  try {
    const id = "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77";
    const control = createThreadControl();
    act(() => root.render(
      <MessageThreadProvider control={control}>
        <TaskChatBubbleActions copyText="Hello" message={{ id, text: "Hello", isCurrentUser: true }} />
      </MessageThreadProvider>,
    ));

    const button = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-copy-link"]')!;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe("Copy link");

    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/PAP/chats/mayer#comment-${id}`);
    expect(button.getAttribute("aria-label")).toBe("Copied link");
    expect(button.getAttribute("title")).toBe("Copied link");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(button.getAttribute("aria-label")).toBe("Copy link");
  } finally {
    restoreClipboard();
    window.history.replaceState(null, "", "/");
    vi.useRealTimers();
  }
});

it("includes the owning agent chat parameter when copying a link from a project chat lane", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const restoreClipboard = stubClipboard(writeText);
  window.history.replaceState(null, "", "/PAP/projects/alpha?chat=agent-1");
  try {
    const id = "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77";
    const control = createThreadControl();
    act(() => root.render(
      <ProjectChatRecipientContext.Provider
        value={{
          value: "agent:agent-2",
          label: "Agent Two",
          agents: [],
          draftKey: "draft",
          select: () => true,
          registerComposer: () => () => {},
          flush: () => {},
        }}
      >
        <MessageThreadProvider control={control}>
          <TaskChatBubbleActions copyText="Hello" message={{ id, text: "Hello" }} />
        </MessageThreadProvider>
      </ProjectChatRecipientContext.Provider>,
    ));

    const button = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-copy-link"]')!;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/PAP/projects/alpha?chat=agent-2#comment-${id}`);
  } finally {
    restoreClipboard();
    window.history.replaceState(null, "", "/");
  }
});

it("shows error feedback when copying a message deep link fails", async () => {
  const writeText = vi.fn().mockRejectedValue(new Error("denied"));
  const restoreClipboard = stubClipboard(writeText);
  try {
    const id = "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77";
    const control = createThreadControl();
    act(() => root.render(
      <MessageThreadProvider control={control}>
        <TaskChatBubbleActions copyText="Hello" message={{ id, text: "Hello" }} />
      </MessageThreadProvider>,
    ));

    const button = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-copy-link"]')!;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(button.getAttribute("aria-label")).toBe("Couldn’t copy link");
  } finally {
    restoreClipboard();
  }
});

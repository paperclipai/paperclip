// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComposerReplyTarget, createReplyDraft, MessageReactions, MessageReplyButton, MessageReplyLine, MessageThreadProvider, useMessageThreadControl, useThreadComposerRef } from "./MessageThreadControls";
import { TaskChatBubble } from "./TaskChatBubble";
import { TaskChatBubbleActions } from "./TaskChatBubbleActions";

vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [], selectedCompany: null }), useOptionalCompany: () => null }));
vi.mock("@/context/ThemeContext", () => ({ useTheme: () => ({ theme: "dark", resolvedTheme: "dark", setTheme: vi.fn() }) }));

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
  expect(userBar.className).toContain("-mt-3.5");
  const userPill = userBar.querySelector<HTMLButtonElement>("button")!;
  expect(userPill.className).toContain("h-7");
  expect(userPill.className).toContain("bg-background");
  expect(userPill.className).toContain("ring-2");
  expect(userPill.querySelector("span")?.className).toContain("text-base");

  expect(agentBar.getAttribute("data-overlap-bubble")).toBeNull();
  expect(agentBar.className).not.toContain("-mt-3.5");
  const agentPill = agentBar.querySelector<HTMLButtonElement>("button")!;
  expect(agentPill.className).toContain("h-7");
  expect(agentPill.textContent).toBe("👍2");
  expect(agentPill.querySelector("span")?.className).toContain("text-base");

  act(() => userPill.click());
  expect(control.react).toHaveBeenCalledWith("msg-user", userReactions, "👀");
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

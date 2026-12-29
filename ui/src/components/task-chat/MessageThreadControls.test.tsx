// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveDraft } from "@/lib/composer-draft";
import { ComposerReplyTarget, createReplyDraft, MessageReplyButton, MessageReplyLine, MessageThreadProvider, useMessageThreadControl, useThreadComposerRef } from "./MessageThreadControls";
import { TaskChatBubbleActions } from "./TaskChatBubbleActions";

vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [], selectedCompany: null }) }));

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

// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComposerReplyTarget, MessageReplyButton, MessageThreadProvider, useMessageThreadControl, useThreadComposerRef } from "./MessageThreadControls";

vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));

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

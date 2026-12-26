// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acceptRestoredDrafts } from "@/lib/composer-restore";
import { UndoMessageButton, UndoMessageProvider } from "./UndoMessage";

const api = vi.hoisted(() => ({ undo: vi.fn() }));
vi.mock("@/lib/undo-message", () => ({ undoMessage: api.undo }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let release: () => void;
const restored = vi.fn();
const removed = vi.fn();
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === name);
const click = (name: string) => act(async () => { button(name)!.click(); });

async function render(agentWorking = false) {
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient()}>
      <UndoMessageProvider issueRefs={["issue"]} messageId="last" messageBody="On screen" attachments={[]}
        agentWorking={agentWorking} draftKey="key" onRemoveMessage={removed}>
        <UndoMessageButton messageId="earlier" />
        <UndoMessageButton messageId="last" />
      </UndoMessageProvider>
    </QueryClientProvider>,
  ));
}

beforeEach(() => {
  vi.resetAllMocks();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  release = acceptRestoredDrafts("key", restored);
});
afterEach(async () => {
  release();
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

it("asks first, then returns the message and removes the turn", async () => {
  api.undo.mockResolvedValue({ commentId: "last", body: "Sent text", attachments: [], undoneReplyIds: ["reply"] });
  await render();
  expect(document.querySelectorAll('[data-testid="task-chat-undo-message"]')).toHaveLength(1);
  await click("Undo to this point");
  const dialog = document.querySelector('[data-testid="undo-message-dialog"]')!;
  expect(dialog.textContent).toContain("Files, tasks and anything else the agent changed stay as they are.");
  expect(dialog.textContent).not.toContain("will be stopped first");
  expect(dialog.querySelector('[role="checkbox"], input')).toBeNull();
  await click("Cancel");
  expect(api.undo).not.toHaveBeenCalled();
  await click("Undo to this point");
  await click("Undo");
  expect(api.undo).toHaveBeenCalledWith("issue", "last");
  expect(restored).toHaveBeenCalledWith({ text: "Sent text", attachments: [] });
  expect(removed.mock.calls.flat()).toEqual(["last", "reply"]);
  expect(document.querySelector('[data-testid="undo-message-dialog"]')).toBeNull();
});

it("says that a working agent will be stopped", async () => {
  await render(true);
  await click("Undo to this point");
  expect(document.querySelector('[data-testid="undo-message-dialog"]')!.textContent).toContain("will be stopped first");
});

it("uses the text on screen when the message had already been undone", async () => {
  api.undo.mockResolvedValue({ commentId: "last", body: null, attachments: [], undoneReplyIds: [] });
  await render();
  await click("Undo to this point");
  await click("Undo");
  expect(restored).toHaveBeenCalledWith({ text: "On screen", attachments: [] });
});

it("keeps the dialog and the message when the undo is refused", async () => {
  api.undo.mockRejectedValue(new Error("Only the last message can be undone"));
  await render();
  await click("Undo to this point");
  await click("Undo");
  expect(document.querySelector('[role="alert"]')!.textContent).toBe("Only the last message can be undone");
  expect(restored).not.toHaveBeenCalled();
  expect(removed).not.toHaveBeenCalled();
});

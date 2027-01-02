// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { DocumentReviewController } from "../review/types";
import { ThreadCard } from "./ThreadCard";

vi.mock("./CommentComposer", () => ({ CommentComposer: () => null }));

afterEach(() => vi.unstubAllGlobals());

async function buttonsOf(thread: object, review: object, canDecide = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const shownThread = {
    id: "thread", createdByAgentId: null, selectedText: "", comments: [], createdAt: new Date(), ...thread,
  } as unknown as DocumentAnnotationThreadWithComments;
  const controller = {
    threads: [shownThread], currentUserId: "ann", resolveAuthor: () => ({ name: "Someone", kind: "user" }), decideSuggestion: vi.fn(), ...review,
  } as unknown as DocumentReviewController;
  await act(async () => root.render(
    <ThreadCard thread={shownThread} review={controller} isFocused canDecide={canDecide} onFocus={vi.fn()} onAccept={vi.fn()} onSend={vi.fn()} />,
  ));
  const buttons = [...container.querySelectorAll("button")].map((button) => button.title || button.textContent);
  await act(async () => root.unmount());
  return buttons;
}

it.each([
  { who: "a writer", changesOwnThreadsOnly: false, author: "ben", status: "open", button: "Resolve" },
  { who: "a writer", changesOwnThreadsOnly: false, author: "ben", status: "resolved", button: "Reopen" },
  { who: "a reader", changesOwnThreadsOnly: true, author: "ann", status: "open", button: "Resolve" },
  { who: "a reader", changesOwnThreadsOnly: true, author: "ann", status: "resolved", button: null },
  { who: "a reader", changesOwnThreadsOnly: true, author: "ben", status: "open", button: null },
])("offers $who $button for a comment that is $status and written by $author", async ({ changesOwnThreadsOnly, author, status, button }) => {
  expect(await buttonsOf({ kind: "document", status, createdByUserId: author }, { changesOwnThreadsOnly })).toEqual(button ? [button] : []);
});

it.each([
  { who: "a writer", canDecide: true, author: "ann", buttons: ["Withdraw", "Accept"] },
  { who: "a writer", canDecide: true, author: "ben", buttons: ["Reject", "Accept"] },
  { who: "a reader", canDecide: false, author: "ann", buttons: ["Withdraw"] },
  { who: "a reader", canDecide: false, author: "ben", buttons: [] },
])("offers $who $buttons for an open suggestion by $author", async ({ canDecide, author, buttons }) => {
  const suggestion = { original: "nine", replacement: "ten", start: 0 };
  expect(await buttonsOf({ kind: "suggestion", status: "open", createdByUserId: author, suggestion }, { changesOwnThreadsOnly: !canDecide }, canDecide)).toEqual(buttons);
});

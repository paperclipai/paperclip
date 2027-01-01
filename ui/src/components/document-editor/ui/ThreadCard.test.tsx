// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { DocumentReviewController } from "../review/types";
import { ThreadCard } from "./ThreadCard";

vi.mock("./CommentComposer", () => ({ CommentComposer: () => null }));

afterEach(() => vi.unstubAllGlobals());

it.each([
  { who: "a writer", changesOwnThreadsOnly: false, author: "ben", status: "open", button: "Resolve" },
  { who: "a writer", changesOwnThreadsOnly: false, author: "ben", status: "resolved", button: "Reopen" },
  { who: "a reader", changesOwnThreadsOnly: true, author: "ann", status: "open", button: "Resolve" },
  { who: "a reader", changesOwnThreadsOnly: true, author: "ann", status: "resolved", button: null },
  { who: "a reader", changesOwnThreadsOnly: true, author: "ben", status: "open", button: null },
])("offers $who $button for a comment that is $status and written by $author", async ({ changesOwnThreadsOnly, author, status, button }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const thread = {
    id: "thread", kind: "document", status, createdByUserId: author, createdByAgentId: null, selectedText: "", comments: [], createdAt: new Date(),
  } as unknown as DocumentAnnotationThreadWithComments;
  const review = {
    threads: [thread], currentUserId: "ann", changesOwnThreadsOnly, resolveAuthor: () => ({ name: author, kind: "user" }),
  } as unknown as DocumentReviewController;
  await act(async () => root.render(
    <ThreadCard thread={thread} review={review} isFocused canDecide={false} onFocus={vi.fn()} onAccept={vi.fn()} onSend={vi.fn()} />,
  ));
  expect([...container.querySelectorAll("button")].map(({ textContent }) => textContent)).toEqual(button ? [button] : []);
  await act(async () => root.unmount());
});

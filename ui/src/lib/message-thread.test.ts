import { describe, expect, it } from "vitest";
import { patchCommentReactions, toggleReaction } from "./message-thread";
import { createReplyDraft } from "@/components/task-chat/MessageThreadControls";

describe("message reactions", () => {
  it("adds and removes only this person's reaction", () => {
    const shared = [{ emoji: "👍", actors: [{ type: "agent" as const, id: "agent", createdAt: "2026-01-01T00:00:00Z" }] }];
    const added = toggleReaction(shared, "👍", "me");
    expect(added[0]!.actors.map((actor) => actor.id)).toEqual(["agent", "me"]);
    expect(toggleReaction(added, "👍", "me")).toEqual(shared);
    expect(toggleReaction(toggleReaction([], "🎉", "me"), "🎉", "me")).toEqual([]);
  });

  it("patches a comment in every cached shape and keeps other data identical", () => {
    const other = [{ id: "b", body: "B" }];
    const pages = { pages: [other, [{ id: "a", body: "A" }]], pageParams: [null, "b"] };
    const reactions = toggleReaction([], "🎉", "me");
    const patched = patchCommentReactions(pages, "a", reactions) as typeof pages;
    expect(patched.pages[1]).toEqual([{ id: "a", body: "A", reactions }]);
    expect(patched.pages[0]).toBe(other);
    expect(patchCommentReactions({ comments: [{ id: "a", body: "A" }] }, "a", reactions)).toEqual({ comments: [{ id: "a", body: "A", reactions }] });
    expect(patchCommentReactions(pages, "missing", reactions)).toBe(pages);
  });
});

describe("reply draft", () => {
  it("keeps a send attempt's target through a retry and restores it after a rejection", () => {
    const draft = createReplyDraft();
    const target = { id: "a", authorName: "Mayer", excerpt: "Friday works." };
    draft.set(target);
    expect(draft.begin("first")).toBe("a");
    expect(draft.get()).toBeNull();
    expect(draft.begin("second")).toBeUndefined();
    expect(draft.begin("first")).toBe("a");
    draft.fail("first");
    expect(draft.get()).toBe(target);
  });
});

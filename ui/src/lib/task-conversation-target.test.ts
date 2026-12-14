import { describe, expect, it } from "vitest";
import { linkedCommentVisibility } from "./task-conversation-target";

const failed = new Error("Network request failed");

describe("linkedCommentVisibility", () => {
  it("hides the target while the separate read is pending or after it fails", () => {
    expect(linkedCommentVisibility(undefined, { error: null, isFetching: true })).toEqual({ error: null, deleted: false, hidden: true });
    expect(linkedCommentVisibility(undefined, { error: failed, isFetching: false })).toEqual({ error: failed, deleted: false, hidden: true });
  });

  it("shows a comment that earlier messages loaded even after the separate read failed", () => {
    expect(linkedCommentVisibility({ deletedAt: null }, { error: failed, isFetching: false }))
      .toEqual({ error: null, deleted: false, hidden: false });
  });

  it("prefers the loaded comment over the separate read's saved data", () => {
    expect(linkedCommentVisibility({ deletedAt: null }, { data: { deletedAt: new Date() }, error: null, isFetching: false }))
      .toEqual({ error: null, deleted: false, hidden: false });
    expect(linkedCommentVisibility({ deletedAt: new Date() }, { data: { deletedAt: null }, error: null, isFetching: false }))
      .toEqual({ error: null, deleted: true, hidden: true });
  });

  it("uses the separate read when the comment is outside the loaded window", () => {
    expect(linkedCommentVisibility(undefined, { data: { deletedAt: null }, error: null, isFetching: true }))
      .toEqual({ error: null, deleted: false, hidden: false });
    expect(linkedCommentVisibility(undefined, { data: { deletedAt: new Date() }, error: null, isFetching: false }))
      .toEqual({ error: null, deleted: true, hidden: true });
  });
});

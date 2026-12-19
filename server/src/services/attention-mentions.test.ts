import { describe, expect, it } from "vitest";
import {
  buildMentionAttentionItems,
  type MentionAttentionComment,
} from "./attention.js";

function comment(overrides: Partial<MentionAttentionComment> = {}): MentionAttentionComment {
  return {
    id: "comment-1",
    issueId: "issue-1",
    body: "nothing here",
    authorAgentId: null,
    authorUserId: null,
    authorAgentName: null,
    authorUserLabel: null,
    issueIdentifier: "TES-42",
    issueTitle: "Publish forecast",
    issueStatus: "todo",
    createdAt: new Date("2026-09-01T10:00:00.000Z"),
    updatedAt: new Date("2026-09-01T10:00:00.000Z"),
    ...overrides,
  };
}

const base = {
  companyId: "company-1",
  prefix: "TES",
  userId: "user-1",
};

describe("mention attention items", () => {
  it("builds an item for comments that mention the viewer", () => {
    const items = buildMentionAttentionItems({
      ...base,
      comments: [
        comment({ id: "c1", body: "Hey [@tejas](user://user-1), review this." }),
        comment({ id: "c2", body: "No mentions at all." }),
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      companyId: "company-1",
      sourceKind: "mention",
      whyNow: "You were mentioned in a comment.",
      severity: "low",
      inlineResolvable: false,
      dedupKey: "mention:c1:user-1",
      decisionVerbs: [],
    });
    expect(items[0]?.subject).toMatchObject({
      kind: "mention",
      id: "c1:user-1",
      identifier: "TES-42",
      href: "/TES/issues/TES-42",
      metadata: { issueId: "issue-1", commentId: "c1" },
    });
    expect(items[0]?.relatedIssue).toMatchObject({
      kind: "issue",
      id: "issue-1",
      identifier: "TES-42",
      href: "/TES/issues/TES-42",
    });
    expect(items[0]?.detail).toMatchObject({
      kind: "mention",
      commentId: "c1",
      authorLabel: null,
    });
    expect(typeof (items[0]?.detail as { commentExcerpt?: unknown })?.commentExcerpt).toBe("string");
  });

  it("attributes agent authors and skips self-mentions", () => {
    const items = buildMentionAttentionItems({
      ...base,
      comments: [
        comment({
          id: "c3",
          body: "[@tejas](user://user-1) look",
          authorAgentId: "agent-9",
          authorAgentName: "Fable",
        }),
        comment({
          id: "c4",
          body: "note to self [@me](user://user-1)",
          authorUserId: "user-1",
        }),
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.whyNow).toBe("Fable mentioned you in a comment.");
    expect(items[0]?.detail).toMatchObject({ authorLabel: "Fable" });
  });

  it("attributes human authors by resolved label", () => {
    const items = buildMentionAttentionItems({
      ...base,
      comments: [
        comment({
          id: "c5",
          body: "[@tejas](user://user-1) please see",
          authorUserId: "user-9",
          authorUserLabel: "Tejas G",
        }),
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.whyNow).toBe("Tejas G mentioned you in a comment.");
    expect(items[0]?.detail).toMatchObject({ authorLabel: "Tejas G" });
  });

  it("falls back to the issue id when no identifier exists", () => {
    const items = buildMentionAttentionItems({
      ...base,
      comments: [comment({ issueIdentifier: null, body: "[x](user://user-1)" })],
    });
    expect(items[0]?.subject.href).toBe("/TES/issues/issue-1");
  });

  it("accepts the alternate mention link forms and rejects malformed bodies", () => {
    const items = buildMentionAttentionItems({
      ...base,
      comments: [
        comment({ id: "c6", body: "ask [@t](user:///user-1) now" }),
        comment({ id: "c7", body: "ask [@t](user://tejas@user-1) now" }),
        comment({ id: "c8", body: "ask [@t](user://user-2) not you" }),
        comment({ id: "c9", body: "ask [@t](user://user-1" }),
      ],
    });
    expect(items.map((item) => item.dedupKey)).toEqual(["mention:c6:user-1", "mention:c7:user-1"]);
  });
  it("keys each mentioned recipient separately", () => {
    const body = "hi [@a](user://user-1) and [@b](user://user-2)";
    const first = buildMentionAttentionItems({
      companyId: "company-1",
      prefix: "TES",
      userId: "user-1",
      comments: [comment({ id: "c1", body })],
    });
    const second = buildMentionAttentionItems({
      companyId: "company-1",
      prefix: "TES",
      userId: "user-2",
      comments: [comment({ id: "c1", body })],
    });
    expect(first[0]?.dedupKey).toBe("mention:c1:user-1");
    expect(second[0]?.dedupKey).toBe("mention:c1:user-2");
    expect(first[0]?.subject.id).toBe("c1:user-1");
    expect(second[0]?.subject.id).toBe("c1:user-2");
  });
});
import { describe, expect, it } from "vitest";
import type { TaskChatItem } from "../task-chat/task-chat-model";
import { describeSelection, selectionAsMarkdown, shareRefsForItem } from "./share-items";

const COMMENT = "11111111-1111-4111-8111-111111111111";
const DOC = "22222222-2222-4222-8222-222222222222";
const PR = "33333333-3333-4333-8333-333333333333";

const message = (over: Partial<Extract<TaskChatItem, { kind: "message" }>> = {}): TaskChatItem => ({
  id: COMMENT,
  kind: "message",
  author: "agent",
  authorName: "Designer",
  text: "The cap-led cover adds one spot colour.",
  ...over,
});
const resource = (over: Record<string, unknown>): TaskChatItem =>
  ({ kind: "protocol", surface: "resource", title: "print-brief", subtitle: "Document", href: null, ...over }) as TaskChatItem;

describe("share items", () => {
  it("shares a saved message as its comment and skips ones still being sent", () => {
    expect(shareRefsForItem(message())).toEqual([{ type: "comment", id: COMMENT }]);
    expect(shareRefsForItem(message({ optimistic: "pending" }))).toEqual([]);
    expect(shareRefsForItem(message({ id: "client-123" }))).toEqual([]);
  });

  it("shares document and work product rows by their record id", () => {
    expect(shareRefsForItem(resource({ id: `resource:document:${DOC}`, resourceKind: "document", document: { id: DOC, key: "print-brief" } }))).toEqual([
      { type: "document", id: DOC },
    ]);
    expect(shareRefsForItem(resource({ id: `resource:deliverable:${PR}`, resourceKind: "deliverable", workProduct: { id: PR } }))).toEqual([
      { type: "work_product", id: PR },
    ]);
    expect(shareRefsForItem({ id: "t1", kind: "thinking", lines: [] } as unknown as TaskChatItem)).toEqual([]);
  });

  it("names attachments and artifacts in copied text instead of dropping them silently", () => {
    const text = selectionAsMarkdown(
      [
        message(),
        resource({ id: `resource:document:${DOC}`, resourceKind: "document", document: { id: DOC, key: "print-brief" } }),
        resource({ id: `resource:deliverable:${PR}`, resourceKind: "deliverable", title: "Swap the hero", subtitle: "Pull request", workProduct: { id: PR } }),
      ],
      {
        authorName: (item) => item.authorName ?? "Someone",
        attachmentsByComment: new Map([[COMMENT, [{ name: "Print cost sheet.csv", contentType: "text/csv" }]]]),
      },
    );
    expect(text).toBe(
      [
        "**Designer**\n\nThe cap-led cover adds one spot colour.\n\n(Attachment: Print cost sheet.csv, CSV)",
        "(Artifact: print-brief.md, Markdown)",
        "(Artifact: Swap the hero, Pull request)",
      ].join("\n\n---\n\n"),
    );
  });

  it("describes a selection by messages and artifacts", () => {
    expect(describeSelection([message()])).toBe("1 message");
    expect(describeSelection([message(), message({ id: "x" }), resource({ id: "r" })])).toBe("2 messages and 1 artifact");
  });
});

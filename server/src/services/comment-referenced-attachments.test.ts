import { describe, expect, it, vi } from "vitest";
import {
  extractReferencedAttachmentIds,
  loadReferencedAttachmentsForComments,
  withCommentReferencedAttachments,
} from "./comment-referenced-attachments.js";

const DARK_ID = "2db7d97b-23ba-4015-a714-ef6881bc9926";
const LIGHT_ID = "659dd6a3-3995-475e-806b-0f08bb3b0b68";
const PRIVATE_ID = "99999999-9999-4999-8999-999999999999";

function createFakeDb(rows: Array<Record<string, unknown>>) {
  const where = vi.fn().mockResolvedValue(rows);
  const secondJoin = vi.fn().mockReturnValue({ where });
  const firstJoin = vi.fn().mockReturnValue({ innerJoin: secondJoin });
  const from = vi.fn().mockReturnValue({ innerJoin: firstJoin });
  const select = vi.fn().mockReturnValue({ from });
  return { db: { select } as never, select };
}

describe("extractReferencedAttachmentIds", () => {
  it("extracts unique lowercase UUIDs from attachment content links in document order", () => {
    const body = [
      `([dark mode](/api/attachments/${DARK_ID.toUpperCase()}/content), [light mode](/api/attachments/${LIGHT_ID}/content?size=512))`,
      `repeat: [again](/api/attachments/${DARK_ID}/content?download=1)`,
      "non-uuid: [bad](/api/attachments/not-a-uuid/content)",
      "external: [other](https://example.com/foo.png)",
    ].join("\n");

    expect(extractReferencedAttachmentIds(body)).toEqual([DARK_ID, LIGHT_ID]);
  });

  it("returns empty array when no attachment content links are present", () => {
    expect(extractReferencedAttachmentIds("Just plain text and [a link](/PAP/issues/PAP-1)")).toEqual([]);
  });
});

describe("loadReferencedAttachmentsForComments", () => {
  it("skips database queries when comments contain no attachment URLs", async () => {
    const { db, select } = createFakeDb([]);
    const filterReadableIssues = vi.fn();

    const result = await loadReferencedAttachmentsForComments(
      db,
      "company-1",
      [{ id: "c1", body: "Hello world" }],
      { authorizedIssueIds: new Set(["chat-issue"]), filterReadableIssues },
    );

    expect(result.size).toBe(0);
    expect(select).not.toHaveBeenCalled();
    expect(filterReadableIssues).not.toHaveBeenCalled();
  });

  it("resolves readable cross-task attachments while hiding attachments from unreadable private issues", async () => {
    const { db, select } = createFakeDb([
      {
        id: DARK_ID,
        issueId: "child-task-1",
        contentType: "image/png",
        byteSize: 2048,
        originalFilename: "dark-mode.png",
        issueCompanyId: "company-1",
        issueProjectId: "proj-1",
        issueParentId: null,
        issueAssigneeAgentId: "agent-1",
        issueAssigneeUserId: null,
        issueStatus: "done",
        issueOriginKind: null,
        issueOriginId: null,
        issueResponsibleUserId: "user-1",
      },
      {
        id: LIGHT_ID,
        issueId: "chat-issue",
        contentType: "image/png",
        byteSize: 1024,
        originalFilename: "light-mode.png",
        issueCompanyId: "company-1",
        issueProjectId: null,
        issueParentId: null,
        issueAssigneeAgentId: "agent-1",
        issueAssigneeUserId: null,
        issueStatus: "in_review",
        issueOriginKind: null,
        issueOriginId: null,
        issueResponsibleUserId: "user-1",
      },
      {
        id: PRIVATE_ID,
        issueId: "private-task-2",
        contentType: "image/png",
        byteSize: 4096,
        originalFilename: "secret.png",
        issueCompanyId: "company-1",
        issueProjectId: null,
        issueParentId: null,
        issueAssigneeAgentId: "agent-2",
        issueAssigneeUserId: null,
        issueStatus: "in_progress",
        issueOriginKind: null,
        issueOriginId: null,
        issueResponsibleUserId: "user-2",
      },
    ]);

    const filterReadableIssues = vi.fn(
      async (issues: ReadonlyArray<{ id: string }>) =>
        new Set(issues.filter((issue) => issue.id === "child-task-1").map((issue) => issue.id)),
    );

    const enriched = await withCommentReferencedAttachments(
      db,
      "company-1",
      [
        {
          id: "comment-1",
          body: `([dark mode](/api/attachments/${DARK_ID}/content), [light mode](/api/attachments/${LIGHT_ID}/content), [secret](/api/attachments/${PRIVATE_ID}/content))`,
        },
        {
          id: "comment-2",
          body: "No attachments here",
        },
      ],
      {
        authorizedIssueIds: new Set(["chat-issue"]),
        filterReadableIssues,
      },
    );

    // One batched DB query for all referenced attachments.
    expect(select).toHaveBeenCalledTimes(1);
    // `chat-issue` was already authorized; all external owning issues are checked in one batch.
    expect(filterReadableIssues).toHaveBeenCalledTimes(1);
    expect(filterReadableIssues.mock.calls[0]?.[0].map((issue) => issue.id).sort()).toEqual([
      "child-task-1",
      "private-task-2",
    ]);

    expect(enriched[0]?.referencedAttachments).toEqual([
      {
        id: DARK_ID,
        contentType: "image/png",
        byteSize: 2048,
        originalFilename: "dark-mode.png",
        contentPath: `/api/attachments/${DARK_ID}/content`,
        openPath: `/api/attachments/${DARK_ID}/content`,
        downloadPath: `/api/attachments/${DARK_ID}/content?download=1`,
      },
      {
        id: LIGHT_ID,
        contentType: "image/png",
        byteSize: 1024,
        originalFilename: "light-mode.png",
        contentPath: `/api/attachments/${LIGHT_ID}/content`,
        openPath: `/api/attachments/${LIGHT_ID}/content`,
        downloadPath: `/api/attachments/${LIGHT_ID}/content?download=1`,
      },
    ]);
    expect(enriched[1]?.referencedAttachments).toBeUndefined();
  });
});

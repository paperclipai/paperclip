import { describe, expect, it } from "vitest";
import type { IssueAttachment } from "@paperclipai/shared";
import { DESCRIPTION_ATTACHMENT_WINDOW_MS, descriptionAttachments } from "./description-attachments";

const CREATED_AT = "2026-01-05T10:00:00.000Z";
const createdMs = Date.parse(CREATED_AT);

function attachment(overrides: Partial<IssueAttachment> & { id: string }): IssueAttachment {
  const { id } = overrides;
  return {
    companyId: "company-1",
    issueId: "issue-1",
    issueCommentId: null,
    issueLevel: true,
    originatingRunId: null,
    assetId: `asset-${id}`,
    provider: "local",
    objectKey: `key-${id}`,
    contentType: "image/png",
    byteSize: 1024,
    sha256: "0".repeat(64),
    originalFilename: `${id}.png`,
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: new Date(createdMs + 2_000),
    updatedAt: new Date(createdMs + 2_000),
    contentPath: `/api/attachments/${id}/content`,
    ...overrides,
  };
}

const owner = { createdAt: CREATED_AT, createdByUserId: "user-1", createdByAgentId: null, description: "Look at this" };

describe("descriptionAttachments", () => {
  it("keeps the task-level files the creator uploaded while creating the task, oldest first", () => {
    const later = attachment({ id: "b", createdAt: new Date(createdMs + 5_000) });
    const first = attachment({ id: "a", createdAt: new Date(createdMs + 1_000) });
    expect(descriptionAttachments([later, first], owner).map((row) => row.id)).toEqual(["a", "b"]);
  });

  it("leaves out comment files, run output, other people's uploads, and later uploads", () => {
    const rows = [
      attachment({ id: "comment", issueCommentId: "comment-1", issueLevel: false }),
      // A reply draft's file: no comment yet, but not task-level either.
      attachment({ id: "draft", issueLevel: false }),
      // An older server that does not report issueLevel.
      attachment({ id: "unknown", issueLevel: undefined }),
      attachment({ id: "run", originatingRunId: "run-1", createdByUserId: null, createdByAgentId: "agent-1" }),
      attachment({ id: "other-user", createdByUserId: "user-2" }),
      attachment({ id: "late", createdAt: new Date(createdMs + DESCRIPTION_ATTACHMENT_WINDOW_MS + 1) }),
      attachment({ id: "before", createdAt: new Date(createdMs - 120_000) }),
      attachment({ id: "kept" }),
    ];
    expect(descriptionAttachments(rows, owner).map((row) => row.id)).toEqual(["kept"]);
  });

  it("leaves out files the description already shows inline", () => {
    const rows = [attachment({ id: "inline" }), attachment({ id: "chip" })];
    const result = descriptionAttachments(rows, {
      ...owner,
      description: "Here: ![shot](/api/attachments/inline/content)",
    });
    expect(result.map((row) => row.id)).toEqual(["chip"]);
  });

  it("matches agent-created tasks on the creating agent", () => {
    const rows = [
      attachment({ id: "mine", createdByUserId: null, createdByAgentId: "agent-1" }),
      attachment({ id: "user", createdByUserId: "user-1" }),
    ];
    const result = descriptionAttachments(rows, { createdAt: CREATED_AT, createdByUserId: null, createdByAgentId: "agent-1" });
    expect(result.map((row) => row.id)).toEqual(["mine"]);
  });

  it("returns nothing without a creator or a creation time", () => {
    const rows = [attachment({ id: "a" })];
    expect(descriptionAttachments(rows, { createdAt: CREATED_AT })).toEqual([]);
    expect(descriptionAttachments(rows, { createdByUserId: "user-1" })).toEqual([]);
  });
});

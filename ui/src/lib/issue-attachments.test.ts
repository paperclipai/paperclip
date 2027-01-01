import { describe, expect, it } from "vitest";
import type { IssueAttachment, IssueWorkProduct } from "@paperclipai/shared";
import {
  attachmentDownloadPath,
  buildIssueMediaGalleryItems,
  sortAttachmentsChronologically,
} from "./issue-attachments";

function makeAttachment(
  overrides: Partial<Omit<IssueAttachment, "createdAt">> & { id: string; originalFilename: string; createdAt: string | Date },
): IssueAttachment {
  const createdAt = overrides.createdAt instanceof Date ? overrides.createdAt : new Date(overrides.createdAt);
  return {
    companyId: "company-1",
    issueId: "issue-1",
    issueCommentId: null,
    assetId: `asset-${overrides.id}`,
    provider: "s3",
    objectKey: `key/${overrides.originalFilename}`,
    contentType: "image/png",
    byteSize: 1024,
    sha256: `sha-${overrides.id}`,
    createdByAgentId: "agent-1",
    createdByUserId: null,
    updatedAt: createdAt,
    contentPath: `/api/attachments/${overrides.id}/content`,
    openPath: `/api/attachments/${overrides.id}/content`,
    downloadPath: `/api/attachments/${overrides.id}/content?download=1`,
    ...overrides,
    createdAt,
  };
}

function makeMediaWorkProduct(
  overrides: {
    id: string;
    attachmentId: string;
    originalFilename: string;
    createdAt: string;
    contentType?: string;
    isPrimary?: boolean;
    title?: string;
  },
): IssueWorkProduct {
  const createdAt = new Date(overrides.createdAt);
  return {
    id: overrides.id,
    companyId: "company-1",
    projectId: null,
    issueId: "issue-1",
    executionWorkspaceId: null,
    runtimeServiceId: null,
    type: "artifact",
    provider: "paperclip",
    externalId: overrides.attachmentId,
    title: overrides.title ?? overrides.originalFilename,
    url: null,
    status: "active",
    reviewState: "none",
    isPrimary: overrides.isPrimary ?? false,
    healthStatus: "unknown",
    summary: null,
    metadata: {
      attachmentId: overrides.attachmentId,
      contentPath: `/api/attachments/${overrides.attachmentId}/content`,
      openPath: `/api/attachments/${overrides.attachmentId}/content`,
      downloadPath: `/api/attachments/${overrides.attachmentId}/content?download=1`,
      contentType: overrides.contentType ?? "image/png",
      byteSize: 1024,
      originalFilename: overrides.originalFilename,
    },
    createdByRunId: "run-1",
    createdAt,
    updatedAt: createdAt,
  };
}

describe("attachmentDownloadPath", () => {
  it("preserves blob: and data: URLs without appending ?download=1", () => {
    expect(attachmentDownloadPath({ contentPath: "blob:https://example.com/123" })).toBe(
      "blob:https://example.com/123",
    );
    expect(attachmentDownloadPath({ contentPath: "data:image/png;base64,AAAA" })).toBe(
      "data:image/png;base64,AAAA",
    );
    expect(attachmentDownloadPath({ contentPath: "/api/attachments/att-1/content" })).toBe(
      "/api/attachments/att-1/content?download=1",
    );
  });
});

describe("sortAttachmentsChronologically", () => {
  it("orders newest-first API attachments chronologically with deterministic id tie-breaker", () => {
    const a = makeAttachment({ id: "att-b", originalFilename: "b.png", createdAt: "2026-12-26T20:22:15.000Z" });
    const b = makeAttachment({ id: "att-a", originalFilename: "a.png", createdAt: "2026-12-26T20:22:15.000Z" });
    const c = makeAttachment({ id: "att-c", originalFilename: "c.png", createdAt: "2026-12-26T20:22:16.000Z" });

    expect(sortAttachmentsChronologically([c, a, b]).map((item) => item.id)).toEqual([
      "att-a",
      "att-b",
      "att-c",
    ]);
  });
});

describe("buildIssueMediaGalleryItems", () => {
  it("orders multi-run screenshots chronologically so advancing from 01-v2 goes to 02-v2 then 03-v2", () => {
    const v1FirstId = "10000000-0000-4000-8000-000000000001";
    const v1SecondId = "10000000-0000-4000-8000-000000000002";
    const v2FirstId = "20000000-0000-4000-8000-000000000001";
    const v2SecondId = "20000000-0000-4000-8000-000000000002";
    const v2ThirdId = "20000000-0000-4000-8000-000000000003";
    const v2FourthId = "20000000-0000-4000-8000-000000000004";

    // Mirrors GET /api/issues/:id/attachments (desc createdAt) on PAP-15116:
    const attachmentsNewestFirst: IssueAttachment[] = [
      makeAttachment({ id: v2FourthId, originalFilename: "04-project-settings-workspaces-v2.png", createdAt: "2026-12-26T20:22:19.314Z" }),
      makeAttachment({ id: v2ThirdId, originalFilename: "03-project-settings-context-v2.png", createdAt: "2026-12-26T20:22:18.030Z" }),
      makeAttachment({ id: v2SecondId, originalFilename: "02-project-settings-general-v2.png", createdAt: "2026-12-26T20:22:16.826Z" }),
      makeAttachment({ id: v2FirstId, originalFilename: "01-project-tasks-page-v2.png", createdAt: "2026-12-26T20:22:15.580Z" }),
      makeAttachment({ id: v1SecondId, originalFilename: "02-project-settings-general.png", createdAt: "2026-12-26T19:19:16.974Z" }),
      makeAttachment({ id: v1FirstId, originalFilename: "01-project-tasks-page.png", createdAt: "2026-12-26T19:19:15.424Z" }),
    ];

    const workProductsNewestFirst: IssueWorkProduct[] = [
      makeMediaWorkProduct({ id: "wp-v2-04", attachmentId: v2FourthId, originalFilename: "04-project-settings-workspaces-v2.png", createdAt: "2026-12-26T20:22:19.314Z", isPrimary: true }),
      makeMediaWorkProduct({ id: "wp-v2-03", attachmentId: v2ThirdId, originalFilename: "03-project-settings-context-v2.png", createdAt: "2026-12-26T20:22:18.030Z" }),
      makeMediaWorkProduct({ id: "wp-v2-02", attachmentId: v2SecondId, originalFilename: "02-project-settings-general-v2.png", createdAt: "2026-12-26T20:22:16.826Z" }),
      makeMediaWorkProduct({ id: "wp-v2-01", attachmentId: v2FirstId, originalFilename: "01-project-tasks-page-v2.png", createdAt: "2026-12-26T20:22:15.580Z" }),
      makeMediaWorkProduct({ id: "wp-v1-02", attachmentId: v1SecondId, originalFilename: "02-project-settings-general.png", createdAt: "2026-12-26T19:19:16.974Z" }),
      makeMediaWorkProduct({ id: "wp-v1-01", attachmentId: v1FirstId, originalFilename: "01-project-tasks-page.png", createdAt: "2026-12-26T19:19:15.424Z" }),
    ];

    const gallery = buildIssueMediaGalleryItems(attachmentsNewestFirst, workProductsNewestFirst);

    expect(gallery.map((item) => item.originalFilename)).toEqual([
      "01-project-tasks-page.png",
      "02-project-settings-general.png",
      "01-project-tasks-page-v2.png",
      "02-project-settings-general-v2.png",
      "03-project-settings-context-v2.png",
      "04-project-settings-workspaces-v2.png",
    ]);

    const clickedIndex = gallery.findIndex((item) => item.originalFilename === "01-project-tasks-page-v2.png");
    expect(clickedIndex).toBe(2);
    expect(gallery[clickedIndex + 1]?.originalFilename).toBe("02-project-settings-general-v2.png");
    expect(gallery[clickedIndex + 2]?.originalFilename).toBe("03-project-settings-context-v2.png");
  });

  it("orders multiple work-product-only images chronologically even when primary/newest-first", () => {
    const wpFirstAttachmentId = "30000000-0000-4000-8000-000000000001";
    const wpSecondAttachmentId = "30000000-0000-4000-8000-000000000002";
    const wpThirdAttachmentId = "30000000-0000-4000-8000-000000000003";

    const workProductsNewestFirst: IssueWorkProduct[] = [
      makeMediaWorkProduct({ id: "wp-03", attachmentId: wpThirdAttachmentId, originalFilename: "03-final.png", createdAt: "2026-12-26T20:25:03.000Z", isPrimary: true }),
      makeMediaWorkProduct({ id: "wp-02", attachmentId: wpSecondAttachmentId, originalFilename: "02-middle.png", createdAt: "2026-12-26T20:25:02.000Z" }),
      makeMediaWorkProduct({ id: "wp-01", attachmentId: wpFirstAttachmentId, originalFilename: "01-start.png", createdAt: "2026-12-26T20:25:01.000Z" }),
    ];

    const gallery = buildIssueMediaGalleryItems([], workProductsNewestFirst);

    expect(gallery.map((item) => ({ id: item.id, filename: item.originalFilename }))).toEqual([
      { id: "work-product-wp-01", filename: "01-start.png" },
      { id: "work-product-wp-02", filename: "02-middle.png" },
      { id: "work-product-wp-03", filename: "03-final.png" },
    ]);
  });

  it("interleaves work-product-only media chronologically, deduplicates shared attachments, and excludes non-media files", () => {
    const firstAttachmentId = "11111111-1111-4111-8111-111111111111";
    const videoOnlyAttachmentId = "22222222-2222-4222-8222-222222222222";
    const firstAttachment = makeAttachment({
      id: firstAttachmentId,
      originalFilename: "01-first.png",
      createdAt: "2026-12-26T19:00:00.000Z",
    });
    const pdfAttachment = makeAttachment({
      id: "att-pdf",
      originalFilename: "report.pdf",
      contentType: "application/pdf",
      createdAt: "2026-12-26T19:00:30.000Z",
    });
    const thirdAttachment = makeAttachment({
      id: "att-3",
      originalFilename: "03-third.png",
      createdAt: "2026-12-26T19:02:00.000Z",
    });
    const duplicateWorkProduct = makeMediaWorkProduct({
      id: "wp-dup",
      attachmentId: firstAttachmentId,
      originalFilename: "01-first.png",
      createdAt: "2026-12-26T19:00:00.000Z",
      isPrimary: true,
    });
    const middleVideoWorkProduct = makeMediaWorkProduct({
      id: "wp-video",
      attachmentId: videoOnlyAttachmentId,
      originalFilename: "02-demo.mp4",
      contentType: "video/mp4",
      createdAt: "2026-12-26T19:01:00.000Z",
    });

    const gallery = buildIssueMediaGalleryItems(
      [thirdAttachment, pdfAttachment, firstAttachment],
      [middleVideoWorkProduct, duplicateWorkProduct],
    );

    expect(gallery.map((item) => ({ id: item.id, filename: item.originalFilename }))).toEqual([
      { id: firstAttachmentId, filename: "01-first.png" },
      { id: "work-product-wp-video", filename: "02-demo.mp4" },
      { id: "att-3", filename: "03-third.png" },
    ]);
    expect(gallery[0]?.assetId).toBe(`asset-${firstAttachmentId}`);
  });
});

// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { IssueWorkProduct } from "@paperclipai/shared";
import { IssueOutputSection } from "./IssueOutputSection";

function makeImageWorkProduct(
  id: string,
  attachmentId: string,
  filename: string,
  isPrimary: boolean,
): IssueWorkProduct {
  const now = new Date("2026-08-01T12:00:00Z");
  const contentPath = `/api/attachments/${attachmentId}/content`;
  return {
    id,
    companyId: "company-1",
    projectId: null,
    issueId: "issue-1",
    executionWorkspaceId: null,
    runtimeServiceId: null,
    type: "artifact",
    provider: "paperclip",
    externalId: id,
    title: filename,
    url: contentPath,
    status: "active",
    reviewState: "none",
    isPrimary,
    healthStatus: "unknown",
    summary: null,
    metadata: {
      attachmentId,
      contentPath,
      openPath: contentPath,
      downloadPath: `${contentPath}?download=1`,
      contentType: "image/png",
      byteSize: 2048,
      originalFilename: filename,
    },
    createdByRunId: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe("IssueOutputSection & OutputPrimaryCard image thumbnails", () => {
  it("requests ?size=512 for primary image previews and ?size=256 for secondary grid previews while keeping open/download full-res", () => {
    const primaryId = "11111111-1111-4111-8111-111111111111";
    const secondaryId = "22222222-2222-4222-8222-222222222222";
    const workProducts = [
      makeImageWorkProduct("wp-1", primaryId, "primary.png", true),
      makeImageWorkProduct("wp-2", secondaryId, "secondary.png", false),
    ];

    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <IssueOutputSection workProducts={workProducts} />,
    );

    const primaryImg = container.querySelector<HTMLImageElement>('img[alt="primary.png"]');
    expect(primaryImg?.getAttribute("src")).toBe(`/api/attachments/${primaryId}/content?size=512`);
    expect(primaryImg?.getAttribute("loading")).toBe("lazy");
    expect(primaryImg?.getAttribute("decoding")).toBe("async");

    const secondaryImg = container.querySelector<HTMLImageElement>('img[alt="secondary.png"]');
    expect(secondaryImg?.getAttribute("src")).toBe(`/api/attachments/${secondaryId}/content?size=256`);
    expect(secondaryImg?.getAttribute("loading")).toBe("lazy");
    expect(secondaryImg?.getAttribute("decoding")).toBe("async");

    // Open and Download links stay pointed at full-resolution URLs
    const primaryOpenLink = container.querySelector<HTMLAnchorElement>('a[aria-label="Open primary.png"]');
    expect(primaryOpenLink?.getAttribute("href")).toBe(`/api/attachments/${primaryId}/content`);
    const primaryDownloadLink = container.querySelector<HTMLAnchorElement>('a[aria-label="Download primary.png"]');
    expect(primaryDownloadLink?.getAttribute("href")).toBe(`/api/attachments/${primaryId}/content?download=1`);
    const secondaryOpenLink = container.querySelector<HTMLAnchorElement>('a[aria-label="Open secondary.png"]');
    expect(secondaryOpenLink?.getAttribute("href")).toBe(`/api/attachments/${secondaryId}/content`);
  });

  it("also requests ?size=512 when OutputPrimaryCard renders with onMediaClick", () => {
    const primaryId = "11111111-1111-4111-8111-111111111111";
    const workProducts = [
      makeImageWorkProduct("wp-1", primaryId, "primary.png", true),
    ];

    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <IssueOutputSection workProducts={workProducts} onMediaClick={vi.fn()} />,
    );

    const primaryImg = container.querySelector<HTMLImageElement>('img[alt="primary.png"]');
    expect(primaryImg?.getAttribute("src")).toBe(`/api/attachments/${primaryId}/content?size=512`);
    expect(primaryImg?.getAttribute("loading")).toBe("lazy");
    expect(primaryImg?.getAttribute("decoding")).toBe("async");
  });
});

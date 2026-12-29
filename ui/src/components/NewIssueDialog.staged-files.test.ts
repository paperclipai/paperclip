// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { issuesApi } from "../api/issues";
import { addStagedFilesToIssue, clearCreateUploadReceipts } from "./NewIssueDialog";
import type { StagedIssueFile } from "../lib/staged-issue-files";

describe("addStagedFilesToIssue", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearCreateUploadReceipts("idem-large-video");
    clearCreateUploadReceipts("idem-failed-video");
    clearCreateUploadReceipts("idem-legacy-resume");
  });

  it("hashes only bounded slices for large videos instead of reading the entire file into memory", async () => {
    const uploadSpy = vi.spyOn(issuesApi, "uploadAttachment").mockResolvedValue({
      id: "att-1",
      companyId: "company-1",
      issueId: "issue-1",
      issueCommentId: null,
      assetId: "asset-1",
      provider: "local_disk",
      objectKey: "issues/issue-1/recording.mov",
      contentType: "video/quicktime",
      byteSize: 15 * 1024 * 1024,
      sha256: "abc",
      originalFilename: "recording.mov",
      createdByAgentId: null,
      createdByUserId: "user-1",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      contentPath: "/api/attachments/att-1/content",
    } as never);

    const readSizes: number[] = [];
    const originalReadAsArrayBuffer = FileReader.prototype.readAsArrayBuffer;
    vi.spyOn(FileReader.prototype, "readAsArrayBuffer").mockImplementation(function (this: FileReader, blob: Blob) {
      readSizes.push(blob.size);
      return originalReadAsArrayBuffer.call(this, blob);
    });

    const largeVideo = new File([new Uint8Array(15 * 1024 * 1024)], "recording.mov", {
      type: "video/quicktime",
      lastModified: 1_700_000_000_000,
    });
    const stagedFiles: StagedIssueFile[] = [
      { id: "video-1", file: largeVideo, kind: "attachment" },
    ];

    const failures = await addStagedFilesToIssue({
      companyId: "company-1",
      issueId: "issue-1",
      stagedFiles,
      idempotencyKey: "idem-large-video",
    });

    expect(failures).toEqual([]);
    expect(uploadSpy).toHaveBeenCalledWith("company-1", "issue-1", largeVideo, null, { issueLevel: true });
    expect(readSizes.length).toBeGreaterThan(0);
    expect(Math.max(...readSizes)).toBeLessThanOrEqual(128 * 1024);
  });

  it("preserves the server error reason when a staged video fails to upload", async () => {
    vi.spyOn(issuesApi, "uploadAttachment").mockRejectedValue(
      new ApiError("Attachment is larger than the 100 MB limit", 422, {
        error: "Attachment is larger than the 100 MB limit",
      }),
    );

    const video = new File([new Uint8Array(1024)], "recording.mov", {
      type: "video/quicktime",
      lastModified: 1_700_000_000_000,
    });
    const stagedFiles: StagedIssueFile[] = [
      { id: "video-1", file: video, kind: "attachment" },
    ];

    const failures = await addStagedFilesToIssue({
      companyId: "company-1",
      issueId: "issue-1",
      stagedFiles,
      idempotencyKey: "idem-failed-video",
    });

    expect(failures).toEqual([
      {
        name: "recording.mov",
        reason: "Attachment is larger than the 100 MB limit",
      },
    ]);
  });

  it("recognizes legacy full-file receipts when resuming a 2-10 MB upload after upgrade", async () => {
    const uploadSpy = vi.spyOn(issuesApi, "uploadAttachment").mockResolvedValue({} as never);
    const bytes = new Uint8Array(3 * 1024 * 1024);
    bytes[0] = 0x55;
    bytes[bytes.length - 1] = 0xaa;
    const video = new File([bytes], "clip.mov", {
      type: "video/quicktime",
      lastModified: 1_700_000_000_000,
    });
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const legacyHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const legacyIdentity = JSON.stringify([`attachment::clip.mov:${video.size}:${video.lastModified}`, legacyHash]);
    localStorage.setItem("paperclip:issue-draft:create-uploads:idem-legacy-resume", JSON.stringify([legacyIdentity]));

    const failures = await addStagedFilesToIssue({
      companyId: "company-1",
      issueId: "issue-1",
      stagedFiles: [{ id: "video-1", file: video, kind: "attachment" }],
      idempotencyKey: "idem-legacy-resume",
    });

    expect(failures).toEqual([]);
    expect(uploadSpy).not.toHaveBeenCalled();
  });
});

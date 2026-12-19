import type { CompanyArtifact } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { artifactDocumentKey, artifactPreviewKind } from "./ArtifactPreview";

const base: CompanyArtifact = {
  id: "a1", source: "attachment", mediaKind: "image", title: "mockup.png", previewText: null,
  contentType: "image/png", contentPath: "/api/attachments/a1/content", openPath: null, downloadPath: null,
  issue: { id: "i1", identifier: "PAP-1", title: "Task" }, project: null, createdByAgent: null,
  updatedAt: "2026-12-08T09:00:00.000Z", href: "/PAP/issues/PAP-1#attachment-a1",
};

describe("artifactPreviewKind", () => {
  it("previews pictures and video in the gallery", () => {
    expect(artifactPreviewKind(base)).toBe("media");
    expect(artifactPreviewKind({ ...base, mediaKind: "video", contentType: "video/mp4" })).toBe("media");
    expect(artifactPreviewKind({ ...base, contentPath: null })).toBeNull();
  });

  it("previews task documents and this app's text files as text", () => {
    const doc = { ...base, source: "document" as const, mediaKind: "document" as const, contentType: "text/markdown", contentPath: null, href: "/PAP/issues/PAP-1#document-launch-plan" };
    expect(artifactPreviewKind(doc)).toBe("text");
    expect(artifactDocumentKey(doc)).toBe("launch-plan");
    expect(artifactPreviewKind({ ...base, mediaKind: "text", contentType: "text/plain" })).toBe("text");
  });

  it("opens other files, and text it cannot fetch safely, on their task", () => {
    expect(artifactPreviewKind({ ...base, mediaKind: "file", contentType: "application/pdf" })).toBeNull();
    expect(artifactPreviewKind({ ...base, mediaKind: "text", contentType: "text/plain", contentPath: "https://example.com/notes.txt" })).toBeNull();
    expect(artifactDocumentKey({ ...base, source: "document", href: "/PAP/issues/PAP-1" })).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { findAttachmentViewer, hostPreviewsAttachment, matchesAttachmentViewer } from "./attachment-viewer";

const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const slot = { type: "attachmentViewer" as const, attachmentMatch: { contentTypes: [docx], extensions: [".docx", ".dotx"], maxBytes: 1000 } };

describe("matchesAttachmentViewer", () => {
  it.each([
    [{ contentType: docx, originalFilename: "report", byteSize: 10 }, true],
    [{ contentType: `${docx.toUpperCase()}; charset=binary`, originalFilename: null, byteSize: 10 }, true],
    [{ contentType: "application/octet-stream", originalFilename: "Plan.DOCX", byteSize: 10 }, true],
    [{ contentType: "application/octet-stream", originalFilename: "template.dotx ", byteSize: 1000 }, true],
    [{ contentType: "application/pdf", originalFilename: "report.pdf", byteSize: 10 }, false],
    [{ contentType: "application/octet-stream", originalFilename: "report.docx.exe", byteSize: 10 }, false],
    [{ contentType: docx, originalFilename: "report.docx", byteSize: 1001 }, false],
    [{ contentType: docx, originalFilename: "report.docx", byteSize: null }, false],
  ])("matches %j: %s", (attachment, expected) => {
    expect(matchesAttachmentViewer(slot, attachment)).toBe(expected);
  });

  it("accepts any size when the slot sets no limit", () => {
    expect(matchesAttachmentViewer({ ...slot, attachmentMatch: { extensions: [".docx"] } }, { contentType: "", originalFilename: "a.docx", byteSize: null })).toBe(true);
  });

  it("ignores other slot types and slots without a match", () => {
    expect(matchesAttachmentViewer({ type: "detailTab", attachmentMatch: slot.attachmentMatch }, { contentType: docx, byteSize: 10 })).toBe(false);
    expect(matchesAttachmentViewer({ type: "attachmentViewer" }, { contentType: docx, byteSize: 10 })).toBe(false);
  });
});

describe("findAttachmentViewer", () => {
  const first = { ...slot, id: "first" };
  const second = { ...slot, id: "second" };
  const everything = { type: "attachmentViewer" as const, id: "all", attachmentMatch: { extensions: [".txt", ".md", ".png", ".mp4", ".docx"] } };

  it("returns the first matching slot in the given order", () => {
    expect(findAttachmentViewer([{ ...slot, id: "pdf", attachmentMatch: { contentTypes: ["application/pdf"] } }, first, second], { contentType: docx, byteSize: 10 })?.id).toBe("first");
  });

  it.each([
    ["notes.txt", "text/plain"],
    ["README.md", "text/markdown"],
    ["shot.png", "image/png"],
    ["clip.mp4", "video/mp4"],
  ])("leaves %s to the core preview", (originalFilename, contentType) => {
    expect(hostPreviewsAttachment({ contentType, originalFilename })).toBe(true);
    expect(findAttachmentViewer([everything], { contentType, originalFilename, byteSize: 10 })).toBeNull();
  });

  it("offers files the core cannot preview to a viewer", () => {
    expect(hostPreviewsAttachment({ contentType: docx, originalFilename: "plan.docx" })).toBe(false);
    expect(findAttachmentViewer([everything], { contentType: docx, originalFilename: "plan.docx", byteSize: 10 })?.id).toBe("all");
  });
});

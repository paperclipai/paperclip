import { describe, it, expect } from "vitest";
import {
  DEFAULT_ALLOWED_TYPES,
  formatAttachmentSize,
  INLINE_ATTACHMENT_TYPES,
  inferOfficeAttachmentContentTypeFromFilename,
  isInlineAttachmentContentType,
  matchesContentType,
  MAX_ATTACHMENT_BYTES,
  MAX_RECORD_ATTACHMENT_BYTES,
  MAX_VIDEO_ATTACHMENT_BYTES,
  normalizeContentType,
  normalizeUploadAttachmentContentType,
  parseAllowedTypes,
} from "../attachment-types.js";

describe("parseAllowedTypes", () => {
  it("returns default image types when input is undefined", () => {
    expect(parseAllowedTypes(undefined)).toEqual([...DEFAULT_ALLOWED_TYPES]);
  });

  it("returns default image types when input is empty string", () => {
    expect(parseAllowedTypes("")).toEqual([...DEFAULT_ALLOWED_TYPES]);
  });

  it("parses comma-separated types", () => {
    expect(parseAllowedTypes("image/*,application/pdf")).toEqual([
      "image/*",
      "application/pdf",
    ]);
  });

  it("trims whitespace", () => {
    expect(parseAllowedTypes(" image/png , application/pdf ")).toEqual([
      "image/png",
      "application/pdf",
    ]);
  });

  it("lowercases entries", () => {
    expect(parseAllowedTypes("Application/PDF")).toEqual(["application/pdf"]);
  });

  it("filters empty segments", () => {
    expect(parseAllowedTypes("image/png,,application/pdf,")).toEqual([
      "image/png",
      "application/pdf",
    ]);
  });
});

describe("matchesContentType", () => {
  it("matches exact types", () => {
    const patterns = ["application/pdf", "image/png"];
    expect(matchesContentType("application/pdf", patterns)).toBe(true);
    expect(matchesContentType("image/png", patterns)).toBe(true);
    expect(matchesContentType("text/plain", patterns)).toBe(false);
  });

  it("matches /* wildcard patterns", () => {
    const patterns = ["image/*"];
    expect(matchesContentType("image/png", patterns)).toBe(true);
    expect(matchesContentType("image/jpeg", patterns)).toBe(true);
    expect(matchesContentType("image/svg+xml", patterns)).toBe(true);
    expect(matchesContentType("application/pdf", patterns)).toBe(false);
  });

  it("matches .* wildcard patterns", () => {
    const patterns = ["application/vnd.openxmlformats-officedocument.*"];
    expect(
      matchesContentType(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        patterns,
      ),
    ).toBe(true);
    expect(
      matchesContentType(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        patterns,
      ),
    ).toBe(true);
    expect(matchesContentType("application/pdf", patterns)).toBe(false);
  });

  it("is case-insensitive", () => {
    const patterns = ["application/pdf"];
    expect(matchesContentType("APPLICATION/PDF", patterns)).toBe(true);
    expect(matchesContentType("Application/Pdf", patterns)).toBe(true);
  });

  it("combines exact and wildcard patterns", () => {
    const patterns = ["image/*", "application/pdf", "text/*"];
    expect(matchesContentType("image/webp", patterns)).toBe(true);
    expect(matchesContentType("application/pdf", patterns)).toBe(true);
    expect(matchesContentType("text/csv", patterns)).toBe(true);
    expect(matchesContentType("application/zip", patterns)).toBe(false);
  });

  it("handles plain * as allow-all wildcard for valid MIME types", () => {
    const patterns = ["*"];
    expect(matchesContentType("image/png", patterns)).toBe(true);
    expect(matchesContentType("application/pdf", patterns)).toBe(true);
    expect(matchesContentType("text/plain", patterns)).toBe(true);
    expect(matchesContentType("application/zip", patterns)).toBe(true);
    expect(matchesContentType("", patterns)).toBe(false);
    expect(matchesContentType("not-a-valid-mime", patterns)).toBe(false);
    expect(matchesContentType("text/plain; charset=utf-8", patterns)).toBe(false);
  });

  it("allows arbitrary file types including text/vtt and octet-stream by default", () => {
    expect(DEFAULT_ALLOWED_TYPES).toEqual(["*"]);
    for (const contentType of [
      "text/vtt",
      "application/octet-stream",
      "application/x-yaml",
      "application/javascript",
      "application/xml",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "audio/mpeg",
      "image/png",
    ]) {
      expect(matchesContentType(contentType, [...DEFAULT_ALLOWED_TYPES])).toBe(true);
    }
  });
});

describe("normalizeContentType", () => {
  it("lowercases and trims explicit types", () => {
    expect(normalizeContentType(" Application/Zip ")).toBe("application/zip");
  });

  it("normalizes provider Content-Type header parameters to the MIME essence", () => {
    expect(normalizeContentType(" Text/Plain ; charset=utf-8 ")).toBe(
      "text/plain",
    );
    expect(normalizeContentType("image/svg+xml; charset=utf-8")).toBe(
      "image/svg+xml",
    );
  });

  it("falls back to octet-stream when the type is missing", () => {
    expect(normalizeContentType(undefined)).toBe("application/octet-stream");
    expect(normalizeContentType("")).toBe("application/octet-stream");
  });
});

describe("inferOfficeAttachmentContentTypeFromFilename", () => {
  it("infers common Office content types from filenames", () => {
    expect(inferOfficeAttachmentContentTypeFromFilename("notes.docx")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(inferOfficeAttachmentContentTypeFromFilename("raw-data.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(inferOfficeAttachmentContentTypeFromFilename("deck.pptx")).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(inferOfficeAttachmentContentTypeFromFilename("legacy.doc")).toBe("application/msword");
    expect(inferOfficeAttachmentContentTypeFromFilename("legacy.xls")).toBe("application/vnd.ms-excel");
    expect(inferOfficeAttachmentContentTypeFromFilename("legacy.ppt")).toBe("application/vnd.ms-powerpoint");
  });

  it("infers OpenDocument content types from filenames", () => {
    expect(inferOfficeAttachmentContentTypeFromFilename("notes.odt")).toBe(
      "application/vnd.oasis.opendocument.text",
    );
    expect(inferOfficeAttachmentContentTypeFromFilename("Budget.ODS")).toBe(
      "application/vnd.oasis.opendocument.spreadsheet",
    );
    expect(inferOfficeAttachmentContentTypeFromFilename("deck.odp")).toBe(
      "application/vnd.oasis.opendocument.presentation",
    );
  });

  it("does not infer unknown extensions", () => {
    expect(inferOfficeAttachmentContentTypeFromFilename("payload.bin")).toBeNull();
    expect(inferOfficeAttachmentContentTypeFromFilename(undefined)).toBeNull();
  });
});

describe("normalizeUploadAttachmentContentType", () => {
  it("keeps explicit content types unchanged", () => {
    expect(
      normalizeUploadAttachmentContentType({
        contentType: "application/pdf",
        originalFilename: "raw-data.xlsx",
      }),
    ).toBe("application/pdf");
  });

  it("infers Office content type for generic binary uploads", () => {
    expect(
      normalizeUploadAttachmentContentType({
        contentType: "application/octet-stream",
        originalFilename: "raw-data.xlsx",
      }),
    ).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  });

  it("keeps generic binary uploads generic when the inferred Office type is not allowed", () => {
    expect(
      normalizeUploadAttachmentContentType({
        contentType: "application/octet-stream",
        originalFilename: "raw-data.xlsx",
        isAllowedContentType: (contentType) => contentType === "application/octet-stream",
      }),
    ).toBe("application/octet-stream");
  });

  it("keeps generic binary uploads generic for unknown filenames", () => {
    expect(
      normalizeUploadAttachmentContentType({
        contentType: "application/octet-stream",
        originalFilename: "payload.bin",
      }),
    ).toBe("application/octet-stream");
  });

  it("keeps non-Office generic binary downloads generic unless inferCommonExtensions is enabled", () => {
    expect(
      normalizeUploadAttachmentContentType({
        contentType: "application/octet-stream",
        originalFilename: "sample.txt",
      }),
    ).toBe("application/octet-stream");
    expect(
      normalizeUploadAttachmentContentType({
        contentType: "application/octet-stream",
        originalFilename: "sample.txt",
        inferCommonExtensions: true,
      }),
    ).toBe("text/plain");
    expect(
      normalizeUploadAttachmentContentType({
        contentType: "application/octet-stream",
        originalFilename: "diagram.svg",
        inferCommonExtensions: true,
      }),
    ).toBe("image/svg+xml");
    expect(
      normalizeUploadAttachmentContentType({
        contentType: "",
        originalFilename: "captions.vtt",
        inferCommonExtensions: true,
      }),
    ).toBe("text/vtt");
  });
});

describe("isInlineAttachmentContentType", () => {
  it("allows the configured inline-safe types while excluding active web and XML image types", () => {
    for (const contentType of [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "application/pdf",
      "text/plain",
      "text/markdown",
      "video/mp4",
    ]) {
      expect(isInlineAttachmentContentType(contentType)).toBe(true);
    }
    for (const unsafeType of [
      "image/svg+xml",
      "image/svg+xml; charset=utf-8",
      "image/x-svg+xml",
      "text/html",
      "application/javascript",
      "text/javascript",
      "application/xhtml+xml",
      "text/xml",
      "application/xml",
      "text/vtt",
      "application/zip",
      "application/octet-stream",
    ]) {
      expect(isInlineAttachmentContentType(unsafeType)).toBe(false);
    }
    expect(INLINE_ATTACHMENT_TYPES).not.toContain("image/*");
    expect(INLINE_ATTACHMENT_TYPES).not.toContain("text/html");
  });

  it("rejects text/markdown because browsers cannot render it inline", () => {
    expect(INLINE_ATTACHMENT_TYPES).not.toContain("text/markdown");
    expect(isInlineAttachmentContentType("text/markdown")).toBe(false);
  });
});

describe("formatAttachmentSize", () => {
  it("renders the default deployment cap as a round gigabyte figure", () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(1024 * 1024 * 1024);
    expect(formatAttachmentSize(MAX_ATTACHMENT_BYTES)).toBe("1 GB");
    expect(MAX_VIDEO_ATTACHMENT_BYTES).toBe(1024 * 1024 * 1024);
    expect(formatAttachmentSize(MAX_VIDEO_ATTACHMENT_BYTES)).toBe("1 GB");
    expect(MAX_RECORD_ATTACHMENT_BYTES).toBe(1024 * 1024 * 1024);
    expect(formatAttachmentSize(MAX_RECORD_ATTACHMENT_BYTES)).toBe("1 GB");
  });

  it("keeps one decimal place for fractional sizes and drops a trailing .0", () => {
    expect(formatAttachmentSize(10.5 * 1024 * 1024)).toBe("10.5 MB");
    expect(formatAttachmentSize(1024 * 1024)).toBe("1 MB");
    expect(formatAttachmentSize(2.25 * 1024 * 1024)).toBe("2.3 MB");
  });

  it("renders sub-megabyte values in kilobytes", () => {
    expect(formatAttachmentSize(1024)).toBe("1 KB");
    expect(formatAttachmentSize(512 * 1024)).toBe("512 KB");
    expect(formatAttachmentSize(1536)).toBe("1.5 KB");
  });

  it("steps up to gigabytes for very large caps", () => {
    expect(formatAttachmentSize(2 * 1024 * 1024 * 1024)).toBe("2 GB");
  });

  it("keeps sub-kilobyte values in bytes rather than collapsing to 0 KB", () => {
    expect(formatAttachmentSize(10)).toBe("10 bytes");
    expect(formatAttachmentSize(1)).toBe("1 byte");
    expect(formatAttachmentSize(1023)).toBe("1023 bytes");
  });

  it("never renders a nonsense figure for a degenerate input", () => {
    expect(formatAttachmentSize(0)).toBe("0 bytes");
    expect(formatAttachmentSize(-1)).toBe("0 bytes");
    expect(formatAttachmentSize(Number.NaN)).toBe("0 bytes");
  });
});

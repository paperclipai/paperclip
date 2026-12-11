import { describe, expect, it } from "vitest";

import { isLocalAttachmentContentPath, localAttachmentContentId } from "./issue-attachments";

describe("isLocalAttachmentContentPath", () => {
  it("accepts a raw attachment content path", () => {
    expect(isLocalAttachmentContentPath("/api/attachments/file-1/content", "")).toBe(true);
  });

  it("accepts the same path once the base path is applied", () => {
    expect(isLocalAttachmentContentPath("/_paperclip/api/attachments/file-1/content", "/_paperclip"))
      .toBe(true);
  });

  it("still accepts a raw path on a subpath deployment", () => {
    expect(isLocalAttachmentContentPath("/api/attachments/file-1/content", "/_paperclip")).toBe(true);
  });

  it("rejects a sibling prefix that only starts with the base path characters", () => {
    expect(isLocalAttachmentContentPath("/_paperclipx/api/attachments/file-1/content", "/_paperclip"))
      .toBe(false);
  });

  it("rejects a different API route", () => {
    expect(isLocalAttachmentContentPath("/_paperclip/api/companies", "/_paperclip")).toBe(false);
  });

  it("rejects a query string, so a download link is not treated as a preview source", () => {
    expect(isLocalAttachmentContentPath("/api/attachments/file-1/content?download=1", "")).toBe(false);
  });

  it("rejects an absolute URL", () => {
    expect(isLocalAttachmentContentPath("https://evil.test/api/attachments/file-1/content", "")).toBe(false);
  });
});

describe("localAttachmentContentId", () => {
  it("returns the attachment id from a raw or prefixed content path", () => {
    expect(localAttachmentContentId("/api/attachments/file-1/content", "")).toBe("file-1");
    expect(localAttachmentContentId("/_paperclip/api/attachments/file-1/content", "/_paperclip")).toBe("file-1");
  });

  it("accepts a trailing slash", () => {
    expect(localAttachmentContentId("/api/attachments/file-1/content/", "")).toBe("file-1");
  });

  it("returns null for anything that is not an attachment content path", () => {
    expect(localAttachmentContentId("/api/attachments/file-1/content?download=1", "")).toBeNull();
    expect(localAttachmentContentId("/api/attachments/../content", "")).toBeNull();
    expect(localAttachmentContentId("/issues/PAP-1", "")).toBeNull();
  });
});

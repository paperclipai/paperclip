import { describe, expect, it } from "vitest";
import { withArtifactThumbnailSize } from "./thumbnail-url";

describe("withArtifactThumbnailSize", () => {
  it("appends snapped ?size=<bucket> to local attachment and asset content URLs", () => {
    expect(withArtifactThumbnailSize("/api/attachments/att-1/content", 512)).toBe(
      "/api/attachments/att-1/content?size=512",
    );
    expect(withArtifactThumbnailSize("/api/attachments/att-1/content", 80)).toBe(
      "/api/attachments/att-1/content?size=96",
    );
    expect(withArtifactThumbnailSize("/api/assets/asset-1/content", 200)).toBe(
      "/api/assets/asset-1/content?size=256",
    );
    expect(withArtifactThumbnailSize("/api/attachments/att-1/content#frag", 512)).toBe(
      "/api/attachments/att-1/content?size=512#frag",
    );
  });

  it("leaves already-sized, download, external, and non-content URLs unchanged", () => {
    expect(withArtifactThumbnailSize("/api/attachments/att-1/content?size=128", 512)).toBe(
      "/api/attachments/att-1/content?size=128",
    );
    expect(withArtifactThumbnailSize("/api/attachments/att-1/content?download=1", 512)).toBe(
      "/api/attachments/att-1/content?download=1",
    );
    expect(withArtifactThumbnailSize("https://cdn.example.com/photo.png", 512)).toBe(
      "https://cdn.example.com/photo.png",
    );
    expect(withArtifactThumbnailSize("/api/files/contact-sheet.png", 512)).toBe(
      "/api/files/contact-sheet.png",
    );
    expect(withArtifactThumbnailSize(null, 512)).toBeNull();
    expect(withArtifactThumbnailSize(undefined, 512)).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { withArtifactThumbnailSize, withVideoThumbnailFragment } from "./thumbnail-url";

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

describe("withVideoThumbnailFragment", () => {
  it("appends #t=0.1 to video URLs without an existing fragment", () => {
    expect(withVideoThumbnailFragment("/api/attachments/vid-1/content")).toBe(
      "/api/attachments/vid-1/content#t=0.1",
    );
    expect(withVideoThumbnailFragment("/api/assets/vid-2/content?v=1")).toBe(
      "/api/assets/vid-2/content?v=1#t=0.1",
    );
    expect(withVideoThumbnailFragment("https://cdn.example.com/demo.mp4", 0.5)).toBe(
      "https://cdn.example.com/demo.mp4#t=0.5",
    );
  });

  it("leaves URLs with an existing fragment, data URLs, and empty values untouched", () => {
    expect(withVideoThumbnailFragment("/api/attachments/vid-1/content#t=2")).toBe(
      "/api/attachments/vid-1/content#t=2",
    );
    expect(withVideoThumbnailFragment("data:video/mp4;base64,AAAA")).toBe(
      "data:video/mp4;base64,AAAA",
    );
    expect(withVideoThumbnailFragment("")).toBeUndefined();
    expect(withVideoThumbnailFragment("   ")).toBeUndefined();
    expect(withVideoThumbnailFragment(null)).toBeUndefined();
    expect(withVideoThumbnailFragment(undefined)).toBeUndefined();
  });
});

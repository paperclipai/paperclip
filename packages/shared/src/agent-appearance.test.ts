import { describe, expect, it } from "vitest";
import {
  AGENT_PALETTE_IDS,
  agentAppearanceSchema,
  appearanceForPalette,
  legacyAgentAppearance,
  randomAgentAppearance,
  resolveAgentAppearance,
  agentAvatarUrl,
  resolveAssetThumbnailSize,
  withAssetThumbnailSize,
} from "./agent-appearance.js";
import { renderAgentSvg } from "./cliplab/static.js";

describe("agent appearance", () => {
  it("assigns only the 17 permanent cap palettes", () => {
    for (let i = 0; i < 100; i++) expect(AGENT_PALETTE_IDS).toContain(randomAgentAppearance().paletteId);
    expect(agentAppearanceSchema.safeParse({ schemaVersion: 1, characterVersion: "cap-v1", paletteId: "muted-dream" }).success).toBe(false);
  });
  it("preserves a saved appearance and resolves legacy IDs deterministically", () => {
    const appearance = appearanceForPalette("deep-tide");
    expect(resolveAgentAppearance(appearance, "different-id")).toEqual(appearance);
    expect(resolveAgentAppearance(null, "agent-1")).toEqual(legacyAgentAppearance("agent-1"));
    expect(legacyAgentAppearance("agent-1")).toEqual(legacyAgentAppearance("agent-1"));
    expect(agentAvatarUrl(appearance, 24, 2)).toBe("/api/agent-avatars/cap-v1/deep-tide/rest.png?size=24&scale=2");
  });
  it("uses a sized private asset URL for custom avatars while retaining the fallback palette", () => {
    const appearance = { ...appearanceForPalette("deep-tide"), customAvatarAssetId: "22222222-2222-4222-8222-222222222222" };
    expect(resolveAgentAppearance(appearance)).toEqual(appearance);
    expect(agentAvatarUrl(appearance, 24, 1)).toBe("/api/assets/22222222-2222-4222-8222-222222222222/content?size=32");
    expect(agentAvatarUrl(appearance, 24, 2)).toBe("/api/assets/22222222-2222-4222-8222-222222222222/content?size=48");
    expect(agentAvatarUrl(appearance, 128, 2, "rest", false, "transparent", "portrait")).toBe("/api/assets/22222222-2222-4222-8222-222222222222/content?size=256");
    expect(agentAvatarUrl(appearance, 512, 2)).toBe("/api/assets/22222222-2222-4222-8222-222222222222/content?size=512");
    expect(agentAppearanceSchema.safeParse({ ...appearance, customAvatarAssetId: "https://example.test/image" }).success).toBe(false);
  });
  it("snaps asset thumbnail sizes to allowlisted buckets and only tags unsized local asset content URLs", () => {
    expect(resolveAssetThumbnailSize(16)).toBe(32);
    expect(resolveAssetThumbnailSize(53)).toBe(64);
    expect(resolveAssetThumbnailSize(128)).toBe(128);
    expect(resolveAssetThumbnailSize(900)).toBe(1024);
    expect(resolveAssetThumbnailSize(1024)).toBe(1024);
    expect(resolveAssetThumbnailSize(1200)).toBe(1600);
    expect(resolveAssetThumbnailSize(2048)).toBe(1600);
    expect(withAssetThumbnailSize("/api/assets/asset-1/content", 53)).toBe("/api/assets/asset-1/content?size=64");
    expect(withAssetThumbnailSize("/api/assets/asset-1/content?foo=1", 80)).toBe("/api/assets/asset-1/content?foo=1&size=96");
    expect(withAssetThumbnailSize("/api/assets/asset-1/content?size=128", 64)).toBe("/api/assets/asset-1/content?size=128");
    expect(withAssetThumbnailSize("https://cdn.example.test/logo.png", 64)).toBe("https://cdn.example.test/logo.png");
    expect(withAssetThumbnailSize("data:image/png;base64,abc", 64)).toBe("data:image/png;base64,abc");
  });
  it("renders without a browser and preserves logical-size detail at high density", () => {
    const appearance = appearanceForPalette("bubblegum-sky");
    // ClipLab v0.2.0 draws an enlarged compact face from 16px; only 12px and
    // below (not a logical size) is body-only.
    const small = renderAgentSvg(appearance, 16, 2);
    expect(small).toContain('width="32"');
    expect(small).toContain('id="agent-face-visible"');
    const eyes = renderAgentSvg(appearance, 24, 2);
    expect(eyes).toContain('width="48"');
    expect(eyes).toContain('id="agent-face-visible"');
    expect(eyes).not.toContain('id="agent-candle-light"');
    expect(renderAgentSvg(appearance, 48, 1)).toContain('id="agent-candle-light"');
    expect(renderAgentSvg(appearance, 24, 2)).toBe(eyes);
  });
  it("renders a deterministic portrait angle with its own URL and keeps front as the default", () => {
    const appearance = appearanceForPalette("coral-mint");
    expect(agentAvatarUrl(appearance, 256, 2, "rest", false, "transparent", "portrait")).toBe("/api/agent-avatars/cap-v1/coral-mint/rest.png?size=256&scale=2&view=portrait");
    const portrait = renderAgentSvg(appearance, 256, 2, "rest", false, "portrait");
    expect(portrait).toContain('width="512"');
    expect(portrait).toBe(renderAgentSvg(appearance, 256, 2, "rest", false, "portrait"));
    expect(portrait).not.toBe(renderAgentSvg(appearance, 256, 2));
    expect(renderAgentSvg(appearance, 256, 2)).toBe(renderAgentSvg(appearance, 256, 2, "rest", false, "front"));
  });
  it("uses a separate URL for opaque Slack exports without changing ordinary portraits", () => {
    const appearance = appearanceForPalette("cherry-pop");
    expect(agentAvatarUrl(appearance, 512, 1, "rest", false, "paperclip-dark")).toBe("/api/agent-avatars/cap-v1/cherry-pop/rest.png?size=512&scale=1&background=paperclip-dark");
    expect(agentAvatarUrl(appearance)).not.toContain("background=");
  });
});

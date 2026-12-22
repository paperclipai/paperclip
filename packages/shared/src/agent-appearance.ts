import { z } from "zod";

export const AGENT_PALETTE_IDS = ["bubblegum-sky", "pink-lemonade", "orchid-peach", "coral-mint", "lime-lagoon", "arctic-blue", "solar-flare", "violet-ember", "deep-tide", "coral-current", "golden-hour", "tangerine-cobalt", "electric-grove", "flamingo-jade", "cherry-pop", "turquoise-cherry", "ultraviolet-tide"] as const;
export type AgentPaletteId = typeof AGENT_PALETTE_IDS[number];
export type CharacterPaletteId = AgentPaletteId | "muted-dream";
export const AGENT_AVATAR_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256, 512] as const;
export type AgentAvatarSize = typeof AGENT_AVATAR_SIZES[number];
export const ASSET_THUMBNAIL_SIZES = [32, 48, 64, 96, 128, 256, 512, 1024, 1600] as const;
export type AssetThumbnailSize = typeof ASSET_THUMBNAIL_SIZES[number];
const LOCAL_ASSET_CONTENT_PATH_PATTERN = /^\/api\/assets\/[^/?#]+\/content$/;

/** Snap any positive pixel dimension upward to the nearest allowlisted thumbnail bucket. */
export function resolveAssetThumbnailSize(requestedPx: number): AssetThumbnailSize {
  if (!Number.isFinite(requestedPx) || requestedPx <= ASSET_THUMBNAIL_SIZES[0]) {
    return ASSET_THUMBNAIL_SIZES[0];
  }
  for (const bucket of ASSET_THUMBNAIL_SIZES) {
    if (requestedPx <= bucket) return bucket;
  }
  return ASSET_THUMBNAIL_SIZES[ASSET_THUMBNAIL_SIZES.length - 1]!;
}

/** Append `?size=<bucket>` to local `/api/assets/<id>/content` URLs when not already sized. */
export function withAssetThumbnailSize(url: string, requestedPx: number): string {
  const trimmed = url.trim();
  if (!trimmed.startsWith("/api/assets/")) return url;
  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex === -1 ? "" : trimmed.slice(hashIndex);
  const beforeHash = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const pathname = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  if (!LOCAL_ASSET_CONTENT_PATH_PATTERN.test(pathname)) return url;
  const search = queryIndex === -1 ? "" : beforeHash.slice(queryIndex + 1);
  const params = new URLSearchParams(search);
  if (params.has("size")) return url;
  params.set("size", String(resolveAssetThumbnailSize(requestedPx)));
  return `${pathname}?${params.toString()}${hash}`;
}
export type AgentAvatarView = "front" | "portrait";
export type AgentAvatarBackground = "transparent" | "paperclip-dark";
/** sRGB PNG equivalent of index.css .dark --background: oklch(0.205 0 0). */
export const PAPERCLIP_DARK_AVATAR_BACKGROUND = "#171717";
export const CHARACTER_STATES = ["rest", "idle", "listening", "thinking", "working", "success", "confused", "sleepy", "loading"] as const;
export type CharacterState = typeof CHARACTER_STATES[number];
export const agentAppearanceSchema = z.object({
  schemaVersion: z.literal(1),
  characterVersion: z.literal("cap-v1"),
  paletteId: z.enum(AGENT_PALETTE_IDS),
  /** Company-scoped normalized image, set through the avatar upload service. */
  customAvatarAssetId: z.uuid().optional(),
}).strict();
export type AgentAppearance = z.infer<typeof agentAppearanceSchema>;

export function appearanceForPalette(paletteId: AgentPaletteId): AgentAppearance {
  return { schemaVersion: 1, characterVersion: "cap-v1", paletteId };
}
/** A persisted choice, never randomize while rendering. */
export function randomAgentAppearance(): AgentAppearance {
  const bytes = new Uint32Array(1);
  // Rejection sampling avoids modulo bias.
  const limit = Math.floor(0x100000000 / AGENT_PALETTE_IDS.length) * AGENT_PALETTE_IDS.length;
  do { globalThis.crypto.getRandomValues(bytes); } while (bytes[0] >= limit);
  return appearanceForPalette(AGENT_PALETTE_IDS[bytes[0] % AGENT_PALETTE_IDS.length]);
}
/** Must match the migration: rolling base-31 hash, modulo 17 at every step. */
export function legacyAgentAppearance(id: string): AgentAppearance {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % AGENT_PALETTE_IDS.length;
  return appearanceForPalette(AGENT_PALETTE_IDS[hash]);
}
export function resolveAgentAppearance(appearance: unknown, id = "agent"): AgentAppearance {
  const parsed = agentAppearanceSchema.safeParse(appearance);
  return parsed.success ? parsed.data : legacyAgentAppearance(id);
}
export function agentAvatarUrl(appearance: AgentAppearance, size: AgentAvatarSize = 512, scale: 1 | 2 = 1, pose: CharacterState = "rest", muted = false, background: AgentAvatarBackground = "transparent", view: AgentAvatarView = "front"): string {
  if (appearance.customAvatarAssetId) {
    const thumbnailSize = resolveAssetThumbnailSize(Math.min(size * scale, 512));
    return `/api/assets/${appearance.customAvatarAssetId}/content?size=${thumbnailSize}`;
  }
  return `/api/agent-avatars/${appearance.characterVersion}/${muted ? "muted-dream" : appearance.paletteId}/${pose}.png?size=${size}&scale=${scale}${background === "paperclip-dark" ? "&background=paperclip-dark" : ""}${view === "portrait" ? "&view=portrait" : ""}`;
}
export function characterStateForAgent(status: string): CharacterState {
  if (status === "running") return "working";
  if (status === "error") return "confused";
  if (status === "paused" || status === "terminated" || status === "pending_approval") return "rest";
  return "idle";
}

/** Hydrate compact agent projections without an additional per-agent request. */
export function withAgentAppearance<T extends { id: string; appearance?: AgentAppearance | null }>(agent: T) {
  const appearance = resolveAgentAppearance(agent.appearance, agent.id);
  return { ...agent, appearance, avatarUrl: agentAvatarUrl(appearance) };
}

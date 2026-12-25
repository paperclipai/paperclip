import { createHash } from "node:crypto";
import { Router, type Response } from "express";
import { z } from "zod";
import { AGENT_PALETTE_IDS, AGENT_AVATAR_SIZES, CHARACTER_STATES, appearanceForPalette, type AgentAvatarSize } from "@paperclipai/shared";
import { AvatarAdmissionError, avatarCacheKey, createAgentAvatarService, type AgentAvatarRequest } from "../services/agent-avatars.js";
import { logger } from "../middleware/logger.js";

const AVATAR_ETAG_VERSION = "cap-v1-png-cl2-af0";

function presetAvatarEtag(request: AgentAvatarRequest): string {
  const sha256 = createHash("sha256")
    .update(AVATAR_ETAG_VERSION)
    .update("\0")
    .update(avatarCacheKey(request))
    .digest("hex");
  return `"${sha256}"`;
}

function setAvatarSuccessHeaders(res: Response, etag: string): void {
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.setHeader("ETag", etag);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type("png");
}

const requestSchema = z.object({
  version: z.literal("cap-v1"),
  palette: z.enum([...AGENT_PALETTE_IDS, "muted-dream"]),
  pose: z.enum(CHARACTER_STATES),
  size: z.string().regex(/^\d+$/).default("512").transform(Number).refine(n => (AGENT_AVATAR_SIZES as readonly number[]).includes(n)),
  scale: z.enum(["1", "2"]).default("1"),
  view: z.enum(["front", "portrait"]).default("front"),
  background: z.enum(["transparent", "paperclip-dark"]).default("transparent"),
}).strict();

export interface AgentAvatarRoutesOptions {
  prewarmOnStartup?: boolean;
}

/**
 * Public preset artwork only. No agent lookup or tenant data is exposed.
 *
 * In non-test runtimes, startup prewarms one unref'd worker and the 18 canonical
 * `rest.png` palettes at common UI sizes (~277 KiB total, sleep-safe one-shot)
 * so first-batch avatar loads serve from L1 memory instead of cold-booting workers.
 * In test runtimes, the service remains lazily created on first request unless
 * `prewarmOnStartup: true` is passed. `close` lets orderly shutdown end the pool.
 */
export function agentAvatarRoutes(
  injected?: ReturnType<typeof createAgentAvatarService>,
  options?: AgentAvatarRoutesOptions,
): { router: ReturnType<typeof Router>; close(): Promise<void> } {
  const router = Router();
  const shouldPrewarmOnStartup =
    !injected &&
    (options?.prewarmOnStartup ?? (process.env.VITEST !== "true" && process.env.NODE_ENV !== "test"));
  let service =
    injected ??
    (shouldPrewarmOnStartup
      ? createAgentAvatarService(null, undefined, { prewarmWorker: true, prewarmCommonRest: true })
      : undefined);
  router.get("/agent-avatars/:version/:palette/:file", async (req, res) => {
    const file = String(req.params.file);
    const parsed = requestSchema.safeParse({ ...req.query, version: req.params.version, palette: req.params.palette, pose: file.endsWith(".png") ? file.slice(0, -4) : file });
    if (!file.endsWith(".png") || !parsed.success || Object.keys(req.query).some(key => !["size", "scale", "background", "view"].includes(key))) {
      res.setHeader("Cache-Control", "no-store");
      res.status(400).json({ error: "Unsupported avatar version, palette, pose, size, or scale" }); return;
    }
    const { palette, pose, size, scale, background, view } = parsed.data;
    const avatarRequest: AgentAvatarRequest = {
      appearance: appearanceForPalette(palette === "muted-dream" ? AGENT_PALETTE_IDS[0] : palette),
      muted: palette === "muted-dream",
      pose,
      size: size as AgentAvatarSize,
      scale: Number(scale) as 1 | 2,
      background,
      view,
    };
    const etag = presetAvatarEtag(avatarRequest);
    const validators = req.get("if-none-match")?.split(",").map(value => value.trim().replace(/^W\//, ""));
    if (validators?.some(value => value === "*" || value === etag)) {
      setAvatarSuccessHeaders(res, etag);
      res.status(304).end();
      return;
    }
    try {
      service ??= createAgentAvatarService();
      const { bytes, byteSize } = await service.get(avatarRequest, req.ip || req.socket.remoteAddress || "unknown");
      setAvatarSuccessHeaders(res, etag);
      res.setHeader("Content-Length", byteSize);
      if (req.method === "HEAD") {
        res.status(200).end(); return;
      }
      res.status(200).end(bytes);
    } catch (error) {
      if (!(error instanceof AvatarAdmissionError)) logger.warn({ err: error }, "Could not render agent avatar");
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      res.removeHeader("Content-Length");
      res.removeHeader("ETag");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Retry-After", String(error instanceof AvatarAdmissionError ? error.retryAfterSeconds : 5));
      res.status(error instanceof AvatarAdmissionError ? 429 : 503).json({ error: "Avatar temporarily unavailable" });
    }
  });
  return { router, close: async () => { await service?.close(); } };
}

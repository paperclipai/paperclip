import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import sharp from "sharp";
import {
  AGENT_PALETTE_IDS,
  appearanceForPalette,
  type AgentAvatarSize,
  type AgentAvatarView,
  type CharacterPaletteId,
} from "@paperclipai/shared";
import { renderAgentSvg } from "@paperclipai/shared/cliplab/static";
import {
  AvatarAdmissionError,
  avatarGeometryGroup,
  avatarGeometryKey,
  createAgentAvatarService,
  DEFAULT_AGENT_AVATAR_PREWARM_SIZES,
  type AgentAvatarRequest,
} from "../services/agent-avatars.js";
import { createAgentAvatarPool } from "../services/agent-avatar-pool.js";
import {
  clearAgentAvatarSvgTemplateCache,
  renderAgentAvatarSvg,
} from "../services/agent-avatar-worker.js";
import { idleWorkSnapshot, startTaskDrain, stopTaskDrain } from "../services/task-admission.js";
import { agentAvatarRoutes } from "../routes/agent-avatars.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function makeSyntheticPng(pixelSize: number, rgb: [number, number, number] = [64, 140, 255]): Promise<Buffer> {
  return await sharp({
    create: {
      width: pixelSize,
      height: pixelSize,
      channels: 4,
      background: { r: rgb[0], g: rgb[1], b: rgb[2], alpha: 1 },
    },
  })
    .png({ compressionLevel: 2, adaptiveFiltering: false })
    .toBuffer();
}

function makeRequest(overrides: Partial<AgentAvatarRequest> = {}): AgentAvatarRequest {
  return {
    appearance: appearanceForPalette("arctic-blue"),
    size: 128,
    scale: 1,
    pose: "rest",
    muted: false,
    ...overrides,
  };
}

describe("agent avatar multi-size downscale, dedup, and sleep-safe pool lifecycle", () => {
  it("groups cap-v1 sizes strictly by identical ClipLab render geometry", () => {
    // 40 and 48 share identical faceForSize/camera/padding rules
    expect(avatarGeometryGroup(40)).toBe(avatarGeometryGroup(48));
    // 64, 96, and 128 share identical authored face + tight-fit camera framing
    expect(avatarGeometryGroup(64)).toBe(avatarGeometryGroup(96));
    expect(avatarGeometryGroup(96)).toBe(avatarGeometryGroup(128));
    // 256 and 512 share identical authored face + wide-padding camera framing
    expect(avatarGeometryGroup(256)).toBe(avatarGeometryGroup(512));

    // Compact sizes (16, 20, 24, 32) and cross-band boundaries have distinct geometry
    const distinctGroups = new Set([
      avatarGeometryGroup(16),
      avatarGeometryGroup(20),
      avatarGeometryGroup(24),
      avatarGeometryGroup(32),
      avatarGeometryGroup(40),
      avatarGeometryGroup(64),
      avatarGeometryGroup(256),
    ]);
    expect(distinctGroups.size).toBe(7);

    // Geometry key separates palette, pose, muted, background, and view
    const base = makeRequest({ size: 64, scale: 1 });
    expect(avatarGeometryKey(base)).toBe(avatarGeometryKey(makeRequest({ size: 128, scale: 2 })));
    expect(avatarGeometryKey(base)).not.toBe(avatarGeometryKey(makeRequest({ size: 64, view: "portrait" })));
    expect(avatarGeometryKey(base)).not.toBe(
      avatarGeometryKey(makeRequest({ size: 64, background: "paperclip-dark" })),
    );
    expect(avatarGeometryKey(base)).not.toBe(avatarGeometryKey(makeRequest({ size: 64, muted: true })));
    expect(avatarGeometryKey(base)).not.toBe(avatarGeometryKey(makeRequest({ size: 64, pose: "thinking" })));
  });

  it("downscales smaller same-geometry requests from a warm larger PNG with zero extra renders", async () => {
    const render = vi.fn(async (req: AgentAvatarRequest) => makeSyntheticPng(req.size * req.scale));
    const service = createAgentAvatarService(null, render);

    // Warm 128@2x (256x256) in the 64-128 geometry group
    const warm256 = await service.get(makeRequest({ size: 128, scale: 2 }));
    expect(render).toHaveBeenCalledTimes(1);
    expect(await sharp(warm256.bytes).metadata()).toMatchObject({ width: 256, height: 256, format: "png", hasAlpha: true });

    // Smaller and equal pixel sizes in the same geometry group (64-128) must NOT trigger a worker render
    const derivedCases: Array<{ size: AgentAvatarRequest["size"]; scale: 1 | 2; expectedPx: number }> = [
      { size: 128, scale: 1, expectedPx: 128 },
      { size: 96, scale: 2, expectedPx: 192 },
      { size: 96, scale: 1, expectedPx: 96 },
      { size: 64, scale: 2, expectedPx: 128 },
      { size: 64, scale: 1, expectedPx: 64 },
    ];
    for (const c of derivedCases) {
      const result = await service.get(makeRequest({ size: c.size, scale: c.scale }));
      const meta = await sharp(result.bytes).metadata();
      expect(meta).toMatchObject({ width: c.expectedPx, height: c.expectedPx, format: "png", hasAlpha: true });
      expect(result.byteSize).toBe(result.bytes.length);
      expect(result.etag).toMatch(/^"[a-f0-9]{64}"$/);
    }
    expect(render).toHaveBeenCalledTimes(1);

    // Same-size scale=2 -> scale=1 works for compact sizes (16, 20, 24, 32) too
    const warm16x2 = await service.get(makeRequest({ size: 16, scale: 2 }));
    expect(render).toHaveBeenCalledTimes(2);
    expect(await sharp(warm16x2.bytes).metadata()).toMatchObject({ width: 32, height: 32, format: "png" });
    const derived16x1 = await service.get(makeRequest({ size: 16, scale: 1 }));
    expect(render).toHaveBeenCalledTimes(2);
    expect(await sharp(derived16x1.bytes).metadata()).toMatchObject({ width: 16, height: 16, format: "png" });

    // 48@2x (96px) serves 48@1x (48px), 40@2x (80px), and 40@1x (40px) with 0 extra renders
    await service.get(makeRequest({ size: 48, scale: 2 }));
    expect(render).toHaveBeenCalledTimes(3);
    for (const [size, scale, px] of [
      [48, 1, 48],
      [40, 2, 80],
      [40, 1, 40],
    ] as const) {
      const res = await service.get(makeRequest({ size, scale }));
      expect(await sharp(res.bytes).metadata()).toMatchObject({ width: px, height: px, format: "png" });
    }
    expect(render).toHaveBeenCalledTimes(3);

    // 256@2x (512px) serves 512@1x (512px) and 256@1x (256px) with 0 extra renders
    await service.get(makeRequest({ size: 256, scale: 2 }));
    expect(render).toHaveBeenCalledTimes(4);
    const derived512x1 = await service.get(makeRequest({ size: 512, scale: 1 }));
    const derived256x1 = await service.get(makeRequest({ size: 256, scale: 1 }));
    expect(render).toHaveBeenCalledTimes(4);
    expect(await sharp(derived512x1.bytes).metadata()).toMatchObject({ width: 512, height: 512, format: "png" });
    expect(await sharp(derived256x1.bytes).metadata()).toMatchObject({ width: 256, height: 256, format: "png" });
  });

  it("never downscales across distinct geometry groups, views, or backgrounds and never upscales", async () => {
    const render = vi.fn(async (req: AgentAvatarRequest) => makeSyntheticPng(req.size * req.scale));
    const service = createAgentAvatarService(null, render);

    // Warm 256@1x (group 256-512) -> 128@1x (group 64-128) and 32@1x (group 32) MUST render fresh
    await service.get(makeRequest({ size: 256, scale: 1 }));
    await service.get(makeRequest({ size: 128, scale: 1 }));
    await service.get(makeRequest({ size: 32, scale: 1 }));
    expect(render).toHaveBeenCalledTimes(3);

    // Warm 64@1x must NOT upscale to 128@1x or 96@2x
    const service2 = createAgentAvatarService(null, render);
    render.mockClear();
    await service2.get(makeRequest({ size: 64, scale: 1 }));
    await service2.get(makeRequest({ size: 128, scale: 1 }));
    expect(render).toHaveBeenCalledTimes(2);

    // Different view / background must NOT reuse
    await service2.get(makeRequest({ size: 64, scale: 1, view: "portrait" }));
    await service2.get(makeRequest({ size: 64, scale: 1, background: "paperclip-dark" }));
    expect(render).toHaveBeenCalledTimes(4);
  });

  it("deduplicates concurrent identical requests and reuses an in-flight larger same-geometry render", async () => {
    let releaseLarge!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLarge = resolve;
    });
    const render = vi.fn(async (req: AgentAvatarRequest) => {
      if (req.size === 128 && req.scale === 2) {
        await gate;
      }
      return makeSyntheticPng(req.size * req.scale);
    });
    const service = createAgentAvatarService(null, render);

    // Start 128@2x (256px) first, then fire duplicate 128@2x + smaller same-geometry sizes concurrently
    const p256a = service.get(makeRequest({ size: 128, scale: 2 }));
    const p256b = service.get(makeRequest({ size: 128, scale: 2 }));
    const p128 = service.get(makeRequest({ size: 128, scale: 1 }));
    const p96 = service.get(makeRequest({ size: 96, scale: 1 }));
    const p64 = service.get(makeRequest({ size: 64, scale: 1 }));

    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    releaseLarge();

    const [r256a, r256b, r128, r96, r64] = await Promise.all([p256a, p256b, p128, p96, p64]);
    expect(render).toHaveBeenCalledTimes(1);
    expect(r256a.etag).toBe(r256b.etag);
    expect(await sharp(r128.bytes).metadata()).toMatchObject({ width: 128, height: 128, format: "png" });
    expect(await sharp(r96.bytes).metadata()).toMatchObject({ width: 96, height: 96, format: "png" });
    expect(await sharp(r64.bytes).metadata()).toMatchObject({ width: 64, height: 64, format: "png" });
  });

  it("falls back to an independent render when an in-flight larger render rejects", async () => {
    let rejectLarge!: (err: Error) => void;
    const largePromise = new Promise<Buffer>((_resolve, reject) => {
      rejectLarge = reject;
    });
    const render = vi.fn(async (req: AgentAvatarRequest) => {
      if (req.size === 128 && req.scale === 2) {
        return await largePromise;
      }
      return makeSyntheticPng(req.size * req.scale);
    });
    const service = createAgentAvatarService(null, render);

    const pLarge = service.get(makeRequest({ size: 128, scale: 2 }));
    const pSmall = service.get(makeRequest({ size: 64, scale: 1 }));
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    rejectLarge(new Error("transient worker failure"));

    await expect(pLarge).rejects.toThrow("transient worker failure");
    const smallResult = await pSmall;
    expect(render).toHaveBeenCalledTimes(2);
    expect(await sharp(smallResult.bytes).metadata()).toMatchObject({ width: 64, height: 64, format: "png" });
  });

  it("preserves HTTP ETag, 304, and immutable cache headers when serving fast-downscaled PNGs", async () => {
    const render = vi.fn(async (req: AgentAvatarRequest) => makeSyntheticPng(req.size * req.scale));
    const service = createAgentAvatarService(null, render);
    const routes = agentAvatarRoutes(service);
    cleanups.push(() => routes.close());
    const app = express();
    app.use("/api", routes.router);
    const server = await new Promise<Server>((resolve) => {
      const running = app.listen(0, "127.0.0.1", () => resolve(running));
    });
    cleanups.push(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/agent-avatars/cap-v1/arctic-blue/rest.png`;

    const resLarge = await fetch(`${base}?size=128&scale=2`);
    expect(resLarge.status).toBe(200);
    await resLarge.arrayBuffer();
    expect(render).toHaveBeenCalledTimes(1);

    const resSmall = await fetch(`${base}?size=64&scale=1`);
    expect(resSmall.status).toBe(200);
    expect(resSmall.headers.get("cache-control")).toContain("immutable");
    const smallEtag = resSmall.headers.get("etag")!;
    expect(smallEtag).toMatch(/^"[a-f0-9]{64}"$/);
    const smallBytes = Buffer.from(await resSmall.arrayBuffer());
    expect(await sharp(smallBytes).metadata()).toMatchObject({ width: 64, height: 64, format: "png" });
    expect(render).toHaveBeenCalledTimes(1);

    const res304 = await fetch(`${base}?size=64&scale=1`, { headers: { "If-None-Match": smallEtag } });
    expect(res304.status).toBe(304);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("supports bounded pool prewarm, automatic idle teardown, and clean close without leaking handles", async () => {
    const pool = createAgentAvatarPool({
      concurrency: 2,
      idleTimeoutMs: 60,
      prewarmOnCreate: false,
    });
    cleanups.push(() => pool.close());

    expect(pool.workerCount).toBe(0);
    expect(pool.idleCount).toBe(0);

    // Bounded multi-worker prewarm clamps to concurrency
    expect(pool.prewarm(4)).toBe(true);
    expect(pool.workerCount).toBe(2);
    expect(pool.idleCount).toBe(2);
    expect(pool.prewarm(2)).toBe(false);

    // Idle workers automatically terminate after idleTimeoutMs so idle instances can sleep
    await vi.waitFor(() => {
      expect(pool.workerCount).toBe(0);
      expect(pool.idleCount).toBe(0);
    }, { timeout: 5_000 });

    // Re-prewarming after idle teardown works, and close() terminates deterministically
    expect(pool.prewarm(1)).toBe(true);
    expect(pool.workerCount).toBe(1);
    await pool.close();
    expect(pool.workerCount).toBe(0);
    expect(pool.idleCount).toBe(0);
    expect(pool.prewarm(1)).toBe(false);
    await expect(pool.render(makeRequest({ size: 24, scale: 1 }))).rejects.toThrow("Avatar renderer is busy");
  }, 15_000);

  it("matches real ClipLab renderer artwork across every shared geometry group and both views", async () => {
    const appearance = appearanceForPalette("arctic-blue");

    async function renderDirectRaw(size: AgentAvatarSize, scale: 1 | 2, view: AgentAvatarView): Promise<Buffer> {
      const svg = renderAgentSvg(appearance, size, scale, "rest", false, view);
      return await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer();
    }

    async function renderDownscaledRaw(
      sourceSize: AgentAvatarSize,
      sourceScale: 1 | 2,
      targetPx: number,
      view: AgentAvatarView,
    ): Promise<Buffer> {
      const svg = renderAgentSvg(appearance, sourceSize, sourceScale, "rest", false, view);
      const sourcePng = await sharp(Buffer.from(svg)).png({ compressionLevel: 2, adaptiveFiltering: false }).toBuffer();
      return await sharp(sourcePng)
        .resize(targetPx, targetPx, { kernel: "lanczos3" })
        .ensureAlpha()
        .raw()
        .toBuffer();
    }

    function meanPremultipliedChannelDiff(a: Buffer, b: Buffer): number {
      expect(a.length).toBe(b.length);
      let sum = 0;
      for (let i = 0; i < a.length; i += 4) {
        const aAlpha = a[i + 3]! / 255;
        const bAlpha = b[i + 3]! / 255;
        sum +=
          Math.abs(a[i]! * aAlpha - b[i]! * bAlpha) +
          Math.abs(a[i + 1]! * aAlpha - b[i + 1]! * bAlpha) +
          Math.abs(a[i + 2]! * aAlpha - b[i + 2]! * bAlpha) +
          Math.abs(a[i + 3]! - b[i + 3]!);
      }
      return sum / a.length;
    }

    // Every shared geometry group must produce matching normalized artwork for both front & portrait views
    const sharedPairs: Array<{
      source: [AgentAvatarSize, 1 | 2];
      target: [AgentAvatarSize, 1 | 2];
      maxDiff: number;
    }> = [
      { source: [24, 2], target: [24, 1], maxDiff: 3.5 },
      { source: [48, 2], target: [40, 1], maxDiff: 1.5 },
      { source: [128, 2], target: [64, 1], maxDiff: 1.5 },
      { source: [128, 2], target: [96, 1], maxDiff: 1.5 },
      { source: [512, 1], target: [256, 1], maxDiff: 1.0 },
    ];

    for (const view of ["front", "portrait"] as const) {
      for (const { source, target, maxDiff } of sharedPairs) {
        expect(avatarGeometryGroup(source[0])).toBe(avatarGeometryGroup(target[0]));
        const direct = await renderDirectRaw(target[0], target[1], view);
        const derived = await renderDownscaledRaw(source[0], source[1], target[0] * target[1], view);
        // Anti-aliasing / Lanczos3 resampling produces tiny edge rounding only.
        expect(meanPremultipliedChannelDiff(direct, derived)).toBeLessThan(maxDiff);
      }

      // Cross-group pair (256@1x -> 128px vs direct 128@1x) has different camera padding (0.72 vs 0.55)
      // so mean channel diff is substantially larger, proving this check catches geometry drift.
      expect(avatarGeometryGroup(256)).not.toBe(avatarGeometryGroup(128));
      const direct128 = await renderDirectRaw(128, 1, view);
      const mismatched = await renderDownscaledRaw(256, 1, 128, view);
      expect(meanPremultipliedChannelDiff(direct128, mismatched)).toBeGreaterThan(7);
    }
  }, 20_000);

  it("bounds concurrent avatar resizes, enforces queue overflow, and applies cold admission to derived misses", async () => {
    const render = vi.fn(async (req: AgentAvatarRequest) => makeSyntheticPng(req.size * req.scale));
    let activeResizes = 0;
    let peakResizes = 0;
    const resizeReleases: Array<() => void> = [];
    const downscale = vi.fn(async (sourceBytes: Buffer, targetPixelSize: number) => {
      activeResizes++;
      peakResizes = Math.max(peakResizes, activeResizes);
      await new Promise<void>((resolve) => resizeReleases.push(resolve));
      try {
        return await sharp(sourceBytes)
          .resize(targetPixelSize, targetPixelSize, { kernel: "lanczos3" })
          .png({ compressionLevel: 2, adaptiveFiltering: false })
          .toBuffer();
      } finally {
        activeResizes--;
      }
    });

    const service = createAgentAvatarService(null, render, {
      maxResizeConcurrency: 2,
      maxResizeQueue: 2,
      downscale,
    });

    // Warm 5 distinct palettes at 128@2x (256px)
    const palettes = AGENT_PALETTE_IDS.slice(0, 5);
    await Promise.all(
      palettes.map((palette) => service.get(makeRequest({ appearance: appearanceForPalette(palette), size: 128, scale: 2 }))),
    );
    expect(render).toHaveBeenCalledTimes(5);

    // Fire 5 distinct warm-derived resizes: 2 run, 2 queue, 5th overflows with AvatarAdmissionError
    const burst = palettes.map((palette, i) =>
      service.get(makeRequest({ appearance: appearanceForPalette(palette), size: 64, scale: 1 }), `client-${i}`),
    );
    await vi.waitFor(() => expect(resizeReleases).toHaveLength(2));
    expect(peakResizes).toBe(2);
    await expect(burst[4]).rejects.toBeInstanceOf(AvatarAdmissionError);

    // Release active resizes in wave 1, wait for the 2 queued jobs to enter downscale, then release wave 2
    resizeReleases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(resizeReleases).toHaveLength(2));
    expect(peakResizes).toBe(2);
    resizeReleases.splice(0).forEach((release) => release());
    const completed = await Promise.all(burst.slice(0, 4));
    expect(peakResizes).toBe(2);
    expect(render).toHaveBeenCalledTimes(5);
    for (const item of completed) {
      expect(await sharp(item.bytes).metadata()).toMatchObject({ width: 64, height: 64, format: "png" });
    }

    // Per-client active cap (32) applies to warm-derived misses as well
    const admissionReleases: Array<() => void> = [];
    const gatedService = createAgentAvatarService(null, render, {
      maxResizeConcurrency: 64,
      maxResizeQueue: 64,
      downscale: async (sourceBytes, targetPixelSize) => {
        await new Promise<void>((resolve) => admissionReleases.push(resolve));
        return await sharp(sourceBytes)
          .resize(targetPixelSize, targetPixelSize, { kernel: "lanczos3" })
          .png({ compressionLevel: 2, adaptiveFiltering: false })
          .toBuffer();
      },
    });
    const warmPalettes = AGENT_PALETTE_IDS.slice(0, 11);
    await Promise.all(
      warmPalettes.map((palette) =>
        gatedService.get(makeRequest({ appearance: appearanceForPalette(palette), size: 128, scale: 2 }), "warm"),
      ),
    );
    const derivedKeys = warmPalettes.flatMap((palette) =>
      ([64, 96, 128] as const).map((size) =>
        makeRequest({ appearance: appearanceForPalette(palette), size, scale: 1 }),
      ),
    );
    const activeDerived = derivedKeys.slice(0, 32).map((req) => gatedService.get(req, "burst-client"));
    await vi.waitFor(() => expect(admissionReleases).toHaveLength(32));
    // 33rd distinct derived key from the same client is rejected by the 32-active cap
    await expect(gatedService.get(derivedKeys[32]!, "burst-client")).rejects.toBeInstanceOf(AvatarAdmissionError);
    // Another client is still admitted
    const otherClientPromise = gatedService.get(derivedKeys[32]!, "other-client");
    await vi.waitFor(() => expect(admissionReleases).toHaveLength(33));
    admissionReleases.splice(0).forEach((release) => release());
    await Promise.all([...activeDerived, otherClientPromise]);
  });

  it("awaits in-flight resizes and rejects queued resizes on close()", async () => {
    const render = vi.fn(async (req: AgentAvatarRequest) => makeSyntheticPng(req.size * req.scale));
    let releaseActive!: () => void;
    let activeFinished = false;
    const downscale = vi.fn(async (sourceBytes: Buffer, targetPixelSize: number) => {
      await new Promise<void>((resolve) => {
        releaseActive = resolve;
      });
      const out = await sharp(sourceBytes)
        .resize(targetPixelSize, targetPixelSize, { kernel: "lanczos3" })
        .png({ compressionLevel: 2, adaptiveFiltering: false })
        .toBuffer();
      activeFinished = true;
      return out;
    });

    const service = createAgentAvatarService(null, render, {
      maxResizeConcurrency: 1,
      maxResizeQueue: 4,
      downscale,
    });
    await service.get(makeRequest({ size: 128, scale: 2 }));

    const activeReq = service.get(makeRequest({ size: 64, scale: 1 }), "c1");
    const queuedReq = service.get(makeRequest({ size: 96, scale: 1 }), "c2");
    await vi.waitFor(() => expect(downscale).toHaveBeenCalledTimes(1));

    let closeResolved = false;
    const closePromise = service.close().then(() => {
      closeResolved = true;
    });

    // Queued resize rejects immediately on close, while close() waits for the active resize to finish
    await expect(queuedReq).rejects.toThrow("Avatar service closed");
    expect(closeResolved).toBe(false);
    expect(activeFinished).toBe(false);

    releaseActive();
    await expect(activeReq).rejects.toThrow("Avatar service closed");
    await closePromise;
    expect(activeFinished).toBe(true);
    expect(closeResolved).toBe(true);
  });

  it("recolors cached cap-v1 SVG templates identically to direct renderAgentSvg across palettes, sizes, poses, and views", async () => {
    clearAgentAvatarSvgTemplateCache();
    const stripMetadata = (svg: string) => svg.replace(/<metadata>[\s\S]*?<\/metadata>/, "");
    const allPalettes: CharacterPaletteId[] = [...AGENT_PALETTE_IDS, "muted-dream"];

    // Verify all 18 palettes across both flat-fill (16, 24) and toon-shaded (32, 48, 64) tiers and both views
    for (const view of ["front", "portrait"] as const) {
      for (const size of [16, 24, 32, 48, 64] as const) {
        for (const palette of allPalettes) {
          const req = makeRequest({
            appearance: appearanceForPalette(palette === "muted-dream" ? AGENT_PALETTE_IDS[0] : palette),
            muted: palette === "muted-dream",
            size,
            scale: 2,
            pose: "rest",
            view,
          });
          const templated = renderAgentAvatarSvg(req);
          const direct = stripMetadata(
            renderAgentSvg(req.appearance, req.size, req.scale, req.pose, req.muted, req.view),
          );
          expect(templated).toBe(direct);
        }
      }
    }

    // Verify non-rest poses as well and prove zero pixel diff after sharp PNG rasterization
    for (const pose of ["working", "thinking"] as const) {
      for (const palette of ["pink-lemonade", "lime-lagoon", "muted-dream"] as const) {
        const req = makeRequest({
          appearance: appearanceForPalette(palette === "muted-dream" ? AGENT_PALETTE_IDS[0] : palette),
          muted: palette === "muted-dream",
          size: 32,
          scale: 2,
          pose,
          view: "front",
        });
        const templated = renderAgentAvatarSvg(req);
        const direct = stripMetadata(
          renderAgentSvg(req.appearance, req.size, req.scale, req.pose, req.muted, req.view),
        );
        expect(templated).toBe(direct);

        const templatedRaw = await sharp(Buffer.from(templated)).ensureAlpha().raw().toBuffer();
        const directRaw = await sharp(Buffer.from(direct)).ensureAlpha().raw().toBuffer();
        expect(templatedRaw.equals(directRaw)).toBe(true);
      }
    }
  }, 20_000);

  it("prewarms canonical rest.png palettes once, serves 1x/same-geometry via downscale, coalesces foreground joins, and respects budget & storage guards", async () => {
    expect(DEFAULT_AGENT_AVATAR_PREWARM_SIZES).toEqual([24, 32, 16, 20, 48]);

    let firstRelease!: () => void;
    let firstBlocked = true;
    const render = vi.fn(async (req: AgentAvatarRequest) => {
      if (firstBlocked) {
        firstBlocked = false;
        await new Promise<void>((resolve) => {
          firstRelease = resolve;
        });
      }
      return makeSyntheticPng(req.size * req.scale);
    });

    const service = createAgentAvatarService(null, render, {
      prewarmSizes: [24, 48],
    });
    cleanups.push(() => service.close());

    // Start prewarm and verify trackIdleWork sees active work while in-flight
    const prewarmPromise = service.prewarmCommonRest();
    let warmedCount: number;
    let duplicateCount: number;
    let joinedResult: Awaited<ReturnType<typeof service.get>>;
    try {
      await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
      expect(idleWorkSnapshot().active).toBeGreaterThanOrEqual(1);

      // Concurrent foreground get() for the first palette coalesces onto the in-flight prewarm render
      const firstPaletteReq = makeRequest({
        appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]),
        size: 24,
        scale: 2,
        pose: "rest",
        view: "front",
        background: "transparent",
      });
      const joinedForeground = service.get(firstPaletteReq, "browser-client");
      // Second prewarmCommonRest() call while in-flight coalesces onto the same promise
      const duplicatePrewarm = service.prewarmCommonRest();

      firstRelease();
      [warmedCount, duplicateCount, joinedResult] = await Promise.all([
        prewarmPromise,
        duplicatePrewarm,
        joinedForeground,
      ]);
    } finally {
      firstRelease?.();
    }
    const expectedCount = (AGENT_PALETTE_IDS.length + 1) * 2;
    expect(warmedCount).toBe(expectedCount);
    expect(duplicateCount).toBe(expectedCount);
    expect(render).toHaveBeenCalledTimes(expectedCount);
    expect(await sharp(joinedResult.bytes).metadata()).toMatchObject({ width: 48, height: 48, format: "png" });

    // Subsequent 2x requests hit L1 memory, and 1x / 40@2x requests downscale with 0 extra renders
    for (const [size, scale, expectedPx] of [
      [24, 2, 48],
      [24, 1, 24],
      [48, 2, 96],
      [48, 1, 48],
      [40, 2, 80],
      [40, 1, 40],
    ] as const) {
      const res = await service.get(
        makeRequest({ appearance: appearanceForPalette("pink-lemonade"), size, scale, pose: "rest" }),
      );
      expect(await sharp(res.bytes).metadata()).toMatchObject({ width: expectedPx, height: expectedPx, format: "png" });
    }
    expect(render).toHaveBeenCalledTimes(expectedCount);

    // Calling prewarmCommonRest() again after completion is an idempotent no-op
    expect(await service.prewarmCommonRest()).toBe(0);
    expect(render).toHaveBeenCalledTimes(expectedCount);

    // Strictly enforces the 25% maxCacheBytes byte allowance: an oversized PNG is not cached,
    // and prewarm stops as soon as the next PNG would exceed the remaining 25% byte budget.
    const samplePng = await makeSyntheticPng(48);
    const oversizedRender = vi.fn(async () => samplePng);
    const oversizedBudgetService = createAgentAvatarService(null, oversizedRender, {
      maxCacheBytes: samplePng.length * 4 - 4, // 25% allowance is 1 byte smaller than a single PNG
      prewarmSizes: [24],
    });
    cleanups.push(() => oversizedBudgetService.close());
    expect(await oversizedBudgetService.prewarmCommonRest()).toBe(0);
    expect(oversizedRender).toHaveBeenCalledTimes(1);
    // Because the first PNG did not fit within the 25% allowance, it was not cached and get() renders fresh
    await oversizedBudgetService.get(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]), size: 24, scale: 2, pose: "rest" }),
    );
    expect(oversizedRender).toHaveBeenCalledTimes(2);

    const exactTwoRender = vi.fn(async () => samplePng);
    const exactTwoService = createAgentAvatarService(null, exactTwoRender, {
      maxCacheBytes: samplePng.length * 2 * 4, // 25% allowance fits exactly 2 PNGs
      prewarmSizes: [24],
    });
    cleanups.push(() => exactTwoService.close());
    expect(await exactTwoService.prewarmCommonRest()).toBe(2);
    expect(exactTwoRender).toHaveBeenCalledTimes(2);
    // First 2 palettes are warm in memory (0 extra renders); 3rd palette was not cached
    await exactTwoService.get(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]), size: 24, scale: 2, pose: "rest" }),
    );
    await exactTwoService.get(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[1]), size: 24, scale: 2, pose: "rest" }),
    );
    expect(exactTwoRender).toHaveBeenCalledTimes(2);
    await exactTwoService.get(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[2]), size: 24, scale: 2, pose: "rest" }),
    );
    expect(exactTwoRender).toHaveBeenCalledTimes(3);

    // Never runs background prewarm when a storage provider is attached (0 remote storage calls)
    const fakeStorage = {
      getObject: vi.fn(async () => {
        throw new Error("must not call storage during prewarm");
      }),
      putObject: vi.fn(async () => {
        throw new Error("must not call storage during prewarm");
      }),
    };
    const storageRender = vi.fn(async () => makeSyntheticPng(48));
    const storageService = createAgentAvatarService(fakeStorage as never, storageRender, { prewarmSizes: [24] });
    cleanups.push(() => storageService.close());
    expect(await storageService.prewarmCommonRest()).toBe(0);
    expect(storageRender).not.toHaveBeenCalled();
    expect(fakeStorage.getObject).not.toHaveBeenCalled();
    expect(fakeStorage.putObject).not.toHaveBeenCalled();
  });

  it("skips and aborts prewarming under idle task drain and shuts down cleanly on close()", async () => {
    cleanups.push(async () => {
      stopTaskDrain();
    });

    const render = vi.fn(async (req: AgentAvatarRequest) => makeSyntheticPng(req.size * req.scale));
    const drainedService = createAgentAvatarService(null, render, { prewarmSizes: [24] });
    cleanups.push(() => drainedService.close());

    startTaskDrain({ purpose: "idle" });
    expect(await drainedService.prewarmCommonRest()).toBe(0);
    expect(render).not.toHaveBeenCalled();
    stopTaskDrain();

    // Starting idle drain mid-prewarm stops remaining palettes immediately
    let releaseFirst!: () => void;
    let calls = 0;
    const midDrainRender = vi.fn(async (req: AgentAvatarRequest) => {
      calls++;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return makeSyntheticPng(req.size * req.scale);
    });
    const midDrainService = createAgentAvatarService(null, midDrainRender, { prewarmSizes: [24] });
    cleanups.push(() => midDrainService.close());

    const midPrewarm = midDrainService.prewarmCommonRest();
    await vi.waitFor(() => expect(midDrainRender).toHaveBeenCalledTimes(1));
    startTaskDrain({ purpose: "idle" });
    releaseFirst();
    expect(await midPrewarm).toBe(1);
    expect(midDrainRender).toHaveBeenCalledTimes(1);
    stopTaskDrain();

    // Closing a service while prewarm is active cancels remaining renders cleanly
    let releaseCloseRender!: () => void;
    const closeRender = vi.fn(async (req: AgentAvatarRequest) => {
      await new Promise<void>((resolve) => {
        releaseCloseRender = resolve;
      });
      return makeSyntheticPng(req.size * req.scale);
    });
    const closingService = createAgentAvatarService(null, closeRender, { prewarmSizes: [24] });
    const closingPrewarm = closingService.prewarmCommonRest();
    await vi.waitFor(() => expect(closeRender).toHaveBeenCalledTimes(1));

    const closePromise = closingService.close();
    releaseCloseRender();
    await closePromise;
    expect(await closingPrewarm).toBe(1);
    expect(closeRender).toHaveBeenCalledTimes(1);

    // Explicit startup prewarm option on agentAvatarRoutes tears down cleanly on close()
    const routes = agentAvatarRoutes(undefined, { prewarmOnStartup: true });
    await routes.close();
  });

  it("prioritizes live high-priority pool renders ahead of queued low-priority prewarm work", async () => {
    const pool = createAgentAvatarPool({
      concurrency: 1,
      maxQueue: 3,
      idleTimeoutMs: 5_000,
      prewarmOnCreate: false,
    });
    cleanups.push(() => pool.close());

    const completionOrder: string[] = [];
    const first = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]), size: 24, scale: 2 }),
      { priority: "low" },
    ).then((buf) => {
      completionOrder.push("low-1");
      return buf;
    });
    const queuedLowA = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[1]), size: 24, scale: 2 }),
      { priority: "low" },
    ).then((buf) => {
      completionOrder.push("low-2");
      return buf;
    });
    const queuedLowB = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[2]), size: 24, scale: 2 }),
      { priority: "low" },
    ).then((buf) => {
      completionOrder.push("low-3");
      return buf;
    });
    const liveHigh = pool.render(
      makeRequest({ appearance: appearanceForPalette("coral-current"), size: 16, scale: 2 }),
    ).then((buf) => {
      completionOrder.push("high-coral");
      return buf;
    });

    const [r1, r2, r3, r4] = await Promise.all([first, queuedLowA, queuedLowB, liveHigh]);
    expect(r1.length).toBeGreaterThan(0);
    expect(r2.length).toBeGreaterThan(0);
    expect(r3.length).toBeGreaterThan(0);
    expect(r4.length).toBeGreaterThan(0);
    expect(completionOrder[0]).toBe("low-1");
    expect(completionOrder[1]).toBe("high-coral");
  }, 20_000);

  it("evicts queued low-priority jobs when a live high-priority render arrives at maxQueue and rejects low-priority overflow", async () => {
    const pool = createAgentAvatarPool({
      concurrency: 1,
      maxQueue: 1,
      idleTimeoutMs: 5_000,
      prewarmOnCreate: false,
    });
    cleanups.push(() => pool.close());

    const activeRender = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]), size: 24, scale: 2 }),
      { priority: "low" },
    );
    const evictedLow = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[1]), size: 24, scale: 2 }),
      { priority: "low" },
    );
    const liveHigh = pool.render(
      makeRequest({ appearance: appearanceForPalette("coral-current"), size: 16, scale: 2 }),
    );
    const rejectedLow = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[2]), size: 24, scale: 2 }),
      { priority: "low" },
    );

    await expect(evictedLow).rejects.toThrow("Avatar renderer is busy");
    await expect(rejectedLow).rejects.toThrow("Avatar renderer is busy");
    const [activeBytes, highBytes] = await Promise.all([activeRender, liveHigh]);
    expect(activeBytes.length).toBeGreaterThan(0);
    expect(highBytes.length).toBeGreaterThan(0);
  }, 20_000);

  it("downscales coral-current 32@1x from warm prewarmed 32@2x with zero extra renders", async () => {
    const render = vi.fn(async (req: AgentAvatarRequest) => makeSyntheticPng(req.size * req.scale));
    const service = createAgentAvatarService(null, render, {
      prewarmSizes: [32],
    });
    cleanups.push(() => service.close());

    await service.prewarmCommonRest();
    const rendersBefore32x1 = render.mock.calls.length;
    const coral32x1 = await service.get(
      makeRequest({ appearance: appearanceForPalette("coral-current"), size: 32, scale: 1 }),
      "live-browser",
    );
    expect(render.mock.calls.length).toBe(rendersBefore32x1);
    expect(await sharp(coral32x1.bytes).metadata()).toMatchObject({ width: 32, height: 32, format: "png" });
  });

  it("promotes a queued low-priority job to high priority so it is not evicted under queue pressure and retries if an joined prewarm fails", async () => {
    const pool = createAgentAvatarPool({
      concurrency: 1,
      maxQueue: 2,
      idleTimeoutMs: 5_000,
      prewarmOnCreate: false,
    });
    cleanups.push(() => pool.close());

    const activeRender = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]), size: 24, scale: 2 }),
      { priority: "low", key: "active-low" },
    );
    const promotedJob = pool.render(
      makeRequest({ appearance: appearanceForPalette("coral-current"), size: 16, scale: 2 }),
      { priority: "low", key: "coral-16" },
    );
    const unpromotedLow = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[1]), size: 24, scale: 2 }),
      { priority: "low", key: "evict-me" },
    );
    expect(pool.promote("coral-16")).toBe(true);
    expect(pool.promote("coral-16")).toBe(false);

    const incomingHigh = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[2]), size: 16, scale: 2 }),
    );

    await expect(unpromotedLow).rejects.toThrow("Avatar renderer is busy");
    const [activeBytes, promotedBytes, highBytes] = await Promise.all([activeRender, promotedJob, incomingHigh]);
    expect(activeBytes.length).toBeGreaterThan(0);
    expect(promotedBytes.length).toBeGreaterThan(0);
    expect(highBytes.length).toBeGreaterThan(0);

    let rejectFirst!: (error: Error) => void;
    let calls = 0;
    const render = vi.fn(async (req: AgentAvatarRequest) => {
      calls++;
      if (calls === 1) {
        return await new Promise<Buffer>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return makeSyntheticPng(req.size * req.scale);
    });
    const service = createAgentAvatarService(null, render, { prewarmSizes: [24] });
    cleanups.push(() => service.close());

    const prewarmPromise = service.prewarmCommonRest();
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));

    const liveGet = service.get(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]), size: 24, scale: 2 }),
      "live-browser",
    );
    rejectFirst(new Error("Avatar renderer is busy"));

    const liveResult = await liveGet;
    expect(await sharp(liveResult.bytes).metadata()).toMatchObject({ width: 48, height: 48, format: "png" });
    await prewarmPromise;
  }, 20_000);

  it("holds low-priority jobs while any high-priority render is active and resumes them once activeHigh reaches zero", async () => {
    const pool = createAgentAvatarPool({
      concurrency: 2,
      maxQueue: 4,
      idleTimeoutMs: 5_000,
      prewarmOnCreate: false,
    });
    cleanups.push(() => pool.close());

    const high1 = pool.render(
      makeRequest({ appearance: appearanceForPalette("coral-current"), size: 24, scale: 2 }),
    );
    expect(pool.workerCount).toBe(1);

    const low1 = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]), size: 24, scale: 2 }),
      { priority: "low" },
    );
    expect(pool.workerCount).toBe(1);

    const high2 = pool.render(
      makeRequest({ appearance: appearanceForPalette(AGENT_PALETTE_IDS[1]), size: 24, scale: 2 }),
    );
    expect(pool.workerCount).toBe(2);

    const [r1, r2, r3] = await Promise.all([high1, high2, low1]);
    expect(r1.length).toBeGreaterThan(0);
    expect(r2.length).toBeGreaterThan(0);
    expect(r3.length).toBeGreaterThan(0);
  }, 20_000);

  it("prewarms default portrait sizes alongside front sizes and serves portrait requests without cold renders", async () => {
    const pngByPx = new Map<number, Buffer>();
    const render = vi.fn(async (req: AgentAvatarRequest) => {
      const px = req.size * req.scale;
      let buf = pngByPx.get(px);
      if (!buf) {
        buf = await makeSyntheticPng(px);
        pngByPx.set(px, buf);
      }
      return buf;
    });
    const service = createAgentAvatarService(null, render);
    cleanups.push(() => service.close());

    const warmed = await service.prewarmCommonRest();
    const expectedCount = (AGENT_PALETTE_IDS.length + 1) * (5 + 2);
    expect(warmed).toBe(expectedCount);
    expect(render).toHaveBeenCalledTimes(expectedCount);
    expect(render).toHaveBeenCalledWith(expect.objectContaining({ view: "portrait", size: 128, scale: 2, pose: "rest" }));
    expect(render).toHaveBeenCalledWith(expect.objectContaining({ view: "portrait", size: 48, scale: 2, pose: "rest" }));

    for (const [size, scale, expectedPx] of [
      [128, 2, 256],
      [128, 1, 128],
      [96, 2, 192],
      [64, 1, 64],
      [48, 2, 96],
      [48, 1, 48],
      [40, 2, 80],
    ] as const) {
      const res = await service.get(
        makeRequest({ appearance: appearanceForPalette("coral-current"), size, scale, pose: "rest", view: "portrait" }),
        "org-chart",
      );
      expect(await sharp(res.bytes).metadata()).toMatchObject({ width: expectedPx, height: expectedPx, format: "png" });
    }
    expect(render).toHaveBeenCalledTimes(expectedCount);
  });
});

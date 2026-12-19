import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { AGENT_PALETTE_IDS, appearanceForPalette, type AgentAvatarSize, type AgentAvatarView, type AgentPaletteId } from "@paperclipai/shared";
import {
  buildAgentAvatarPrewarmTargets,
  createAgentAvatarService,
  DEFAULT_AGENT_AVATAR_PREWARM_PORTRAIT_SIZES,
  DEFAULT_AGENT_AVATAR_PREWARM_SIZES,
  DEFAULT_AGENT_AVATAR_PREWARM_TARGETS,
  defaultPrewarmConcurrency,
  type AgentAvatarRequest,
} from "../services/agent-avatars.js";
import { createAgentAvatarPool } from "../services/agent-avatar-pool.js";
import { startTaskDrain, stopTaskDrain } from "../services/task-admission.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  stopTaskDrain();
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function makeSyntheticPng(pixelSize: number): Promise<Buffer> {
  return await sharp({
    create: { width: pixelSize, height: pixelSize, channels: 4, background: { r: 64, g: 140, b: 255, alpha: 1 } },
  }).png({ compressionLevel: 2, adaptiveFiltering: false }).toBuffer();
}

function makeReq(palette: AgentPaletteId = AGENT_PALETTE_IDS[0], overrides: Partial<AgentAvatarRequest> = {}): AgentAvatarRequest {
  return { appearance: appearanceForPalette(palette), size: 24, scale: 2, pose: "rest", muted: false, ...overrides };
}

describe("agent avatar prewarm ordering and bounded pipelining", () => {
  it("warms portrait:128 and portrait:48 ahead of secondary front sizes from one target builder", async () => {
    expect(DEFAULT_AGENT_AVATAR_PREWARM_TARGETS).toEqual(
      buildAgentAvatarPrewarmTargets(DEFAULT_AGENT_AVATAR_PREWARM_SIZES, DEFAULT_AGENT_AVATAR_PREWARM_PORTRAIT_SIZES),
    );
    expect(DEFAULT_AGENT_AVATAR_PREWARM_TARGETS).toEqual([
      { size: 24, view: "front" },
      { size: 32, view: "front" },
      { size: 128, view: "portrait" },
      { size: 48, view: "portrait" },
      { size: 16, view: "front" },
      { size: 20, view: "front" },
      { size: 48, view: "front" },
    ]);

    const pngByPx = new Map<number, Buffer>();
    const seenTargets: Array<{ size: AgentAvatarSize; view: AgentAvatarView }> = [];
    const render = vi.fn(async (req: AgentAvatarRequest) => {
      const view: AgentAvatarView = req.view ?? "front";
      const prev = seenTargets[seenTargets.length - 1];
      if (!prev || prev.size !== req.size || prev.view !== view) seenTargets.push({ size: req.size, view });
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

    const paletteCount = AGENT_PALETTE_IDS.length + 1;
    expect(await service.prewarmCommonRest()).toBe(paletteCount * DEFAULT_AGENT_AVATAR_PREWARM_TARGETS.length);
    expect(seenTargets).toEqual(DEFAULT_AGENT_AVATAR_PREWARM_TARGETS);
    expect(render.mock.calls.findIndex(([req]) => req.view === "portrait" && req.size === 128)).toBe(paletteCount * 2);

    const customSeen: Array<{ size: AgentAvatarSize; view: AgentAvatarView }> = [];
    const customService = createAgentAvatarService(
      null,
      async (req) => {
        const view: AgentAvatarView = req.view ?? "front";
        const prev = customSeen[customSeen.length - 1];
        if (!prev || prev.size !== req.size || prev.view !== view) customSeen.push({ size: req.size, view });
        return pngByPx.get(req.size * req.scale) ?? makeSyntheticPng(req.size * req.scale);
      },
      { prewarmSizes: [24, 32, 48], prewarmPortraitSizes: [128] },
    );
    cleanups.push(() => customService.close());
    await customService.prewarmCommonRest();
    expect(customSeen).toEqual([
      { size: 24, view: "front" },
      { size: 32, view: "front" },
      { size: 128, view: "portrait" },
      { size: 48, view: "front" },
    ]);
  });

  it("pipelines prewarm across bounded concurrency and enforces reserved foreground slots inside the pool", async () => {
    expect(defaultPrewarmConcurrency(1)).toBe(1);
    expect(defaultPrewarmConcurrency(2)).toBe(1);
    expect(defaultPrewarmConcurrency(3)).toBe(2);
    expect(defaultPrewarmConcurrency(4)).toBe(2);
    expect(defaultPrewarmConcurrency(8)).toBe(2);

    const png = await makeSyntheticPng(48);
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    let gatedCount = 0;
    const render = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      try {
        if (gatedCount < 2) {
          gatedCount++;
          await new Promise<void>((resolve) => gates.push(resolve));
        }
        return png;
      } finally {
        active--;
      }
    });

    const service = createAgentAvatarService(null, render, { prewarmSizes: [24], prewarmConcurrency: 2 });
    cleanups.push(() => service.close());

    const prewarmPromise = service.prewarmCommonRest();
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(peak).toBe(2);
    expect(active).toBe(2);

    gates.splice(0).forEach((release) => release());
    expect(await prewarmPromise).toBe(AGENT_PALETTE_IDS.length + 1);
    expect(peak).toBe(2);

    const pool = createAgentAvatarPool({ concurrency: 2, maxQueue: 4, idleTimeoutMs: 5_000, prewarmOnCreate: false });
    cleanups.push(() => pool.close());
    expect(pool.concurrency).toBe(2);

    const low1 = pool.render(makeReq(AGENT_PALETTE_IDS[0]), { priority: "low" });
    const low2 = pool.render(makeReq(AGENT_PALETTE_IDS[1]), { priority: "low" });
    const low3 = pool.render(makeReq(AGENT_PALETTE_IDS[2]), { priority: "low" });
    expect(pool.workerCount).toBe(1);

    const high1 = pool.render(makeReq("coral-current", { size: 64, scale: 1, pose: "working" }));
    expect(pool.workerCount).toBe(2);

    const poolResults = await Promise.all([low1, low2, low3, high1]);
    expect(poolResults.every((buf) => buf.length > 0)).toBe(true);

    const singlePool = createAgentAvatarPool({ concurrency: 1, maxQueue: 2, idleTimeoutMs: 5_000, prewarmOnCreate: false });
    cleanups.push(() => singlePool.close());
    const singleLow = singlePool.render(makeReq(AGENT_PALETTE_IDS[0]), { priority: "low" });
    expect(singlePool.workerCount).toBe(1);
    expect((await singleLow).length).toBeGreaterThan(0);
  }, 20_000);

  it("enforces prewarmBudgetBytes strictly without overshooting under concurrent prewarm", async () => {
    const samplePng = await makeSyntheticPng(48);
    const gates: Array<() => void> = [];
    const renderOne = vi.fn(async () => {
      if (gates.length < 2) await new Promise<void>((resolve) => gates.push(resolve));
      return samplePng;
    });

    const fitOneService = createAgentAvatarService(null, renderOne, {
      maxCacheBytes: samplePng.length * 4,
      prewarmSizes: [24],
      prewarmConcurrency: 2,
    });
    cleanups.push(() => fitOneService.close());

    const pOne = fitOneService.prewarmCommonRest();
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[0]!();
    gates[1]!();
    expect(await pOne).toBe(1);
    expect(renderOne).toHaveBeenCalledTimes(2);

    await fitOneService.get(makeReq(AGENT_PALETTE_IDS[0]));
    expect(renderOne).toHaveBeenCalledTimes(2);
    await fitOneService.get(makeReq(AGENT_PALETTE_IDS[1]));
    expect(renderOne).toHaveBeenCalledTimes(3);

    const renderThree = vi.fn(async () => samplePng);
    const fitThreeService = createAgentAvatarService(null, renderThree, {
      maxCacheBytes: samplePng.length * 3 * 4,
      prewarmSizes: [24],
      prewarmConcurrency: 2,
    });
    cleanups.push(() => fitThreeService.close());
    expect(await fitThreeService.prewarmCommonRest()).toBe(3);
  });

  it("aborts remaining pipelined prewarm renders when idle task drain activates", async () => {
    const samplePng = await makeSyntheticPng(48);
    const gates: Array<() => void> = [];
    const render = vi.fn(async () => {
      await new Promise<void>((resolve) => gates.push(resolve));
      return samplePng;
    });

    const service = createAgentAvatarService(null, render, { prewarmSizes: [24], prewarmConcurrency: 2 });
    cleanups.push(() => service.close());

    const prewarmPromise = service.prewarmCommonRest();
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    startTaskDrain({ purpose: "idle" });
    gates.splice(0).forEach((release) => release());

    expect(await prewarmPromise).toBe(2);
    expect(render).toHaveBeenCalledTimes(2);
  });
});

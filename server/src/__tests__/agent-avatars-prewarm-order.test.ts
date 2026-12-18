import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  AGENT_PALETTE_IDS,
  appearanceForPalette,
  type AgentAvatarSize,
  type AgentAvatarView,
} from "@paperclipai/shared";
import {
  createAgentAvatarService,
  DEFAULT_AGENT_AVATAR_PREWARM_TARGETS,
  defaultPrewarmConcurrency,
  type AgentAvatarRequest,
} from "../services/agent-avatars.js";
import { startTaskDrain, stopTaskDrain } from "../services/task-admission.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  stopTaskDrain();
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function makeSyntheticPng(pixelSize: number): Promise<Buffer> {
  return await sharp({
    create: {
      width: pixelSize,
      height: pixelSize,
      channels: 4,
      background: { r: 64, g: 140, b: 255, alpha: 1 },
    },
  })
    .png({ compressionLevel: 2, adaptiveFiltering: false })
    .toBuffer();
}

describe("agent avatar prewarm ordering and bounded pipelining", () => {
  it("warms portrait:128 and portrait:48 ahead of secondary front sizes by default", async () => {
    expect(DEFAULT_AGENT_AVATAR_PREWARM_TARGETS).toEqual([
      { size: 24, view: "front" },
      { size: 32, view: "front" },
      { size: 128, view: "portrait" },
      { size: 48, view: "portrait" },
      { size: 48, view: "front" },
      { size: 16, view: "front" },
      { size: 20, view: "front" },
    ]);

    const pngByPx = new Map<number, Buffer>();
    const seenTargets: Array<{ size: AgentAvatarSize; view: AgentAvatarView }> = [];
    const render = vi.fn(async (req: AgentAvatarRequest) => {
      const view: AgentAvatarView = req.view ?? "front";
      const prev = seenTargets[seenTargets.length - 1];
      if (!prev || prev.size !== req.size || prev.view !== view) {
        seenTargets.push({ size: req.size, view });
      }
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
    const warmed = await service.prewarmCommonRest();
    expect(warmed).toBe(paletteCount * DEFAULT_AGENT_AVATAR_PREWARM_TARGETS.length);
    expect(seenTargets).toEqual(DEFAULT_AGENT_AVATAR_PREWARM_TARGETS);

    const firstPortrait128Index = render.mock.calls.findIndex(
      ([req]) => req.view === "portrait" && req.size === 128,
    );
    expect(firstPortrait128Index).toBe(paletteCount * 2);
  });

  it("reserves at least one pool slot for foreground renders and pipelines across bounded concurrency", async () => {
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

    const service = createAgentAvatarService(null, render, {
      prewarmSizes: [24],
      prewarmConcurrency: 2,
    });
    cleanups.push(() => service.close());

    const prewarmPromise = service.prewarmCommonRest();
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(peak).toBe(2);
    expect(active).toBe(2);

    gates.splice(0).forEach((release) => release());
    const warmed = await prewarmPromise;
    expect(warmed).toBe(AGENT_PALETTE_IDS.length + 1);
    expect(peak).toBe(2);
  });

  it("enforces prewarmBudgetBytes strictly without overshooting under concurrent prewarm", async () => {
    const samplePng = await makeSyntheticPng(48);
    const gates: Array<() => void> = [];
    const renderOne = vi.fn(async () => {
      if (gates.length < 2) {
        await new Promise<void>((resolve) => gates.push(resolve));
      }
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

    await fitOneService.get({
      appearance: appearanceForPalette(AGENT_PALETTE_IDS[0]),
      size: 24,
      scale: 2,
      pose: "rest",
      muted: false,
    });
    expect(renderOne).toHaveBeenCalledTimes(2);

    await fitOneService.get({
      appearance: appearanceForPalette(AGENT_PALETTE_IDS[1]),
      size: 24,
      scale: 2,
      pose: "rest",
      muted: false,
    });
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

    const service = createAgentAvatarService(null, render, {
      prewarmSizes: [24],
      prewarmConcurrency: 2,
    });
    cleanups.push(() => service.close());

    const prewarmPromise = service.prewarmCommonRest();
    await vi.waitFor(() => expect(gates).toHaveLength(2));

    startTaskDrain({ purpose: "idle" });
    gates.splice(0).forEach((release) => release());

    expect(await prewarmPromise).toBe(2);
    expect(render).toHaveBeenCalledTimes(2);
  });

  it("serves foreground high-priority renders ahead of pipelined background prewarm on the worker pool", async () => {
    const service = createAgentAvatarService(null, undefined, {
      prewarmWorker: true,
      prewarmSizes: [24, 32],
      prewarmPortraitSizes: [128],
    });
    cleanups.push(() => service.close());

    let prewarmFinished = false;
    const prewarmPromise = service.prewarmCommonRest().then((count) => {
      prewarmFinished = true;
      return count;
    });

    const foreground = await service.get(
      {
        appearance: appearanceForPalette("coral-current"),
        size: 64,
        scale: 1,
        pose: "working",
        muted: false,
        view: "front",
      },
      "foreground-browser",
    );

    expect(await sharp(foreground.bytes).metadata()).toMatchObject({ width: 64, height: 64, format: "png" });
    expect(prewarmFinished).toBe(false);

    const warmed = await prewarmPromise;
    expect(warmed).toBe((AGENT_PALETTE_IDS.length + 1) * 3);
  }, 20_000);
});

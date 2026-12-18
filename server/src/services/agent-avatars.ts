import { createHash } from "node:crypto";
import sharp from "sharp";
import {
  AGENT_PALETTE_IDS,
  appearanceForPalette,
  type AgentAppearance,
  type AgentAvatarSize,
  type AgentAvatarBackground,
  type AgentAvatarView,
  type AgentPaletteId,
  type CharacterState,
} from "@paperclipai/shared";
import type { StorageProvider } from "../storage/types.js";
import { createInviteRateLimiter } from "./invite-rate-limit.js";
import {
  createAgentAvatarPool,
  DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY,
  type AgentAvatarRenderPriority,
} from "./agent-avatar-pool.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./task-admission.js";

export interface AgentAvatarRequest {
  appearance: AgentAppearance;
  size: AgentAvatarSize;
  scale: 1 | 2;
  pose: CharacterState;
  muted: boolean;
  background?: AgentAvatarBackground;
  view?: AgentAvatarView;
}

export interface AgentAvatarResult {
  bytes: Buffer;
  byteSize: number;
  etag: string;
}

export interface AgentAvatarPrewarmTarget {
  size: AgentAvatarSize;
  view: AgentAvatarView;
}

export interface AgentAvatarServiceOptions {
  maxCacheBytes?: number;
  prewarmWorker?: boolean;
  prewarmCommonRest?: boolean;
  prewarmSizes?: readonly AgentAvatarSize[];
  prewarmPortraitSizes?: readonly AgentAvatarSize[];
  prewarmConcurrency?: number;
  maxResizeConcurrency?: number;
  maxResizeQueue?: number;
  downscale?: (sourceBytes: Buffer, targetPixelSize: number) => Promise<Buffer>;
}

export const DEFAULT_AGENT_AVATAR_CACHE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_AGENT_AVATAR_RESIZE_CONCURRENCY = DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY;
export const DEFAULT_AGENT_AVATAR_RESIZE_MAX_QUEUE = 64;
/**
 * Hot UI `rest.png` display sizes prewarmed at 2x (ordered most-frequent first).
 * Each 2x entry also serves its 1x counterpart (and 48@2x serves 40@1x/2x) via fast sharp downscale.
 * 18 palettes × 5 sizes = 90 PNGs (~277 KiB total, <1% of the 32 MiB cache budget).
 */
export const DEFAULT_AGENT_AVATAR_PREWARM_SIZES: readonly AgentAvatarSize[] = [24, 32, 16, 20, 48] as const;
export const DEFAULT_AGENT_AVATAR_PREWARM_PORTRAIT_SIZES: readonly AgentAvatarSize[] = [48, 128] as const;
export const DEFAULT_AGENT_AVATAR_PREWARM_TARGETS: readonly AgentAvatarPrewarmTarget[] = [
  { size: 24, view: "front" },
  { size: 32, view: "front" },
  { size: 128, view: "portrait" },
  { size: 48, view: "portrait" },
  { size: 48, view: "front" },
  { size: 16, view: "front" },
  { size: 20, view: "front" },
] as const;

export function defaultPrewarmConcurrency(poolConcurrency = DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY): number {
  return Math.max(1, Math.min(2, Math.floor(poolConcurrency) - 1));
}
const PREWARM_CACHE_BUDGET_RATIO = 0.25;
const MAX_AGENT_AVATAR_OBJECT_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPngBuffer(bytes: Buffer): boolean {
  return bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

/**
 * Maps a cap-v1 display size to its exact ClipLab vector-geometry equivalence class.
 * Verified against `packages/shared/src/cliplab/renderer.ts` (`faceForSize`, `compactMouthOffset`,
 * `squareBottom`, camera `padding`/`safeHalf`/`zoom`): sizes in the same group emit identical
 * normalized SVG geometry and can be downscaled cleanly via Lanczos3 without re-rendering SVG.
 */
export function avatarGeometryGroup(size: AgentAvatarSize): string {
  if (size === 40 || size === 48) return "40-48";
  if (size === 64 || size === 96 || size === 128) return "64-128";
  if (size === 256 || size === 512) return "256-512";
  return String(size);
}

export function avatarGeometryKey(request: AgentAvatarRequest): string {
  const { appearance, size, pose, muted, background, view } = request;
  return `${appearance.characterVersion}/${muted ? "muted-dream" : appearance.paletteId}/${pose}/${background === "paperclip-dark" ? "paperclip-dark" : "transparent"}/${view === "portrait" ? "portrait" : "front"}/${avatarGeometryGroup(size)}`;
}

export function avatarPixelSize(request: Pick<AgentAvatarRequest, "size" | "scale">): number {
  return request.size * request.scale;
}

async function downscaleAvatarPng(sourceBytes: Buffer, targetPixelSize: number): Promise<Buffer> {
  return await sharp(sourceBytes)
    .resize(targetPixelSize, targetPixelSize, { kernel: "lanczos3" })
    .png({ compressionLevel: 2, adaptiveFiltering: false })
    .toBuffer();
}

export function avatarCacheKey(request: AgentAvatarRequest) {
  const { appearance, size, scale, pose, muted, background, view } = request;
  return `generated-agent-avatars/${appearance.characterVersion}/${muted ? "muted-dream" : appearance.paletteId}/${pose}-${size}-${scale}${background === "paperclip-dark" ? "-paperclip-dark-v1" : ""}${view === "portrait" ? "-portrait-v1" : ""}.png`;
}

export class AvatarAdmissionError extends Error {
  constructor(public readonly retryAfterSeconds: number) { super("Too many cold avatar requests"); }
}

function isStorageObjectMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (candidate.status === 404 || candidate.statusCode === 404 || candidate.$metadata?.httpStatusCode === 404) {
    return true;
  }
  return (
    typeof candidate.name === "string" && ["NoSuchKey", "NotFound"].includes(candidate.name)
  ) || (
    typeof candidate.code === "string" && ["NoSuchKey", "NotFound", "ENOENT", "ENOTDIR"].includes(candidate.code)
  );
}

async function readCachedObjectFromStorage(storage: StorageProvider, key: string): Promise<AgentAvatarResult | null> {
  let object;
  try {
    object = await storage.getObject({ objectKey: key });
  } catch (error) {
    if (isStorageObjectMissing(error)) return null;
    throw error;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of object.stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.length;
      if (total > MAX_AGENT_AVATAR_OBJECT_BYTES) {
        object.stream.destroy();
        return null;
      }
      chunks.push(buf);
    }
  } catch (error) {
    object.stream.destroy();
    if (isStorageObjectMissing(error)) return null;
    throw error;
  }
  if (total === 0) return null;
  if (typeof object.contentLength === "number" && object.contentLength >= 0 && total !== object.contentLength) {
    return null;
  }
  const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, byteSize: bytes.length, etag: `"${sha256}"` };
}

export function createAgentAvatarService(
  storage?: StorageProvider | null,
  render?: (request: AgentAvatarRequest) => Promise<Buffer>,
  options?: AgentAvatarServiceOptions,
) {
  const shouldPrewarm =
    options?.prewarmWorker
    ?? (process.env.VITEST !== "true" && process.env.NODE_ENV !== "test");
  const pool = render ? undefined : createAgentAvatarPool({ prewarmOnCreate: shouldPrewarm });
  const poolPrewarmCap = Math.max(1, DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY - 1);
  const prewarmConcurrency = options?.prewarmConcurrency !== undefined
    ? Math.max(
        1,
        pool ? Math.min(Math.floor(options.prewarmConcurrency), poolPrewarmCap) : Math.floor(options.prewarmConcurrency),
      )
    : (pool ? defaultPrewarmConcurrency(DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY) : 1);
  const maxCacheBytes = Math.max(0, options?.maxCacheBytes ?? DEFAULT_AGENT_AVATAR_CACHE_BYTES);
  const maxResizeConcurrency = Math.max(1, options?.maxResizeConcurrency ?? DEFAULT_AGENT_AVATAR_RESIZE_CONCURRENCY);
  const maxResizeQueue = Math.max(0, options?.maxResizeQueue ?? DEFAULT_AGENT_AVATAR_RESIZE_MAX_QUEUE);
  const downscaleFn = options?.downscale ?? downscaleAvatarPng;
  const memoryCache = new Map<string, { result: AgentAvatarResult; geometryKey: string }>();
  const cachedByGeometry = new Map<string, Map<string, number>>();
  let cachedBytes = 0;
  const pending = new Map<string, Promise<AgentAvatarResult>>();
  const prewarmInflightKeys = new Set<string>();
  const pendingByGeometry = new Map<
    string,
    Map<string, { key: string; pixelSize: number; promise: Promise<AgentAvatarResult> }>
  >();
  // Only cold keys consume admission; warm images and single-flight joiners
  // remain available. Leave at least half the pool queue for other clients.
  const activeByClient = new Map<string, number>();
  const limiter = createInviteRateLimiter({ maxRequests: 256 });
  let closed = false;
  let prewarmTimer: ReturnType<typeof setTimeout> | undefined;
  let prewarmInflight: Promise<number> | undefined;
  let prewarmCompleted = false;
  let activeResizes = 0;
  const activeResizePromises = new Set<Promise<void>>();
  const resizeQueue: Array<{
    sourceBytes: Buffer;
    targetPixelSize: number;
    resolve: (bytes: Buffer) => void;
    reject: (error: Error) => void;
  }> = [];

  function drainResizeQueue(): void {
    while (!closed && activeResizes < maxResizeConcurrency && resizeQueue.length > 0) {
      const job = resizeQueue.shift()!;
      activeResizes++;
      const tracked = downscaleFn(job.sourceBytes, job.targetPixelSize)
        .then(
          (bytes) => {
            if (closed) job.reject(new Error("Avatar service closed"));
            else job.resolve(bytes);
          },
          (error) => {
            job.reject(error instanceof Error ? error : new Error(String(error)));
          },
        )
        .finally(() => {
          activeResizes--;
          activeResizePromises.delete(tracked);
          drainResizeQueue();
        });
      activeResizePromises.add(tracked);
    }
  }

  function enqueueDownscale(sourceBytes: Buffer, targetPixelSize: number): Promise<Buffer> {
    if (closed) return Promise.reject(new Error("Avatar service closed"));
    if (activeResizes >= maxResizeConcurrency && resizeQueue.length >= maxResizeQueue) {
      return Promise.reject(new AvatarAdmissionError(5));
    }
    return new Promise<Buffer>((resolve, reject) => {
      resizeQueue.push({ sourceBytes, targetPixelSize, resolve, reject });
      drainResizeQueue();
    });
  }

  async function withColdAdmission<T>(client: string, work: () => Promise<T>): Promise<T> {
    const active = activeByClient.get(client) ?? 0;
    if (active >= 32) throw new AvatarAdmissionError(5);
    const admission = limiter.consume(client);
    if (!admission.allowed) throw new AvatarAdmissionError(admission.retryAfterSeconds);
    activeByClient.set(client, active + 1);
    try {
      return await work();
    } finally {
      const remaining = (activeByClient.get(client) ?? 1) - 1;
      if (remaining) activeByClient.set(client, remaining);
      else activeByClient.delete(client);
    }
  }

  function readMemoryCache(key: string): AgentAvatarResult | undefined {
    const hit = memoryCache.get(key);
    if (!hit) return undefined;
    memoryCache.delete(key);
    memoryCache.set(key, hit);
    return hit.result;
  }

  function removeGeometryIndex(key: string, geometryKey: string): void {
    const group = cachedByGeometry.get(geometryKey);
    if (group) {
      group.delete(key);
      if (group.size === 0) cachedByGeometry.delete(geometryKey);
    }
  }

  function writeMemoryCache(key: string, entry: AgentAvatarResult, request: AgentAvatarRequest): void {
    const existing = memoryCache.get(key);
    if (existing) {
      cachedBytes -= existing.result.byteSize;
      memoryCache.delete(key);
      removeGeometryIndex(key, existing.geometryKey);
    }
    if (maxCacheBytes <= 0 || entry.byteSize > maxCacheBytes) return;
    while (cachedBytes + entry.byteSize > maxCacheBytes && memoryCache.size > 0) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = memoryCache.get(oldestKey);
      memoryCache.delete(oldestKey);
      if (oldest) {
        removeGeometryIndex(oldestKey, oldest.geometryKey);
        cachedBytes -= oldest.result.byteSize;
      }
    }
    const geometryKey = avatarGeometryKey(request);
    const pixelSize = avatarPixelSize(request);
    memoryCache.set(key, { result: entry, geometryKey });
    cachedBytes += entry.byteSize;
    let group = cachedByGeometry.get(geometryKey);
    if (!group) {
      group = new Map<string, number>();
      cachedByGeometry.set(geometryKey, group);
    }
    group.set(key, pixelSize);
  }

  function findWarmSameGeometrySource(
    geometryKey: string,
    targetPixelSize: number,
  ): { bytes: Buffer; pixelSize: number } | undefined {
    const group = cachedByGeometry.get(geometryKey);
    if (!group || group.size === 0) return undefined;
    let best: { bytes: Buffer; pixelSize: number } | undefined;
    for (const [candidateKey, candidatePixelSize] of group) {
      if (candidatePixelSize < targetPixelSize) continue;
      if (best && candidatePixelSize >= best.pixelSize) continue;
      const candidate = memoryCache.get(candidateKey)?.result;
      if (!candidate || !isPngBuffer(candidate.bytes)) continue;
      best = { bytes: candidate.bytes, pixelSize: candidatePixelSize };
      if (candidatePixelSize === targetPixelSize) break;
    }
    return best;
  }

  function findInflightSameGeometrySource(
    geometryKey: string,
    targetPixelSize: number,
  ): { key: string; pixelSize: number; promise: Promise<AgentAvatarResult> } | undefined {
    const group = pendingByGeometry.get(geometryKey);
    if (!group || group.size === 0) return undefined;
    let best: { key: string; pixelSize: number; promise: Promise<AgentAvatarResult> } | undefined;
    for (const entry of group.values()) {
      if (entry.pixelSize < targetPixelSize) continue;
      if (best && entry.pixelSize >= best.pixelSize) continue;
      best = entry;
      if (entry.pixelSize === targetPixelSize) break;
    }
    return best;
  }

  async function storeAndCacheAvatar(
    request: AgentAvatarRequest,
    key: string,
    bytes: Buffer,
    cacheBudgetBytes?: number,
  ): Promise<AgentAvatarResult> {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (storage) {
      await storage.putObject({ objectKey: key, body: bytes, contentLength: bytes.length, contentType: "image/png" });
    }
    const entry: AgentAvatarResult = { bytes, byteSize: bytes.length, etag: `"${sha256}"` };
    if (cacheBudgetBytes === undefined || cachedBytes + entry.byteSize <= cacheBudgetBytes) {
      writeMemoryCache(key, entry, request);
    }
    return entry;
  }

  async function tryDeriveFromPng(
    request: AgentAvatarRequest,
    key: string,
    sourceBytes: Buffer,
    sourcePixelSize: number,
  ): Promise<AgentAvatarResult | null> {
    if (!isPngBuffer(sourceBytes)) return null;
    const targetPixelSize = avatarPixelSize(request);
    if (sourcePixelSize < targetPixelSize) return null;
    try {
      const bytes =
        sourcePixelSize === targetPixelSize
          ? sourceBytes
          : await enqueueDownscale(sourceBytes, targetPixelSize);
      return await storeAndCacheAvatar(request, key, bytes);
    } catch (error) {
      if (closed || error instanceof AvatarAdmissionError) throw error;
      return null;
    }
  }

  async function renderColdUncached(
    request: AgentAvatarRequest,
    key: string,
    cacheBudgetBytes?: number,
    priority: AgentAvatarRenderPriority = "high",
  ): Promise<AgentAvatarResult> {
    const bytes = await (render ? render(request) : pool!.render(request, { priority, key }));
    return await storeAndCacheAvatar(request, key, bytes, cacheBudgetBytes);
  }

  async function loadOrRender(request: AgentAvatarRequest, key: string, client: string): Promise<AgentAvatarResult> {
    const cached = readMemoryCache(key);
    if (cached) return cached;

    if (storage) {
      const stored = await readCachedObjectFromStorage(storage, key);
      if (stored) {
        writeMemoryCache(key, stored, request);
        return stored;
      }
    }

    return await withColdAdmission(client, () => renderColdUncached(request, key));
  }

  function prewarmCommonRest(): Promise<number> {
    if (closed || storage || prewarmCompleted || maxCacheBytes <= 0 || isIdleTaskDrainActive()) {
      return Promise.resolve(0);
    }
    if (prewarmInflight) return prewarmInflight;

    const prewarmBudgetBytes = Math.floor(maxCacheBytes * PREWARM_CACHE_BUDGET_RATIO);
    if (prewarmBudgetBytes <= 0) return Promise.resolve(0);
    const targets: readonly AgentAvatarPrewarmTarget[] =
      options?.prewarmSizes === undefined && options?.prewarmPortraitSizes === undefined
        ? DEFAULT_AGENT_AVATAR_PREWARM_TARGETS
        : [
            ...(options?.prewarmSizes ?? DEFAULT_AGENT_AVATAR_PREWARM_SIZES).map((size) => ({
              size,
              view: "front" as const,
            })),
            ...(
              options?.prewarmPortraitSizes
              ?? (options?.prewarmSizes !== undefined ? [] : DEFAULT_AGENT_AVATAR_PREWARM_PORTRAIT_SIZES)
            ).map((size) => ({
              size,
              view: "portrait" as const,
            })),
          ];
    const palettes: ReadonlyArray<AgentPaletteId | "muted-dream"> = [...AGENT_PALETTE_IDS, "muted-dream"];
    const workItems: AgentAvatarRequest[] = [];
    for (const { size, view } of targets) {
      for (const palette of palettes) {
        workItems.push({
          appearance: appearanceForPalette(palette === "muted-dream" ? AGENT_PALETTE_IDS[0] : palette),
          muted: palette === "muted-dream",
          size,
          scale: 2,
          pose: "rest",
          view,
          background: "transparent",
        });
      }
    }

    const run = trackIdleWork(
      (async (): Promise<number> => {
        let nextIndex = 0;
        let warmed = 0;
        let completedAll = true;
        let budgetExceeded = false;
        const workerCount = Math.min(prewarmConcurrency, workItems.length);

        const runWorker = async (): Promise<void> => {
          while (true) {
            if (closed || budgetExceeded || isIdleTaskDrainActive() || cachedBytes >= prewarmBudgetBytes) {
              completedAll = false;
              return;
            }
            if (nextIndex >= workItems.length) return;
            const req = workItems[nextIndex++]!;
            const key = avatarCacheKey(req);
            if (memoryCache.has(key) || pending.has(key)) continue;

            const geometryKey = avatarGeometryKey(req);
            const targetPixelSize = avatarPixelSize(req);
            const inflight = renderColdUncached(req, key, prewarmBudgetBytes, "low").finally(() => {
              if (pending.get(key) === inflight) {
                pending.delete(key);
                prewarmInflightKeys.delete(key);
              }
              const group = pendingByGeometry.get(geometryKey);
              if (group && group.get(key)?.promise === inflight) {
                group.delete(key);
                if (group.size === 0) pendingByGeometry.delete(geometryKey);
              }
            });
            pending.set(key, inflight);
            prewarmInflightKeys.add(key);
            let group = pendingByGeometry.get(geometryKey);
            if (!group) {
              group = new Map();
              pendingByGeometry.set(geometryKey, group);
            }
            group.set(key, { key, pixelSize: targetPixelSize, promise: inflight });

            try {
              await inflight;
              if (memoryCache.has(key)) {
                warmed++;
              } else {
                budgetExceeded = true;
                completedAll = false;
                return;
              }
            } catch {
              completedAll = false;
              if (closed) return;
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        if (completedAll && !closed) prewarmCompleted = true;
        return warmed;
      })(),
    ).finally(() => {
      if (prewarmInflight === run) prewarmInflight = undefined;
    });

    prewarmInflight = run;
    return run;
  }

  if (options?.prewarmCommonRest && !storage) {
    prewarmTimer = setTimeout(() => {
      prewarmTimer = undefined;
      if (!closed && !isIdleTaskDrainActive()) {
        void prewarmCommonRest();
      }
    }, 0);
    prewarmTimer.unref();
  }

  async function getAvatar(request: AgentAvatarRequest, client = "unknown"): Promise<AgentAvatarResult> {
      const key = avatarCacheKey(request);
      const hit = readMemoryCache(key);
      if (hit) return hit;
      let inflight = pending.get(key);
      if (inflight) {
        const joinedPrewarm = prewarmInflightKeys.has(key);
        if (joinedPrewarm) {
          pool?.promote(key);
        }
        try {
          return await inflight;
        } catch (error) {
          if (joinedPrewarm && !closed) {
            if (pending.get(key) === inflight) {
              pending.delete(key);
              prewarmInflightKeys.delete(key);
            }
            return await getAvatar(request, client);
          }
          throw error;
        }
      }
      if (!inflight) {
        const geometryKey = avatarGeometryKey(request);
        const targetPixelSize = avatarPixelSize(request);
        const warmSource = findWarmSameGeometrySource(geometryKey, targetPixelSize);
        if (warmSource) {
          inflight = withColdAdmission(client, async () => {
            const derived = await tryDeriveFromPng(request, key, warmSource.bytes, warmSource.pixelSize);
            if (derived) return derived;
            return await renderColdUncached(request, key);
          }).finally(() => pending.delete(key));
          pending.set(key, inflight);
        } else {
          const inflightSource = findInflightSameGeometrySource(geometryKey, targetPixelSize);
          if (inflightSource) {
            if (prewarmInflightKeys.has(inflightSource.key)) {
              pool?.promote(inflightSource.key);
            }
            inflight = withColdAdmission(client, async () => {
              let sourceResult: AgentAvatarResult | undefined;
              try {
                sourceResult = await inflightSource.promise;
              } catch {
              }
              if (sourceResult) {
                const derived = await tryDeriveFromPng(request, key, sourceResult.bytes, inflightSource.pixelSize);
                if (derived) return derived;
              }
              return await renderColdUncached(request, key);
            }).finally(() => pending.delete(key));
            pending.set(key, inflight);
          } else {
            inflight = loadOrRender(request, key, client).finally(() => {
              pending.delete(key);
              const group = pendingByGeometry.get(geometryKey);
              if (group) {
                group.delete(key);
                if (group.size === 0) pendingByGeometry.delete(geometryKey);
              }
            });
            pending.set(key, inflight);
            let group = pendingByGeometry.get(geometryKey);
            if (!group) {
              group = new Map();
              pendingByGeometry.set(geometryKey, group);
            }
            group.set(key, { key, pixelSize: targetPixelSize, promise: inflight });
          }
        }
      }
      return await inflight;
  }

  return {
    get: getAvatar,
    prewarmCommonRest,
    async close() {
      closed = true;
      if (prewarmTimer) {
        clearTimeout(prewarmTimer);
        prewarmTimer = undefined;
      }
      for (const job of resizeQueue.splice(0)) job.reject(new Error("Avatar service closed"));
      await Promise.allSettled([...activeResizePromises, prewarmInflight, pool?.close()]);
    },
  };
}

import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, or, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { withDirectoryPublicationLock } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { parseNativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { ensureSkillCacheDirectory } from "../skill-package-cache.js";
import { skillRunNeedsFilesSql } from "../skill-version-pins.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";

export const RUNTIME_ASSET_RETENTION_MS = 30 * 24 * 60 * 60_000;
const TOUCH_MS = 60 * 60_000;
const touched = new Map<string, number>();
const refreshing = new Map<string, Promise<unknown>>();
const observers = new Set<() => void>();
const root = () => path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets");
export function runtimeAssetPaths(digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid runtime asset digest");
  return { bundle: path.join(root(), "bundles", digest), manifest: path.join(root(), "manifests", `${digest}.json`),
    staging: path.join(root(), ".staging", digest) };
}

/** Persist an hourly access lease, under the same filesystem lock as deletion.
 * Warm turns inside that lease add no I/O or database calls. The long grace also
 * protects the short interval between preparation and durable run pinning. */
export async function withRuntimeAssetUse<T>(
  digest: string, consume: (locked: boolean) => Promise<T>, mode: "read" | "repair" | "exclusive" = "read",
): Promise<T> {
  const target = runtimeAssetPaths(digest);
  if (mode === "exclusive") return useLocked(target, consume, leaseFresh(target.manifest));
  if (mode === "read" && leaseFresh(target.manifest)) return consume(false);

  // A missing installation needs the same single publisher as a cold lease.
  // Waiters recheck their own required files, even when the first caller fails.
  const inflight = refreshing.get(target.manifest);
  if (inflight) {
    await inflight.catch(() => undefined);
    return withRuntimeAssetUse(digest, consume);
  }
  const refresh = useLocked(target, consume, false);
  refreshing.set(target.manifest, refresh);
  try { return await refresh; } finally { refreshing.delete(target.manifest); }
}

function leaseFresh(manifest: string) {
  const last = touched.get(manifest);
  return last !== undefined && Date.now() - last < TOUCH_MS;
}

async function useLocked<T>(target: ReturnType<typeof runtimeAssetPaths>, consume: (locked: boolean) => Promise<T>, fresh: boolean): Promise<T> {
  await ensureSkillCacheDirectory(path.dirname(target.bundle), true);
  return withDirectoryPublicationLock(target.bundle, async () => {
    const result = await consume(true);
    const manifest = !fresh ? await fs.lstat(target.manifest).catch(() => null) : null;
    if (manifest?.isFile()) {
      // A freshly published manifest already has a full lease.
      const now = Date.now();
      const recent = manifest.mtimeMs <= now && now - manifest.mtimeMs < TOUCH_MS;
      if (!recent) await fs.utimes(target.manifest, new Date(now), new Date(now));
      if (touched.size >= 4096) touched.delete(touched.keys().next().value!);
      touched.set(target.manifest, recent ? manifest.mtimeMs : now);
      for (const wake of observers) wake();
    }
    return result;
  });
}

async function protectedAssets(db: Db): Promise<Set<string> | null> {
  const rows = await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    mode: heartbeatRuns.runtimeMode, directoryPins: sql<unknown>`${heartbeatRuns.contextSnapshot}->'skillAssetDigests'`,
    input: sql<unknown>`${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'` }).from(heartbeatRuns)
    .where(and(or(eq(heartbeatRuns.runtimeMode, "native"),
      sql`${heartbeatRuns.contextSnapshot} ? 'skillAssetDigests'`), skillRunNeedsFilesSql())).limit(1001);
  if (rows.length > 1000) return null;
  const pins = new Set<string>();
  for (const row of rows) {
    if (row.directoryPins != null) {
      if (!Array.isArray(row.directoryPins)) return null;
      for (const digest of row.directoryPins) {
        if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return null;
        pins.add(digest);
      }
    }
    if (row.mode !== "native") continue;
    try {
      const input = parseNativeExecutionInput(row.input);
      if (input.binding.runId !== row.id || input.binding.companyId !== row.companyId || input.binding.agentId !== row.agentId) return null;
      if (!("runtimeContext" in input)) return null;
      for (const asset of [input.runtimeContext.instructions.bundle, ...input.runtimeContext.skills.map(skill => skill.bundle)]) pins.add(asset.digest);
    } catch { return null; } // An unfinished/legacy input cannot prove absence.
  }
  return pins;
}
export async function removeRuntimeAssetTree(directory: string) {
  const stat = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe runtime asset directory");
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await removeRuntimeAssetTree(path.join(directory, entry.name));
    else if (!entry.isFile()) throw new Error("Unsafe runtime asset entry");
  }
  await fs.rm(directory, { recursive: true });
}

export function runtimeAssetRetention(db: Db) {
  let next: number | null = null;
  // After an inconclusive pin read, hold the read for one access-lease
  // interval so every asset use does not repeat the capped query while the
  // pinning runs stay above it. The hold only delays deletion; a wake inside
  // it still scans the filesystem, and the first use after it reconsiders.
  let pinReadHeldUntil = 0;
  async function tick(signal: AbortSignal) {
    next = null;
    const directory = path.join(root(), "manifests");
    try { await ensureSkillCacheDirectory(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const candidates: Array<{ digest: string; at: number }> = [];
    const seen = new Set<string>();
    const manifests = await fs.readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return []; throw error;
    });
    for (const entry of manifests) {
      signal.throwIfAborted();
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      const stat = await fs.lstat(path.join(directory, entry.name)).catch(() => null);
      if (!stat?.isFile()) continue;
      seen.add(entry.name.slice(0, -5));
      const at = stat.mtimeMs + RUNTIME_ASSET_RETENTION_MS;
      if (at <= Date.now()) candidates.push({ digest: entry.name.slice(0, -5), at });
      else next = Math.min(next ?? Infinity, at);
    }
    // A crash between bundle rename and manifest publication can leave an
    // unreferenced bundle. The same age, lock and run-pin checks apply.
    for (const name of ["bundles", ".staging"]) {
      const parent = path.join(root(), name);
      try {
        await ensureSkillCacheDirectory(parent);
        for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
          signal.throwIfAborted();
          if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
          if (name === "bundles" && seen.has(entry.name)) continue;
          const target = runtimeAssetPaths(entry.name);
          const stat = await fs.lstat(path.join(parent, entry.name)).catch(() => null);
          if (!stat?.isDirectory()) continue;
          const at = stat.mtimeMs + (name === ".staging" ? TOUCH_MS : RUNTIME_ASSET_RETENTION_MS);
          if (at > Date.now()) next = Math.min(next ?? Infinity, at);
          else if (name === "bundles") candidates.push({ digest: entry.name, at });
          else {
            // Staging is never a run target. A live installer holds this
            // digest lock until its publication or rollback has finished.
            await ensureSkillCacheDirectory(path.dirname(target.bundle), true);
            await withDirectoryPublicationLock(target.bundle, async () => {
              const current = await fs.lstat(target.staging).catch(() => null);
              if (current?.isDirectory() && current.mtimeMs === stat.mtimeMs) await removeRuntimeAssetTree(target.staging);
            });
          }
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    if (!candidates.length) return; // No SQL merely to discover idle history.
    if (pinReadHeldUntil > Date.now()) return;
    const pins = await protectedAssets(db);
    if (!pins) { pinReadHeldUntil = Date.now() + TOUCH_MS; return; } // Reconsider on the first asset use after the hold, without polling.
    pinReadHeldUntil = 0;
    const eligible = candidates.filter(entry => !pins.has(entry.digest));
    for (const { digest } of eligible.slice(0, 32)) {
      signal.throwIfAborted();
      const target = runtimeAssetPaths(digest);
      await ensureSkillCacheDirectory(path.dirname(target.bundle), true);
      await withDirectoryPublicationLock(target.bundle, async () => {
        const stat = await fs.lstat(target.manifest).catch(() => null) ?? await fs.lstat(target.bundle).catch(() => null);
        if (!stat || (!stat.isFile() && !stat.isDirectory()) || stat.isSymbolicLink()) return;
        const at = stat.mtimeMs + RUNTIME_ASSET_RETENTION_MS;
        if (at > Date.now()) { next = Math.min(next ?? Infinity, at); return; }
        await removeRuntimeAssetTree(target.bundle);
        await fs.rm(target.manifest, { force: true });
        touched.delete(target.manifest);
      });
    }
    if (eligible.length > 32) next = Math.min(next ?? Infinity, Date.now() + 1_000);
  }
  function start(coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">) {
    let requested = 0, completed = -1;
    const worker = coordinator.register(DELIVERY_QUEUES.runtimeAssetRetention, {
      retryMs: 5_000, pausePassiveMaintenance: true,
      async run(signal) { const generation = requested; await tick(signal); completed = generation; },
      hasPending: async () => false,
      nextRunAt: () => requested !== completed ? Date.now() + 5_000 : next,
    });
    const wake = () => { requested++; worker.wake(); };
    observers.add(wake);
    return { ...worker, async stop() { observers.delete(wake); await worker.stop(); } };
  }
  return { tick, start, nextRunAt: () => next };
}

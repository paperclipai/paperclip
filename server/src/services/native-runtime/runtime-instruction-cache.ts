import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { activityLog, agentFileRoots, agentInstructionHeads, agentInstructionRevisions, agents, fileStorageDb, type Db } from "@paperclipai/db";
import type { NativeRuntimeAssetReference } from "../../vendor/paperclip-runner/index.js";
import { onManagedAgentInstructionsChanged } from "../agent-file-durability.js";
import { MAX_INSTRUCTION_BYTES } from "../agent-instruction-files.js";
import { resolveManagedInstructionsRoot } from "../agent-instructions.js";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "../cache-invalidation-bus.js";
import { dirStatSignature, fileStatSignature } from "./skill-asset-cache.js";

export type InstructionAssetFile = { path: string; content: Buffer; mode: number };

const IGNORED_IMPLICIT_INSTRUCTION_FILE_NAMES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "Desktop.ini",
]);
const IGNORED_IMPLICIT_INSTRUCTION_DIRECTORY_NAMES = new Set([
  ".git",
  ".nox",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  ".venv",
  "__pycache__",
  "node_modules",
  "venv",
]);
const MAX_IMPLICIT_SNAPSHOT_TOTAL_READ_BYTES = 8 * 1024 * 1024;
const MAX_IMPLICIT_SNAPSHOT_ENTRIES = 512;

export async function readImplicitManagedRootSnapshotKey(agent: {
  id: string;
  companyId: string;
  name: string;
  adapterConfig: unknown;
}): Promise<string> {
  const managedRoot = resolveManagedInstructionsRoot(agent);
  try {
    const stat = await fs.lstat(managedRoot, { bigint: true });
    if (!stat.isDirectory()) return `non_dir:${fileStatSignature(stat)}`;
    const hash = createHash("sha256");
    hash.update(`root:${dirStatSignature(stat)}\n`);
    let totalBytesRead = 0;
    let totalEntriesSeen = 0;
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (IGNORED_IMPLICIT_INSTRUCTION_DIRECTORY_NAMES.has(entry.name)) continue;
        } else if (IGNORED_IMPLICIT_INSTRUCTION_FILE_NAMES.has(entry.name)) {
          continue;
        }
        totalEntriesSeen += 1;
        if (totalEntriesSeen > MAX_IMPLICIT_SNAPSHOT_ENTRIES) {
          throw Object.assign(new Error("implicit_snapshot_entry_limit"), {
            code: "SNAPSHOT_BOUND_EXCEEDED",
          });
        }
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        const entryStat = await fs.lstat(full, { bigint: true });
        if (entryStat.isDirectory()) {
          if (IGNORED_IMPLICIT_INSTRUCTION_DIRECTORY_NAMES.has(entry.name)) continue;
          hash.update(`dir:${rel}:${dirStatSignature(entryStat)}\n`);
          await walk(full, rel);
        } else if (entryStat.isFile()) {
          const byteSize = Number(entryStat.size);
          if (
            !Number.isFinite(byteSize) ||
            byteSize > MAX_INSTRUCTION_BYTES ||
            totalBytesRead + byteSize > MAX_IMPLICIT_SNAPSHOT_TOTAL_READ_BYTES
          ) {
            hash.update(`oversize:${rel}:${fileStatSignature(entryStat)}\n`);
            continue;
          }
          const handle = await fs.open(full, "r");
          let content: Buffer;
          try {
            const buf = Buffer.allocUnsafe(byteSize);
            const { bytesRead } = await handle.read(buf, 0, byteSize, 0);
            content = bytesRead === byteSize ? buf : buf.subarray(0, bytesRead);
          } finally {
            await handle.close();
          }
          totalBytesRead += content.byteLength;
          const contentDigest = createHash("sha256").update(content).digest("hex");
          hash.update(`file:${rel}:${content.byteLength}:${contentDigest}\n`);
        } else {
          hash.update(`other:${rel}:${fileStatSignature(entryStat)}\n`);
        }
      }
    };
    await walk(managedRoot, "");
    return `dir:${hash.digest("hex")}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "absent";
    if ((error as NodeJS.ErrnoException)?.code === "SNAPSHOT_BOUND_EXCEEDED") {
      return `unbounded:${Date.now()}:${Math.random()}`;
    }
    return "unreadable";
  }
}

export type CachedManagedInstructionBundleEntry = {
  configKey: string;
  entryPath: string;
  bundle: NativeRuntimeAssetReference;
  files: InstructionAssetFile[];
};

const MAX_CACHED_INSTRUCTION_BUNDLES = 256;
const cachedInstructionBundles = new Map<
  string,
  {
    contentKey: string;
    entryPath: string;
    bundle: NativeRuntimeAssetReference;
  }
>();

const cachedManagedAgentInstructionBundlesByDb = new WeakMap<
  object,
  Map<string, CachedManagedInstructionBundleEntry>
>();
const allManagedAgentInstructionBundleCaches = new Set<
  Map<string, CachedManagedInstructionBundleEntry>
>();
const managedInstructionHookedDbs = new WeakSet<object>();
let managedAgentInstructionCacheGeneration = 0;
const MANAGED_INSTRUCTION_WATCHED_TABLES: ReadonlySet<unknown> = new Set([
  agentFileRoots,
  agentInstructionHeads,
  agentInstructionRevisions,
  agents,
  activityLog,
]);

function evictManagedAgentInstructionBundles(companyId?: string, agentId?: string) {
  managedAgentInstructionCacheGeneration += 1;
  for (const map of allManagedAgentInstructionBundleCaches) {
    if (!companyId && !agentId) {
      map.clear();
      continue;
    }
    for (const key of map.keys()) {
      if ((!companyId || key.includes(`:${companyId}:`)) && (!agentId || key.includes(`:${agentId}:`))) {
        map.delete(key);
      }
    }
  }
}

cacheInvalidationBus.subscribe("agent_instructions", (event) => {
  evictManagedAgentInstructionBundles(event.companyId, event.agentId);
});

onManagedAgentInstructionsChanged((companyId, agentId) => {
  evictManagedAgentInstructionBundles(companyId, agentId);
  publishCacheInvalidation(
    {
      scope: "agent_instructions",
      ...(companyId ? { companyId } : {}),
      ...(agentId ? { agentId } : {}),
      reason: "managed_agent_instructions_changed",
    },
    { skipLocalSubscribers: true },
  );
});

export function isRealInstructionCacheDbHandle(db: Db): boolean {
  return Boolean(
    db &&
      typeof db === "object" &&
      typeof (db as { select?: unknown }).select === "function" &&
      typeof (db as { transaction?: unknown }).transaction === "function",
  );
}

export function managedAgentInstructionBundleMap(db: Db) {
  let map = cachedManagedAgentInstructionBundlesByDb.get(db);
  if (!map) {
    map = new Map();
    cachedManagedAgentInstructionBundlesByDb.set(db, map);
    allManagedAgentInstructionBundleCaches.add(map);
    const hookOptions: Parameters<typeof installDrizzleTableSettlementHooks>[1] = {
      hookedDbs: managedInstructionHookedDbs,
      watchedTables: MANAGED_INSTRUCTION_WATCHED_TABLES,
      shouldIgnoreMutation: ({ method, table, payload }) => {
        if (table === agents && method === "update" && payload && typeof payload === "object") {
          return !("adapterConfig" in (payload as Record<string, unknown>));
        }
        if (table === activityLog && method === "insert" && payload && typeof payload === "object" && !Array.isArray(payload)) {
          const action = (payload as Record<string, unknown>).action;
          return (
            typeof action === "string" &&
            !action.startsWith("agent.instructions") &&
            !action.startsWith("agent.files")
          );
        }
        return false;
      },
      onSettled: ({ companyId, reason }) => {
        evictManagedAgentInstructionBundles(companyId);
        publishCacheInvalidation(
          {
            scope: "agent_instructions",
            ...(companyId ? { companyId } : {}),
            ...(reason ? { reason } : {}),
          },
          { skipLocalSubscribers: true },
        );
      },
    };
    installDrizzleTableSettlementHooks(db, hookOptions);
    if (typeof (db as { $client?: unknown }).$client === "function") {
      try {
        const writerDb = fileStorageDb(db);
        if (writerDb && writerDb !== db) {
          installDrizzleTableSettlementHooks(writerDb, hookOptions);
        }
      } catch {
        // Non-pool test fixtures do not expose a separate fileStorageDb pool.
      }
    }
  }
  return map;
}

export function readManagedAgentInstructionCacheGeneration(db: Db): number {
  managedAgentInstructionBundleMap(db);
  return managedAgentInstructionCacheGeneration;
}

export function rememberManagedAgentInstructionBundle(
  db: Db,
  key: string,
  entry: CachedManagedInstructionBundleEntry,
  expectedGeneration: number,
) {
  const map = managedAgentInstructionBundleMap(db);
  if (expectedGeneration !== managedAgentInstructionCacheGeneration) {
    return;
  }
  map.delete(key);
  while (map.size >= MAX_CACHED_INSTRUCTION_BUNDLES) {
    map.delete(map.keys().next().value!);
  }
  map.set(key, entry);
}

export function getCachedInstructionBundle(cacheKey: string) {
  return cachedInstructionBundles.get(cacheKey);
}

export function deleteCachedInstructionBundle(cacheKey: string) {
  cachedInstructionBundles.delete(cacheKey);
}

export function rememberInstructionBundle(
  cacheKey: string,
  entry: { contentKey: string; entryPath: string; bundle: NativeRuntimeAssetReference },
) {
  cachedInstructionBundles.delete(cacheKey);
  while (cachedInstructionBundles.size >= MAX_CACHED_INSTRUCTION_BUNDLES) {
    cachedInstructionBundles.delete(cachedInstructionBundles.keys().next().value!);
  }
  cachedInstructionBundles.set(cacheKey, entry);
}

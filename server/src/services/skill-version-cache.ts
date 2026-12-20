import { skillPackageStore, skillVersionMetadataColumns } from "./skill-package-store.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { companySkillVersions, heartbeatRuns, issueRecoveryActions, issues,
  nativeRunFinalizations, environmentLeases, withDedicatedDbConnection, type Db } from "@paperclipai/db";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { assertSkillSnapshotPath } from "./skill-snapshot.js";
import { repositorySkillFrontmatter } from "./skill-repository-package.js";
import type { CompanySkillVersionFileInventoryEntry } from "@paperclipai/shared";
import { noteSkillVersionCacheChange } from "./skill-version-retention-notifications.js";
import { parseNativeExecutionInput } from "../vendor/paperclip-runner/index.js";
import { beginRunPhase } from "./execution-preparation-timing.js";
import { noRetainedExecutionPredicate } from "./pre-dispatch-execution-evidence.js";
import { withWorkspaceLockKeepalive } from "./native-runtime/native-workspace-lock-keepalive.js";

export const SKILL_VERSION_CACHE_IDLE_MS = 60 * 60 * 1000;
export type SkillVersionCacheLockMode = "exclusive" | "shared";
type LockFrame = { db: Db; companyId: string; mode: SkillVersionCacheLockMode; deferred: Array<() => Promise<void>> };
const locks = new AsyncLocalStorage<LockFrame[]>();
export function hasSkillVersionCacheLock(db: Db, companyId: string): boolean {
  return (locks.getStore() ?? []).some(lock => lock.db === db && lock.companyId === companyId);
}
/** Schedule work to run right after the outermost lock for (db, companyId) releases. */
export function deferAfterSkillVersionCacheLock(db: Db, companyId: string, task: () => Promise<void>): boolean {
  const frame = (locks.getStore() ?? []).find(lock => lock.db === db && lock.companyId === companyId);
  if (!frame) return false;
  frame.deferred.push(task);
  return true;
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export class SkillCacheBusy extends Error {}
/** Hold through publication AND durable run pinning, not just file creation.
 * Read/materialize/pin callers use "shared" so concurrent turns never convoy-stall;
 * eviction/GC/delete callers keep "exclusive". */
export async function withSkillVersionCacheLock<T>(
  db: Db,
  companyId: string,
  action: () => Promise<T>,
  tryOnly = false,
  mode: SkillVersionCacheLockMode = "exclusive",
): Promise<T> {
  const held = locks.getStore() ?? [];
  const existing = held.find(lock => lock.db === db && lock.companyId === companyId);
  if (existing) {
    if (existing.mode === "exclusive" || mode === "shared") return action();
    if (tryOnly) throw new SkillCacheBusy();
    throw new Error("Cannot upgrade shared skill version cache lock to exclusive");
  }
  // Preparation uses the ordinary pool for version/pin writes. Borrowing a pool
  // connection for this lock would deadlock installations with a one-slot pool.
  const acquired = beginRunPhase("skills.cache.acquire");
  const frame: LockFrame = { db, companyId, mode, deferred: [] };
  const result = await withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
    const key = `skill_version_cache:${companyId}`;
    if (mode === "shared") {
      if (tryOnly) {
        const rows = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) as acquired`);
        if (!rows[0]?.acquired) throw new SkillCacheBusy();
      } else await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`);
    } else if (tryOnly) {
      const rows = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`);
      if (!rows[0]?.acquired) throw new SkillCacheBusy();
    } else await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    acquired();
    // Preparation can outlast idle_in_transaction_session_timeout while this
    // lock-only transaction waits; losing the session would release the lock.
    const settings = await tx.execute<{ idle_timeout_ms: string }>(
      sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`,
    );
    return withWorkspaceLockKeepalive(tx, Number(settings[0]?.idle_timeout_ms),
      () => locks.run([...held, frame], action));
  })).catch(error => {
    acquired(true);
    throw error;
  });
  // Run deferred post-lock maintenance (e.g. best-effort package cache trimming)
  // only after the outermost lock transaction has released its advisory lock.
  for (const task of frame.deferred) {
    await task().catch(() => undefined);
  }
  return result;
}

/** Atomically publish an immutable staged directory under shared locks without
 * unlinking a valid peer directory out from under concurrent readers.
 * Corrupt-directory repair is serialized across processes via a per-directory
 * advisory lock and re-verifies before swapping. */
export async function publishSkillDirectoryAtomically(
  db: Db,
  staging: string,
  directory: string,
  verifyTarget: () => Promise<boolean>,
): Promise<boolean> {
  try {
    await fs.rename(staging, directory);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EACCES") throw error;
    if (await verifyTarget()) return false;
    return withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
      const repairKey = `skill_dir_repair:${path.resolve(directory)}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${repairKey}, 0))`);
      const settings = await tx.execute<{ idle_timeout_ms: string }>(
        sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`,
      );
      return withWorkspaceLockKeepalive(tx, Number(settings[0]?.idle_timeout_ms), async () => {
        // Recheck under the cross-process repair lock so a delayed publisher
        // never moves a peer's freshly repaired valid directory to stale.
        if (await verifyTarget()) return false;
        const stale = `${directory}.${randomUUID()}.stale`;
        let moved = false;
        try {
          await fs.rename(directory, stale);
          moved = true;
        } catch (renameErr) {
          if ((renameErr as NodeJS.ErrnoException).code !== "ENOENT") {
            if (await verifyTarget()) return false;
            throw renameErr;
          }
        }
        try {
          await fs.rename(staging, directory);
          return true;
        } catch (publishErr) {
          const pubCode = (publishErr as NodeJS.ErrnoException).code;
          if ((pubCode === "EEXIST" || pubCode === "ENOTEMPTY" || pubCode === "EACCES") && await verifyTarget()) {
            return false;
          }
          if (moved) await fs.rename(stale, directory).catch(() => undefined);
          throw publishErr;
        } finally {
          if (moved) await fs.rm(stale, { recursive: true, force: true }).catch(() => undefined);
        }
      });
    }));
  }
}

export function skillVersionCachePaths(companyId: string, skillId: string, versionId: string) {
  if (![companyId, skillId, versionId].every(value => uuid.test(value))) throw new Error("Invalid skill cache identity");
  const root = path.join(resolvePaperclipInstanceRoot(), "skills", companyId);
  return {
    root,
    directory: path.join(root, "__versions__", skillId, versionId),
    access: path.join(root, "__version_access__", skillId, `${versionId}.json`),
  };
}

/** Never traverse a symlink below the configured instance root. */
export async function ensureSkillCacheDirectory(directory: string, create = false) {
  const root = path.resolve(resolvePaperclipInstanceRoot());
  const relative = path.relative(root, directory);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Skill cache escaped instance root");
  if (create) await fs.mkdir(root, { recursive: true });
  let cursor = root;
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part);
    if (create) await fs.mkdir(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await fs.lstat(cursor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe skill cache directory");
  }
}

export async function touchSkillVersionCache(companyId: string, skillId: string, versionId: string, now = Date.now()) {
  const { access, directory } = skillVersionCachePaths(companyId, skillId, versionId);
  await ensureSkillCacheDirectory(path.dirname(access), true);
  const temporary = `${access}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ version: 1, lastUsedAt: now }), { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, access);
    noteSkillVersionCacheChange(directory, { source: "access", occurredAt: now });
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function lastUsedAt(filename: string): Promise<number | null> {
  try {
    await ensureSkillCacheDirectory(path.dirname(filename));
    const file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 256) return null;
      const value = JSON.parse(await file.readFile("utf8"));
      return value.version === 1 && Number.isSafeInteger(value.lastUsedAt) && value.lastUsedAt > 0 ? value.lastUsedAt : null;
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

export function skillRunNeedsFilesSql(options: { releaseBlockedFailures?: boolean } = {}) {
  const unstartedAdmission = and(
    inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]), noRetainedExecutionPredicate(),
    isNull(heartbeatRuns.finishedAt), isNull(heartbeatRuns.runnerInstanceId),
    isNull(heartbeatRuns.nativePhase), isNull(heartbeatRuns.nativePhaseUpdatedAt),
    sql`not (coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) ?| array['skillVersions', 'skillSelectionSnapshot'])`,
  );
  // For version pins, a blocked terminal failure is a recorded dead end: Retry
  // and fresh continuation start new runs that select skills again. Only a
  // same-run resume, a scheduled attempt, or a lease holder reads its pins again.
  // A stopped run is the same dead end: Stop leaves its finalization in
  // terminal_failure with no recovery state, and it never becomes committed.
  // So is a terminal failure whose task is done or cancelled. Only a
  // retryable_failure is claimed again when a task is reopened.
  // Runtime asset preservation keeps its broader retention.
  const blockedFailureSettled = options.releaseBlockedFailures ? sql`and not (f.phase = 'terminal_failure'
          and f.lease_owner is null and f.next_attempt_at is null
          and (f.recovery_state is not distinct from 'blocked' or (f.recovery_state is null
            and (${heartbeatRuns.status} = 'cancelled' or exists (select 1 from ${issues} i
              where i.company_id = f.company_id and i.id = f.issue_id and i.status in ('done', 'cancelled')))))
          and not exists (select 1 from ${issueRecoveryActions} a
            where a.company_id = f.company_id and a.source_issue_id = f.issue_id and a.status in ('active', 'escalated')
            and a.wake_policy->>'kind' = 'resume_native_run' and a.wake_policy->>'runId' = f.run_id::text))` : sql``;
  return sql`not (${unstartedAdmission}) and (
      ${heartbeatRuns.status} not in ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
      or ${heartbeatRuns.finishedAt} is null
      or ${heartbeatRuns.controllerLeaseExpiresAt} > now()
      or exists (select 1 from ${nativeRunFinalizations} f
        where f.company_id = ${heartbeatRuns.companyId} and f.run_id = ${heartbeatRuns.id}
        and (f.phase <> 'committed' or f.lease_owner is not null or f.recovery_state is not null)
        ${blockedFailureSettled})
      or exists (select 1 from ${environmentLeases} l
        where l.company_id = ${heartbeatRuns.companyId} and l.heartbeat_run_id = ${heartbeatRuns.id}
        and (l.status = 'pending_cleanup' or l.cleanup_status = 'failed'
          or l.metadata ? 'nativeWorkspaceExportResume'
          or (l.released_at is null and not coalesce(l.status = 'retained'
            and l.lease_policy = 'reuse_by_environment' and l.cleanup_status = 'success', false))))
    )`;
}

// A terminal run can still own provider execution or recovery. Only fully settled
// runs release their pins; resume preparation reacquires the same cache lock.
export async function protectedVersions(db: Db, companyId: string, targetSkill?: { createdAt: Date }): Promise<{ versions: Set<string> | null; leaseDeadlines: Map<string, number> }> {
  const rows = await db.select({
    id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, nativeIssueId: heartbeatRuns.nativeIssueId,
    status: heartbeatRuns.status, finishedAt: heartbeatRuns.finishedAt,
    leaseDeadline: sql<number | null>`case when ${heartbeatRuns.status} in ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
      and ${heartbeatRuns.finishedAt} is not null and ${heartbeatRuns.controllerLeaseExpiresAt} > now()
      then extract(epoch from ${heartbeatRuns.controllerLeaseExpiresAt}) * 1000 end`,
    pins: sql<unknown>`${heartbeatRuns.contextSnapshot}->'skillVersions'`,
    // Avoid loading large execution inputs for runs with the modern pin map.
    legacyInput: sql<unknown>`case when ${heartbeatRuns.runtimeMode} = 'native'
      and not coalesce(${heartbeatRuns.contextSnapshot} ? 'skillVersions', false)
      then ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput' end`,
  })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), skillRunNeedsFilesSql({ releaseBlockedFailures: true })));
  const versions = new Set<string>();
  const leaseDeadlines = new Map<string, number>();
  const unknown = () => ({ versions: null, leaseDeadlines });
  for (const { pins, legacyInput, id, agentId, nativeIssueId, leaseDeadline, status, finishedAt } of rows) {
    const add = (version: string) => {
      versions.add(version);
      if (leaseDeadline !== null) leaseDeadlines.set(version, Math.min(leaseDeadlines.get(version) ?? Infinity, Number(leaseDeadline)));
    };
    if (legacyInput != null) {
      // Older native runs captured the complete selection in their immutable
      // execution input before contextSnapshot.skillVersions was introduced.
      // Use the recovery parser (including digest validation) and the exact run
      // binding. Never repair a malformed modern pin map with a different source.
      try {
        const input = parseNativeExecutionInput(legacyInput);
        if (!("runtimeContext" in input) || input.binding.companyId !== companyId
          || input.binding.runId !== id || input.binding.agentId !== agentId
          || input.binding.issueId !== nativeIssueId) return unknown();
        for (const skill of input.runtimeContext.skills) {
          if (skill.versionId === null) {
            if (targetSkill && finishedAt && targetSkill.createdAt > finishedAt
              && ["succeeded", "failed", "timed_out", "cancelled", "interrupted"].includes(status)) continue;
            return unknown();
          }
          if (!uuid.test(skill.versionId)) return unknown();
          add(skill.versionId);
        }
        continue;
      } catch { return unknown(); }
    }
    // Legacy/incomplete preparation is not proof that no skill is in use.
    if (!pins || typeof pins !== "object" || Array.isArray(pins)) return unknown();
    for (const version of Object.values(pins)) {
      if (typeof version !== "string" || !uuid.test(version)) return unknown();
      add(version);
    }
  }
  return { versions, leaseDeadlines };
}

function validateInventory(inventory: CompanySkillVersionFileInventoryEntry[]) {
  const seen = new Set<string>();
  for (const file of inventory) {
    assertSkillSnapshotPath(file.path);
    if (seen.has(file.path) || typeof file.content !== "string") return false;
    seen.add(file.path);
  }
  return true;
}

export async function hasRestorableSnapshot(db: Db, companyId: string, versionId: string) {
  const [version] = await db.select(skillVersionMetadataColumns).from(companySkillVersions).where(and(
    eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.id, versionId)));
  if (!version) return false;
  const packageId = version.repositorySnapshotId ?? version.packageSnapshotId;
  const store = skillPackageStore(db);
  if (packageId) {
    if (version.repositorySnapshotId && !version.repositorySkillPath) return false;
    const manifest = await store.manifest(companyId, packageId);
    const entrypoint = version.repositorySkillPath ?? version.packageFileMap?.find(file => file.path === "SKILL.md")?.sourcePath ?? "SKILL.md";
    const entry = manifest.files.find(file => file.path === entrypoint);
    if (!entry) return false;
    // Git packages intentionally permit byte eviction. Their immutable recipe,
    // not a network probe during cleanup, is the restoration contract.
    if ((await store.descriptor(companyId, packageId)).restorable) return true;
    if (version.repositorySnapshotId && entry.encoding === "base64") return false;
    // Validate original frontmatter inside the same isolated storage verification,
    // outside the preparation lock and without rebuilding the shared cache.
    return store.verifyDurable(companyId, packageId, undefined, version.repositorySnapshotId
      ? async root => Boolean(repositorySkillFrontmatter(await fs.readFile(path.join(root, entrypoint), "utf8"))) : undefined);
  }
  const files = await store.versionFiles(version);
  return validateInventory(files) && files.some(file => file.path === "SKILL.md");
}

// Counts allocated bytes without following links, matching what df can reclaim.
export async function allocatedBytes(directory: string, shouldContinue: () => boolean = () => true): Promise<number> {
  if (!shouldContinue()) throw new Error("Skill cache scan stopped");
  const stat = await fs.lstat(directory);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error("Unsafe skill cache entry");
  let bytes = stat.blocks * 512;
  if (stat.isDirectory()) {
    for (const entry of await fs.readdir(directory)) bytes += await allocatedBytes(path.join(directory, entry), shouldContinue);
  }
  return bytes;
}

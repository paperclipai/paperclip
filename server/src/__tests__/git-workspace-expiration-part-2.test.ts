import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { companies, projects, projectWorkspaces, issues, executionWorkspaces, agents, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations, workspaceRuntimeServices, executionWorkspaceRestorePoints, createDb, applyPendingMigrations, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { markGitRestorePointExpired } from "../services/git-restore-point-storage.js";
import { GIT_RESTORE_POINT_EXPIRED_WARNING } from "../services/execution-workspaces.js";
import { getStorageService } from "../storage/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { resolveManagedProjectWorkspaceDir } from "../home-paths.js";
import { materializeManagedProjectWorkspace } from "../services/managed-repository-checkout.js";
import { materializeIsolatedRemoteWorkspaceSource } from "../services/isolated-remote-workspace-source.js";
import { realizeExecutionWorkspace, ensurePersistedExecutionWorkspaceAvailable } from "../services/workspace-runtime.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { withExecutionWorkspaceLifecycleLock } from "../services/execution-workspace-lifecycle-lock.js";
import { IsolatedRepositorySourceBusy, withWorkspaceSourceLocks } from "../services/workspace-source-lock.js";
import { prepareProjectRepositoryWorkspaces, mergeExecutionWorkspaceMetadataForPersistence } from "../services/heartbeat/workspaces.js";
import { describeGitExpirationFailure, expireReconstructableGitWorkspace } from "../services/git-workspace-expiration.js";
import { nestedWorktreeBranchPrefix, restoreNestedRepositoryWorktree, withNestedRepositoryBaseLock } from "../services/nested-repository-worktrees.js";
import * as activityLog from "../services/activity-log.js";
import { readGitCacheRestoration } from "../services/git-workspace-restoration.js";
import { assertReproducibleManagedCheckout, gitCacheExpirationLockLocations, readGitCacheExpiration } from "../services/git-workspace-restoration.js";

import {
  crashWithExpirationLocks,
  db,
  describeEmbeddedPostgres,
  exists,
  fixture,
  git,
  gitEnv,
  nestedFixture,
  root,
  useGitWorkspaceExpirationHarness,
} from "./helpers/git-workspace-expiration-harness.js";

const cloneFailure = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execute = promisify(actual.execFile);
  const execFile = (...args: unknown[]) => Reflect.apply(actual.execFile, undefined, args);
  Object.defineProperty(execFile, promisify.custom, { value: (...args: unknown[]) => {
    if (cloneFailure.error && args[0] === "git" && Array.isArray(args[1]) && args[1].includes("clone")) {
      return Promise.reject(cloneFailure.error);
    }
    return Reflect.apply(execute, undefined, args);
  } });
  return { ...actual, execFile };
});


describeEmbeddedPostgres("reconstructable Git expiration (part 2)", () => {
  useGitWorkspaceExpirationHarness();

  it("does not replace a missing restored checkout or admit a changed repository", async () => {
    const f = await nestedFixture();
    expect((await f.expire()).expired).toBe(true);
    expect(await f.reopen()).toMatchObject({ ok: true });
    const restoredContents = readGitCacheRestoration(await f.row())?.contents;
    await expect(prepareProjectRepositoryWorkspaces({ ...f.preparation, restoredContents,
      workspaces: [{ ...f.preparation.workspaces[0]!, repoUrl: pathToFileURL(f.source).href }] })).rejects.toThrow("could not be restored");
    await fs.rename(f.nested.cwd, `${f.nested.cwd}.retained`);
    await expect(prepareProjectRepositoryWorkspaces({ ...f.preparation, restoredContents })).rejects.toThrow("could not be restored");
    expect(await exists(f.nested.cwd)).toBe(false);
    expect(git(`${f.nested.cwd}.retained`, "rev-parse", "HEAD")).toBe(f.nestedA);
  });

  it("retries a partial nested restoration when upstream returns", async () => {
    const f = await nestedFixture();
    expect((await f.expire()).expired).toBe(true);
    await fs.rename(f.nestedRemote, `${f.nestedRemote}.offline`);
    expect(await f.reopen()).toMatchObject({ ok: false, code: "rebuild_failed" });
    expect(await exists(f.cwd)).toBe(true);
    expect((await f.row()).metadata?.gitCacheRestoration).not.toHaveProperty("restoredAt");
    await fs.rename(`${f.nestedRemote}.offline`, f.nestedRemote);
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    expect(await fs.readFile(f.settingsPath)).toEqual(f.settings);
  });

  it.each(["settings", "checkout", "legacy_recipe"])("retains changed %s and permits ordinary reopening", async kind => {
    const f = await nestedFixture();
    if (kind === "legacy_recipe") {
      expect((await f.expire({ beforeDelete: async () => { throw new Error("stop_before_delete"); } })).expired).toBe(false);
      const row = await f.row();
      const recipe = { ...(row.metadata!.gitCacheRestoration as Record<string, unknown>) };
      delete recipe.contents;
      await db.update(executionWorkspaces).set({ metadata: { ...row.metadata, gitCacheRestoration: recipe } }).where(eq(executionWorkspaces.id, f.workspaceId));
    }
    const outcome = await f.expire({ beforeDelete: async () => {
      if (kind === "settings") await fs.writeFile(f.settingsPath, "new local settings\n");
      if (kind === "checkout") {
        await fs.writeFile(path.join(f.nested.cwd, "nested.txt"), "nested B\n");
        git(f.nested.cwd, "add", "."); git(f.nested.cwd, "commit", "-m", "Nested B");
        git(f.nested.cwd, "push", "origin", "main");
      }
    } });
    expect(outcome).toMatchObject({ expired: false, reclaimedBytes: 0 });
    expect(await exists(f.cwd)).toBe(true);
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect(await fs.readFile(f.settingsPath, "utf8")).toBe(kind === "settings" ? "new local settings\n" : f.settings.toString());
    expect(await fs.readFile(path.join(f.nested.cwd, "nested.txt"), "utf8")).toBe(kind === "checkout" ? "nested B\n" : "nested A\n");
  });

  it("expires again after a reopened task consumes its fence and finishes", async () => {
    const f = await fixture();
    expect((await f.expire()).expired).toBe(true);
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    await db.update(issues).set({ status: "in_progress", completedAt: null }).where(eq(issues.id, f.issueId));
    const worker = executionWorkspaceService(db, { gitCacheExpirationEnabled: true, gitBaseExpirationEnabled: true });
    await worker.sweepTerminalWorkspaces();
    expect((await f.row()).metadata?.reopenPendingConsumption).not.toBe(true);
    await fs.writeFile(path.join(f.cwd, "continued.txt"), "second task cycle\n");
    git(f.cwd, "add", "."); git(f.cwd, "commit", "-m", "Second task cycle");
    git(f.cwd, "push", "origin", "HEAD:refs/heads/continued");
    const continued = git(f.cwd, "rev-parse", "HEAD");
    await db.update(issues).set({ status: "done", completedAt: new Date(Date.now() - 48 * 3_600_000) }).where(eq(issues.id, f.issueId));
    expect((await worker.sweepTerminalWorkspaces()).archived).toBe(1);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ commit: continued });
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(continued);
  });

  it("prepares a restored workspace after adopting its renamed branch", async () => {
    const f = await fixture();
    await f.advance();
    expect((await f.expire()).expired).toBe(true);
    expect(await f.reopen()).toMatchObject({ ok: true });
    git(f.cwd, "branch", "-m", "renamed-task");
    await db.update(executionWorkspaces).set({ status: "idle" }).where(eq(executionWorkspaces.id, f.workspaceId));
    const svc = executionWorkspaceService(db);
    await svc.reconcileExecutionWorkspaceBranch(f.workspaceId, {
      mode: "forward", actor: { actorType: "user", actorId: "local-board", agentId: null, runId: null },
    });
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({
      branchName: "renamed-task", commit: f.commitA, restoredAt: expect.any(String),
    });
    await ensurePersistedExecutionWorkspaceAvailable({ db, base: f.base,
      workspace: (await svc.getStoredById(f.companyId, f.workspaceId))!,
      issue: { id: f.issueId, identifier: "GC-1", title: "Resumed task" },
      agent: { id: null, name: "Fixture", companyId: f.companyId }, skipHostProvision: true });
    expect(git(f.cwd, "branch", "--show-current")).toBe("renamed-task");
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });

  it("preserves worktrees whose Git administration parent is a symlink", async () => {
    const f = await fixture();
    const adminParent = path.join(f.baseCwd, ".git", "worktrees");
    const external = path.join(root, `external-admin-${randomUUID()}`);
    const admin = git(f.cwd, "rev-parse", "--absolute-git-dir");
    await fs.writeFile(path.join(admin, "commondir"), `${path.join(f.baseCwd, ".git")}\n`);
    await fs.rename(adminParent, external);
    await fs.symlink(external, adminParent);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
    expect(await f.expire()).toMatchObject({ expired: false, skipReason: "unproven_worktree_admin" });
    expect(await exists(f.cwd)).toBe(true);
    expect(await fs.readdir(external)).not.toEqual([]);
    expect((await f.row()).metadata?.gitCacheRestoration).toBeUndefined();
  });

  it.each(["dirty", "untracked", "ignored", "local_commit", "stash", "unknown_git_file"])("preserves %s unique state", async kind => {
    const f = await fixture();
    if (kind === "dirty") await fs.writeFile(path.join(f.cwd, "marker.txt"), "unique changes");
    if (kind === "untracked") await fs.writeFile(path.join(f.cwd, "notes.txt"), "unique notes");
    if (kind === "ignored") { await fs.mkdir(path.join(f.cwd, "private-notes")); await fs.writeFile(path.join(f.cwd, "private-notes", "note"), "unique ignored"); }
    if (kind === "local_commit") { await fs.writeFile(path.join(f.cwd, "new.txt"), "unique commit"); git(f.cwd, "add", "."); git(f.cwd, "commit", "-m", "Unpushed"); }
    if (kind === "stash") { await fs.writeFile(path.join(f.cwd, "marker.txt"), "stash"); git(f.cwd, "stash"); }
    if (kind === "unknown_git_file") await fs.writeFile(path.join(git(f.cwd, "rev-parse", "--absolute-git-dir"), "unique-note"), "unique Git data");
    expect((await f.expire()).expired).toBe(false);
    expect(await exists(f.cwd)).toBe(true); expect(await exists(f.baseCwd)).toBe(true);
  });

  it("preserves live descendants and pending reopening", async () => {
    const f = await fixture();
    await db.insert(issues).values({ companyId: f.companyId, title: "Active child", status: "in_progress", parentId: f.issueId,
      executionWorkspaceId: f.workspaceId, executionWorkspacePreference: "reuse_existing" });
    expect((await f.expire()).expired).toBe(false);
    await db.delete(issues).where(eq(issues.parentId, f.issueId));
    const row = await f.row();
    await db.update(executionWorkspaces).set({ metadata: { ...row.metadata, reopenPendingConsumption: true } }).where(eq(executionWorkspaces.id, f.workspaceId));
    expect((await f.expire()).expired).toBe(false);
    expect(await exists(f.cwd)).toBe(true);
  });

  it("describes an unexpected inspection failure without the command or credentials", async () => {
    const f = await fixture();
    const failure = Object.assign(new Error("inspection command token=sk-secret-fixture"), { code: "EACCES" });
    vi.spyOn(fs, "open").mockRejectedValueOnce(failure);
    const result = await f.expire();
    expect(result).toMatchObject({ expired: false, skipReason: "inspection_failed",
      failure: { name: "Error", code: "EACCES", at: expect.stringMatching(/^at /), stderr: null } });
    expect(JSON.stringify(result)).not.toContain("sk-secret-fixture");
    expect(JSON.stringify(result)).not.toContain("inspection command");
    expect(await exists(f.cwd)).toBe(true);
  });

  it("retains an invalid Git pointer rejected by source admission without exposing its command", async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.cwd, ".git"), `gitdir: ${path.join(f.cwd, "missing-admin")}\n`);
    const result = await f.expire();
    expect(result).toMatchObject({ expired: false, skipReason: "workspace_git_source_unproven" });
    expect(result.failure).toBeUndefined();
    expect(await exists(f.cwd)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("describes an unexpected failure while inspecting the base", async () => {
    const f = await fixture();
    const locked = path.join(f.baseCwd, "locked-dir");
    const result = await f.expire({ beforeDelete: async () => {
      await fs.mkdir(locked);
      await fs.writeFile(path.join(locked, "file"), "x");
      await fs.chmod(locked, 0o000);
    } });
    await fs.chmod(locked, 0o755);
    expect(result).toMatchObject({ expired: true, baseExpired: false, skipReason: "inspection_failed",
      failure: { code: "EACCES", at: expect.stringMatching(/^at /) } });
  });

  it("redacts credentials from a described git failure", async () => {
    const error = await promisify(execFile)("git", ["-c", "http.extraHeader=Authorization: Bearer sk-secret-header",
      "ls-remote", "https://user:sk-secret-pass@127.0.0.1:9/repo.git"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
      .then(() => { throw new Error("expected git to fail"); }, (error: Error) => error);
    const described = describeGitExpirationFailure(error);
    expect(JSON.stringify(described)).not.toContain("sk-secret");
    expect(JSON.stringify(described)).not.toContain("ls-remote");
    expect(described).toMatchObject({ name: "Error", code: expect.any(String), stderr: expect.any(String) });
  });

  it("redacts credentials that git echoes on stderr", () => {
    const error = Object.assign(new Error("Command failed: git fetch https://user:sk-secret-pass@example.test/repo.git"), {
      code: 128, stderr: "fatal: unable to access 'https://user:sk-secret-pass@example.test/repo.git/'\nheader Authorization: Bearer sk-secret-header\n" });
    const described = describeGitExpirationFailure(error);
    expect(JSON.stringify(described)).not.toContain("sk-secret");
    expect(described.stderr).toContain("https://<redacted>@example.test/repo.git");
    expect(described.code).toBe("128");
  });

  it("retries after interruption with the restoration recipe already committed", async () => {
    const f = await fixture();
    expect((await f.expire({ beforeDelete: async () => { throw new Error("interrupted_fixture"); } })).expired).toBe(false);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ commit: f.commitA });
    expect(await exists(f.cwd)).toBe(true);
    expect((await f.expire()).expired).toBe(true);
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });

  it("fails restoration explicitly on upstream failure and rejects a different company", async () => {
    const f = await fixture();
    expect((await f.expire()).baseExpired).toBe(true);
    await fs.rename(f.remote, `${f.remote}.offline`);
    const failed = await f.reopen();
    expect(failed).toMatchObject({ ok: false, code: "rebuild_failed", message: "The saved workspace commit could not be restored. Check repository access and retry.",
      diagnostic: { step: "source_materialize", kind: "remote_unavailable" } });
    expect(JSON.stringify(failed)).not.toContain(root);
    expect(await f.reopen(randomUUID())).toMatchObject({ ok: false, code: "not_reopenable" });
    expect(await exists(f.cwd)).toBe(false);
    await fs.rename(`${f.remote}.offline`, f.remote);
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });
  it("reports the failed step and kind when the saved commit is gone from upstream", async () => {
    const f = await fixture();
    expect((await f.expire()).baseExpired).toBe(true);
    git(f.source, "checkout", "--orphan", "rewritten");
    await fs.writeFile(path.join(f.source, "marker.txt"), "rewritten\n");
    git(f.source, "add", "."); git(f.source, "commit", "-m", "Rewritten");
    git(f.source, "push", "--force", "origin", "rewritten:main");
    git(f.remote, "reflog", "expire", "--expire=now", "--all"); git(f.remote, "gc", "--prune=now");
    const failed = await f.reopen();
    expect(failed).toMatchObject({ ok: false, code: "rebuild_failed", message: "The saved workspace commit could not be restored. Check repository access and retry.",
      diagnostic: { step: "saved_commit", kind: "commit_unavailable" } });
    expect(JSON.stringify(failed)).not.toContain(root);
    expect(JSON.stringify(failed)).not.toContain(f.commitA);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ commit: f.commitA });
  });

  it("retains the nested saved commit failure through checkout preparation and reopening", async () => {
    const f = await nestedFixture(true, false);
    expect((await f.expire({ expireBase: false })).expired).toBe(true);
    git(f.nestedSource, "checkout", "--orphan", "rewritten");
    await fs.writeFile(path.join(f.nestedSource, "nested.txt"), "rewritten\n");
    git(f.nestedSource, "add", "."); git(f.nestedSource, "commit", "-m", "Rewritten nested history");
    git(f.nestedSource, "push", "--force", f.nestedRemote, "rewritten:main");
    git(f.nestedRemote, "reflog", "expire", "--expire=now", "--all");
    git(f.nestedRemote, "gc", "--prune=now");
    const failed = await f.reopen();
    expect(failed).toMatchObject({ ok: false, code: "rebuild_failed",
      diagnostic: { step: "saved_commit", kind: "commit_unavailable" } });
    expect(JSON.stringify(failed)).not.toContain(root);
    expect(JSON.stringify(failed)).not.toContain(f.nestedA);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ contents: {
      checkouts: [expect.objectContaining({ commit: f.nestedA })],
    } });
  });

  it("retains a managed clone timeout through preparation and reopening", async () => {
    const f = await fixture(true, false);
    expect((await f.expire({ expireBase: false })).expired).toBe(true);
    await fs.rename(f.baseCwd, `${f.baseCwd}.offline`);
    cloneFailure.error = Object.assign(new Error("clone timed out; fixture credential must stay private"), {
      killed: true, signal: "SIGTERM", code: null,
    });
    let failed: Awaited<ReturnType<typeof f.reopen>>;
    try { failed = await f.reopen(); }
    finally { cloneFailure.error = null; }
    expect(failed).toMatchObject({ ok: false, code: "rebuild_failed",
      diagnostic: { step: "source_materialize", kind: "timeout" } });
    expect(JSON.stringify(failed)).not.toContain(root);
    expect(JSON.stringify(failed)).not.toContain("fixture credential");
    expect(await f.reopen()).toMatchObject({ ok: true });
  });

  it("serializes concurrent reopening after deletion and publishes one transition", async () => {
    const f = await fixture();
    let release!: () => void, entered!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const expiration = f.expire({ beforeDelete: async () => { entered(); await paused; } });
    await ready;
    const first = f.reopen(), second = f.reopen();
    release();
    expect((await expiration).expired).toBe(true);
    const results = await Promise.all([first, second]);
    expect(results, JSON.stringify(results)).toEqual(expect.arrayContaining([expect.objectContaining({ ok: true, reopened: true }), expect.objectContaining({ ok: true, reopened: false })]));
    expect(results.filter(result => result.ok && result.reopened)).toHaveLength(1);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });

  it("recovers interrupted trash removal before reopening", async () => {
    const f = await fixture();
    const originalRemove = fs.rm.bind(fs);
    const remove = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (String(target).includes(".expired-git-worktree-")) throw new Error("interrupted_trash_fixture");
      return originalRemove(target, options);
    });
    expect((await f.expire()).skipReason).toBe("interrupted_trash_fixture");
    expect(await exists(f.cwd)).toBe(false);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ commit: f.commitA });
    remove.mockRestore();
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });

  it("preserves scheduled runs, unresolved recovery, and live previews", async () => {
    const f = await fixture();
    const agentId = randomUUID(), runId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId: f.companyId, name: "Fixture", role: "engineer", adapterType: "process" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId, nativeIssueId: f.issueId, status: "scheduled_retry" });
    expect((await f.expire()).expired).toBe(false);
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    await db.insert(nativeRunFinalizations).values({ runId, companyId: f.companyId, issueId: f.issueId, phase: "observed", recoveryState: "resuming_session" });
    expect((await f.expire()).expired).toBe(false);
    await db.update(nativeRunFinalizations).set({ phase: "committed", leaseOwner: "native-finalizer:live" }).where(eq(nativeRunFinalizations.runId, runId)); expect((await f.expire()).expired).toBe(false);
    await db.delete(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
    await db.insert(workspaceRuntimeServices).values({ id: randomUUID(), companyId: f.companyId, executionWorkspaceId: f.workspaceId,
      scopeType: "execution_workspace", serviceName: "Preview", status: "running", lifecycle: "persistent", provider: "local" });
    expect((await f.expire()).expired).toBe(false);
    expect(await exists(f.cwd)).toBe(true);
  });

  it("expires a closed tree whose native recovery state was left behind", async () => {
    const f = await fixture(), agentId = randomUUID(), runIds = [randomUUID(), randomUUID()];
    await db.insert(agents).values({ id: agentId, companyId: f.companyId, name: "Fixture", role: "engineer", adapterType: "process" });
    await db.insert(heartbeatRuns).values(runIds.map(id => ({ id, companyId: f.companyId, agentId, nativeIssueId: f.issueId, status: "succeeded", finishedAt: new Date(Date.now() - 48 * 3_600_000) })));
    await db.insert(nativeRunFinalizations).values([["committed", "resuming_session"], ["terminal_failure", "blocked"]].map(([phase, recoveryState], i) => ({ runId: runIds[i]!, companyId: f.companyId, issueId: f.issueId, phase, recoveryState })));
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog", ownerAgentId: agentId,
      cause: "native_finalization_error", fingerprint: randomUUID(), nextAction: "Resume the native run.", wakePolicy: { kind: "resume_native_run", runId: runIds[0] } });
    expect(await f.expire()).toMatchObject({ expired: true }); expect(await exists(f.cwd)).toBe(false);
  });

  it("skips deletion when authenticated upstream verification fails", async () => {
    const f = await fixture();
    await fs.rename(f.remote, `${f.remote}.offline`);
    expect((await f.expire()).expired).toBe(false);
    expect(await exists(f.cwd)).toBe(true);
    expect((await f.row()).metadata?.gitCacheRestoration).toBeUndefined();
  });

  it("keeps an unused base containing custom Git files", async () => {
    const f = await fixture();
    const note = path.join(f.baseCwd, ".git", "private-note");
    await fs.writeFile(note, "unique base metadata");
    const outcome = await f.expire();
    expect(outcome).toMatchObject({ expired: true, baseExpired: false, skipReason: "unknown_base_git_files" });
    expect(await fs.readFile(note, "utf8")).toBe("unique base metadata");
    expect(await f.reopen()).toMatchObject({ ok: true });
  });

  it("expires owned task worktrees while preserving their shared managed base", async () => {
    const f = await fixture(true, true);
    await f.advance();
    expect(await f.expire()).toMatchObject({ expired: true, baseExpired: false, skipReason: "shared_base_preserved" });
    expect(await exists(f.baseCwd)).toBe(true);
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });

  it("expires an isolated base whose worktree was nested inside it", async () => {
    const f = await fixture(false, true);
    await fs.mkdir(path.join(f.baseCwd, ".git", "branches"), { recursive: true });
    expect(await f.expire()).toMatchObject({ expired: true, baseExpired: true });
    expect(await exists(f.baseCwd)).toBe(false);
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });

  it.each(["file", "symlink"])("preserves a legacy branches directory with %s data", async kind => {
    const f = await fixture(false, true);
    const branches = path.join(f.baseCwd, ".git", "branches");
    await fs.mkdir(branches, { recursive: true });
    const note = path.join(branches, "saved-remote");
    await fs.writeFile(note, "unique legacy remote\n");
    if (kind === "symlink") {
      const target = path.join(root, `legacy-branches-${randomUUID()}`);
      await fs.rename(branches, target);
      await fs.symlink(target, branches);
    }
    expect(await f.expire()).toMatchObject({ expired: true, baseExpired: false, skipReason: "custom_git_metadata" });
    expect(await fs.readFile(note, "utf8")).toBe("unique legacy remote\n");
    expect(await f.expire({ dryRun: true })).toMatchObject({ candidate: true, expired: false, skipReason: "custom_git_metadata" });
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });


  describe("nested checkouts as worktrees of a shared base", () => {
    const restorePoint = () => ({ storage: getStorageService(), notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true });
    const worktrees = (base: string) => git(base, "worktree", "list", "--porcelain").split("\n")
      .filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
    const real = (target: string) => fs.realpath(target);
    async function sharedFixture() {
      const f = await nestedFixture(false, true);
      const siblingCwd = path.join(path.dirname(f.source), "sibling-task");
      await fs.mkdir(siblingCwd);
      const [sibling] = await prepareProjectRepositoryWorkspaces({ ...f.preparation, cwd: siblingCwd });
      return { ...f, siblingCwd, sibling: sibling! };
    }

    it("prepares nested checkouts of two tasks as worktrees of one shared clone", async () => {
      const f = await sharedFixture();
      const base = await real(f.sharedBase);
      for (const checkout of [f.nested.cwd, f.sibling.cwd]) {
        expect((await fs.lstat(path.join(checkout, ".git"))).isFile()).toBe(true);
        expect(git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(path.join(base, ".git"));
        expect(git(checkout, "rev-parse", "HEAD")).toBe(f.nestedA);
        expect(git(checkout, "remote", "get-url", "origin")).toBe(pathToFileURL(f.nestedRemote).href);
        expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toMatch(/^paperclip\/[a-f0-9]{12}\/main$/);
        expect(git(checkout, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
      }
      expect(git(f.nested.cwd, "symbolic-ref", "HEAD")).not.toBe(git(f.sibling.cwd, "symbolic-ref", "HEAD"));
      expect(await worktrees(base)).toEqual(expect.arrayContaining([await real(f.nested.cwd), await real(f.sibling.cwd)]));
      expect(await prepareProjectRepositoryWorkspaces(f.preparation)).toMatchObject([{ cwd: f.nested.cwd }]);
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    });

    it("serializes concurrent preparation of tasks sharing one base", async () => {
      const f = await nestedFixture(false, true);
      const tasks = await Promise.all([1, 2, 3].map(async index => {
        const cwd = path.join(path.dirname(f.source), `concurrent-${index}`);
        await fs.mkdir(cwd);
        return cwd;
      }));
      const prepared = await Promise.all(tasks.map(cwd => prepareProjectRepositoryWorkspaces({ ...f.preparation, cwd })));
      const base = await real(f.sharedBase);
      for (const [repository] of prepared) {
        expect(git(repository!.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(path.join(base, ".git"));
      }
      expect(await worktrees(base)).toEqual(expect.arrayContaining(await Promise.all(prepared.map(([repository]) => real(repository!.cwd)))));
      const waiting = path.join(path.dirname(f.source), "waiting-task");
      await fs.mkdir(waiting);
      let release!: () => void;
      const held = withNestedRepositoryBaseLock(f.sharedBase, () => new Promise<void>(resolve => { release = resolve; }));
      const pending = prepareProjectRepositoryWorkspaces({ ...f.preparation, cwd: waiting });
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(await exists(path.join(waiting, ".paperclip-repositories", path.basename(f.nested.cwd)))).toBe(false);
      release();
      await held;
      const [late] = await pending;
      expect(git(late!.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(path.join(base, ".git"));
    });

    it("tracks a dotted branch ref and proves its tracking configuration", async () => {
      const f = await nestedFixture(false, true);
      git(f.nestedSource, "push", "-q", f.nestedRemote, "main:release-1.0");
      const task = path.join(path.dirname(f.source), "dotted-task");
      await fs.mkdir(task);
      const [prepared] = await prepareProjectRepositoryWorkspaces({ ...f.preparation, cwd: task,
        workspaces: [{ ...f.preparation.workspaces[0]!, repoRef: "release-1.0" }] });
      expect(git(prepared!.cwd, "symbolic-ref", "--short", "HEAD")).toMatch(/^paperclip\/[a-f0-9]{12}\/release-1\.0$/);
      expect(git(prepared!.cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/release-1.0");
      git(prepared!.cwd, "pull", "-q");
      await expect(assertReproducibleManagedCheckout(prepared!.cwd, { repoUrl: pathToFileURL(f.nestedRemote).href,
        resolveGitAuth: async () => null, baseCandidates: [f.sharedBase] })).resolves.toMatchObject({ headOnRemote: true });
    });

    it("prepares a new branch when a retained checkout still holds the original one", async () => {
      const f = await nestedFixture(false, true);
      git(f.nestedSource, "push", "-q", f.nestedRemote, "main:other");
      const original = git(f.nested.cwd, "symbolic-ref", "HEAD");
      await prepareProjectRepositoryWorkspaces({ ...f.preparation, workspaces: [{ ...f.preparation.workspaces[0]!, repoRef: "other" }] });
      const detachedRoot = path.join(f.cwd, ".paperclip-runtime", "detached-repositories");
      const [retained] = await fs.readdir(detachedRoot);
      expect(git(path.join(detachedRoot, retained!), "symbolic-ref", "HEAD")).toBe(original);
      const [back] = await prepareProjectRepositoryWorkspaces(f.preparation);
      expect(back!.cwd).toBe(f.nested.cwd);
      expect(git(back!.cwd, "symbolic-ref", "HEAD")).toBe(original.replace(/\/main$/, "/r2/main"));
      expect(git(back!.cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
      expect(git(path.join(detachedRoot, retained!), "symbolic-ref", "HEAD")).toBe(original);
    });

    it("follows a changed remote default branch for new tasks", async () => {
      const f = await nestedFixture(false, true);
      git(f.nestedSource, "push", "-q", f.nestedRemote, "main:trunk");
      git(f.nestedRemote, "symbolic-ref", "HEAD", "refs/heads/trunk");
      const task = path.join(path.dirname(f.source), "default-branch-task");
      await fs.mkdir(task);
      const [prepared] = await prepareProjectRepositoryWorkspaces({ ...f.preparation, cwd: task,
        workspaces: [{ ...f.preparation.workspaces[0]!, repoRef: null }] });
      expect(git(prepared!.cwd, "symbolic-ref", "--short", "HEAD")).toMatch(/^paperclip\/[a-f0-9]{12}\/trunk$/);
      expect(git(prepared!.cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/trunk");
    });

    it("restores a renumbered owned branch tracking its source branch, not a same-named remote branch", async () => {
      const f = await nestedFixture(false, true);
      git(f.nestedSource, "commit", "-q", "--allow-empty", "-m", "Unrelated r2 branch");
      git(f.nestedSource, "push", "-q", f.nestedRemote, "HEAD:r2/main");
      const base = await real(f.sharedBase);
      git(base, "fetch", "-q", "origin");
      const target = path.join(path.dirname(f.source), "renumbered-task", "checkout");
      await fs.mkdir(path.dirname(target));
      const branchName = `${await nestedWorktreeBranchPrefix(target)}r2/main`;
      await restoreNestedRepositoryWorktree({ base, cwd: target, commit: f.nestedA, branchName, repoRef: null, afterAdd: async () => undefined });
      expect(git(target, "symbolic-ref", "--short", "HEAD")).toBe(branchName);
      expect(git(target, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
    });

    it("starts a fully qualified branch ref at the current remote commit and rejects a deleted branch", async () => {
      const f = await nestedFixture(false, true);
      await fs.writeFile(path.join(f.nestedSource, "nested.txt"), "nested B\n");
      git(f.nestedSource, "commit", "-qam", "Nested B");
      git(f.nestedSource, "push", "-q", f.nestedRemote, "main", "main:short-lived");
      const nestedB = git(f.nestedSource, "rev-parse", "HEAD");
      const prepare = async (name: string, repoRef: string) => {
        const task = path.join(path.dirname(f.source), name);
        await fs.mkdir(task);
        return prepareProjectRepositoryWorkspaces({ ...f.preparation, cwd: task, workspaces: [{ ...f.preparation.workspaces[0]!, repoRef }] });
      };
      const [qualified] = await prepare("qualified-task", "refs/heads/main");
      expect(git(qualified!.cwd, "rev-parse", "HEAD")).toBe(nestedB);
      expect(git(qualified!.cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
      await prepare("short-lived-task", "short-lived");
      git(f.nestedRemote, "branch", "-D", "short-lived");
      await expect(prepare("deleted-branch-task", "short-lived")).rejects.toThrow('Repository ref "short-lived" was not found');
    });

    it("never runs hooks planted in the shared clone while preparing or restoring", async () => {
      const f = await nestedFixture(false, true);
      const marker = path.join(path.dirname(f.source), "hook-ran");
      const hooks = path.join(await real(f.sharedBase), ".git", "hooks");
      for (const hook of ["post-checkout", "reference-transaction"]) {
        await fs.writeFile(path.join(hooks, hook), `#!/bin/sh\necho ${hook} >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
      }
      const task = path.join(path.dirname(f.source), "hooked-task");
      await fs.mkdir(task);
      await prepareProjectRepositoryWorkspaces({ ...f.preparation, cwd: task });
      const target = path.join(path.dirname(f.source), "hooked-restore", "checkout");
      await fs.mkdir(path.dirname(target));
      await restoreNestedRepositoryWorktree({ base: await real(f.sharedBase), cwd: target, commit: f.nestedA,
        branchName: `${await nestedWorktreeBranchPrefix(target)}main`, repoRef: "main", preserved: [f.nestedA], afterAdd: async () => undefined });
      expect(await exists(marker)).toBe(false);
    });

    it("keeps adopting a legacy standalone nested clone", async () => {
      const f = await nestedFixture(false);
      const [prepared] = await prepareProjectRepositoryWorkspaces({ ...f.preparation, sharedBase: { companyId: f.companyId, projectId: f.projectId! } });
      expect(prepared!.cwd).toBe(f.nested.cwd);
      expect((await fs.lstat(path.join(f.nested.cwd, ".git"))).isDirectory()).toBe(true);
      expect(await exists(f.sharedBase)).toBe(false);
    });

    it("expires a clean nested worktree, unregisters only it, and restores it from the base", async () => {
      const f = await sharedFixture();
      const base = await real(f.sharedBase);
      const ownBranch = git(f.nested.cwd, "symbolic-ref", "HEAD");
      const siblingBranch = git(f.sibling.cwd, "symbolic-ref", "HEAD");
      const nestedPath = await real(f.nested.cwd);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true, skipReason: null });
      expect(await worktrees(base)).not.toContain(nestedPath);
      expect(await worktrees(base)).toContain(await real(f.sibling.cwd));
      expect(() => git(base, "rev-parse", "--verify", "-q", ownBranch)).toThrow();
      expect(git(base, "rev-parse", siblingBranch)).toBe(f.nestedA);
      const recipe = (await f.row()).metadata?.gitCacheRestoration as Record<string, any>;
      expect(recipe.contents.checkouts[0]).toMatchObject({ commit: f.nestedA, branchName: ownBranch.slice("refs/heads/".length),
        worktree: { base, admin: expect.any(String) } });
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect((await fs.lstat(path.join(f.nested.cwd, ".git"))).isFile()).toBe(true);
      expect(git(f.nested.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(path.join(base, ".git"));
      expect(git(f.nested.cwd, "symbolic-ref", "HEAD")).toBe(ownBranch);
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
      expect(git(f.nested.cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
      expect(await fs.readFile(f.nestedSettingsPath)).toEqual(f.settings);
      expect(await prepareProjectRepositoryWorkspaces(f.preparation)).toMatchObject([{ cwd: f.nested.cwd }]);
    });

    it("recreates a deleted shared base when restoring an expired nested worktree", async () => {
      const f = await nestedFixture(false, true);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true });
      await fs.rm(f.sharedBase, { recursive: true, force: true });
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(git(f.nested.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(path.join(await real(f.sharedBase), ".git"));
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    });

    it("blocks unpushed nested work and saves it in a restore point", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await sharedFixture();
      const branch = git(f.nested.cwd, "symbolic-ref", "HEAD");
      await fs.writeFile(path.join(f.nested.cwd, "nested.txt"), "nested B (unpushed)\n");
      git(f.nested.cwd, "commit", "-qam", "Nested B unpushed");
      const unpushed = git(f.nested.cwd, "rev-parse", "HEAD");
      await fs.writeFile(path.join(f.nested.cwd, "draft.md"), "nested untracked work\n");
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "dirty_or_untracked_files" });
      await fs.rename(path.join(f.nested.cwd, "draft.md"), path.join(f.siblingCwd, "draft.md"));
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "unpushed_managed_checkout" });
      await fs.rename(path.join(f.siblingCwd, "draft.md"), path.join(f.nested.cwd, "draft.md"));
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: true, restorePoint: true, skipReason: null });
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(git(f.nested.cwd, "symbolic-ref", "HEAD")).toBe(branch);
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(unpushed);
      expect(await fs.readFile(path.join(f.nested.cwd, "draft.md"), "utf8")).toBe("nested untracked work\n");
      expect(git(f.sibling.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
      vi.unstubAllEnvs();
    });

    it("saves history kept only in the nested worktree's reflog and restores it there", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await sharedFixture();
      await fs.writeFile(path.join(f.nested.cwd, "nested.txt"), "rewritten away\n");
      git(f.nested.cwd, "commit", "-qam", "Only in the reflog");
      const orphan = git(f.nested.cwd, "rev-parse", "HEAD");
      git(f.nested.cwd, "reset", "-q", "--hard", "HEAD~1");
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "unique_original_head" });
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: true, restorePoint: true });
      git(await real(f.sharedBase), "reflog", "expire", "--expire=now", "--all");
      git(await real(f.sharedBase), "gc", "-q", "--prune=now");
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
      expect(git(f.nested.cwd, "reflog", "show", "--format=%H", "HEAD").split("\n")).toContain(orphan);
      expect(git(f.nested.cwd, "cat-file", "-t", orphan)).toBe("commit");
      await expect(assertReproducibleManagedCheckout(f.nested.cwd, { repoUrl: pathToFileURL(f.nestedRemote).href,
        resolveGitAuth: async () => null, baseCandidates: [f.sharedBase] })).rejects.toThrow("unique_reflog_commits");
      vi.unstubAllEnvs();
    });

    it("blocks on stashes, unowned checked-out branches, and unpushed owned branches", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await sharedFixture();
      await fs.writeFile(path.join(f.nested.cwd, "nested.txt"), "stashed work\n");
      git(f.nested.cwd, "stash", "-q");
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: false, skipReason: "unsupported_local_git_state" });
      git(f.nested.cwd, "stash", "pop", "-q");
      git(f.nested.cwd, "checkout", "-q", "--", "nested.txt");
      const owned = git(f.nested.cwd, "symbolic-ref", "--short", "HEAD");
      git(f.nested.cwd, "checkout", "-q", "-b", "side");
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: false, skipReason: "unowned_nested_worktree_branch" });
      git(f.nested.cwd, "checkout", "-q", owned);
      git(f.nested.cwd, "checkout", "-q", "-b", `${owned}-extra`);
      git(f.nested.cwd, "commit", "-q", "--allow-empty", "-m", "Unpushed extra owned branch");
      git(f.nested.cwd, "checkout", "-q", owned);
      await fs.writeFile(path.join(f.nested.cwd, "draft.md"), "untracked\n");
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: false, skipReason: "unpushed_managed_checkout_branches" });
      expect(await exists(f.cwd)).toBe(true);
      vi.unstubAllEnvs();
    });

    it("blocks an unpushed owned branch or owned reflog entry outside HEAD history", async () => {
      const f = await sharedFixture();
      const owned = git(f.nested.cwd, "symbolic-ref", "--short", "HEAD");
      const orphan = execFileSync("git", ["commit-tree", git(f.nested.cwd, "rev-parse", "HEAD^{tree}"), "-p", "HEAD", "-m", "Owned but unpushed"],
        { cwd: f.nested.cwd, env: gitEnv, encoding: "utf8" }).trim();
      git(f.nested.cwd, "update-ref", "--create-reflog", `refs/heads/${owned}-extra`, orphan);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "unpushed_managed_checkout" });
      git(f.nested.cwd, "update-ref", `refs/heads/${owned}-extra`, f.nestedA);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "unpushed_managed_checkout" });
      git(f.nested.cwd, "update-ref", "-d", `refs/heads/${owned}-extra`);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true, skipReason: null });
    });

    it("rejects too many owned branches before reading their reflogs", async () => {
      const f = await nestedFixture(false, true);
      const owned = git(f.nested.cwd, "symbolic-ref", "--short", "HEAD");
      const refs = Array.from({ length: 65 }, (_, index) => `create refs/heads/${owned}-many-${index} ${f.nestedA}`).join("\n");
      execFileSync("git", ["update-ref", "--stdin"], { cwd: f.nested.cwd, env: gitEnv, input: `${refs}\n` });
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "managed_checkout_local_tip_budget" });
    });

    it.each([
      ["a named pipe", async (file: string) => { execFileSync("mkfifo", [file]); }],
      ["an oversized file", async (file: string) => { await fs.writeFile(file, "x".repeat(8 * 1024)); }],
      ["a symlink", async (file: string) => { await fs.symlink("/dev/zero", file); }],
    ])("rejects a nested worktree whose administration pointer is %s without reading it unsafely", async (_name, plant) => {
      const f = await nestedFixture(false, true);
      const admin = git(f.nested.cwd, "rev-parse", "--absolute-git-dir");
      const pointer = path.join(admin, "gitdir");
      await fs.rm(pointer);
      await plant(pointer);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "unproven_managed_checkout" });
      await expect(prepareProjectRepositoryWorkspaces(f.preparation)).rejects.toThrow("Invalid project repository checkout path");
    });

    it("ignores another task's unpushed branch and keeps it after expiring this worktree", async () => {
      const f = await sharedFixture();
      git(f.sibling.cwd, "commit", "-q", "--allow-empty", "-m", "Sibling unpushed work");
      const siblingWork = git(f.sibling.cwd, "rev-parse", "HEAD");
      const siblingBranch = git(f.sibling.cwd, "symbolic-ref", "HEAD");
      git(f.nested.cwd, "branch", "agent-shared-branch", siblingWork);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true, skipReason: null });
      const base = await real(f.sharedBase);
      expect(git(base, "rev-parse", siblingBranch)).toBe(siblingWork);
      expect(git(base, "rev-parse", "refs/heads/agent-shared-branch")).toBe(siblingWork);
      expect(git(f.sibling.cwd, "rev-parse", "HEAD")).toBe(siblingWork);
    });

    it("rejects a nested worktree whose base is not the project's shared clone", async () => {
      const f = await sharedFixture();
      const foreign = path.join(path.dirname(f.source), "foreign-base");
      git(path.dirname(f.source), "clone", "-q", pathToFileURL(f.nestedRemote).href, foreign);
      git(f.nested.cwd, "checkout", "-q", "--detach");
      const ownBranch = git(f.sibling.cwd, "symbolic-ref", "HEAD");
      await fs.rm(f.nested.cwd, { recursive: true, force: true });
      git(await real(f.sharedBase), "worktree", "prune");
      git(foreign, "worktree", "add", "-q", "--detach", f.nested.cwd);
      await expect(prepareProjectRepositoryWorkspaces(f.preparation)).rejects.toThrow("Invalid project repository checkout path");
      await expect(assertReproducibleManagedCheckout(f.nested.cwd, { repoUrl: pathToFileURL(f.nestedRemote).href,
        resolveGitAuth: async () => null, baseCandidates: [f.sharedBase] })).rejects.toThrow("unproven_managed_checkout");
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "unproven_managed_checkout" });
      expect(git(f.sibling.cwd, "symbolic-ref", "HEAD")).toBe(ownBranch);
    });

    it("recovers process-abandoned nested worktree locks held in the shared base", async () => {
      const f = await nestedFixture(true, true);
      const locations = await crashWithExpirationLocks(f);
      const base = await real(f.sharedBase);
      const nestedLocks = locations.filter(location => location.checkout !== null);
      expect(nestedLocks.map(location => location.relativePath)).toEqual(expect.arrayContaining([
        expect.stringMatching(/^\.git\/worktrees\/[^/]+\/index\.lock$/), expect.stringMatching(/^\.git\/refs\/heads\/paperclip\/[a-f0-9]{12}\/main\.lock$/)]));
      for (const location of nestedLocks) {
        expect(await real(location.root)).toBe(base);
        expect(await exists(path.join(location.root, location.relativePath))).toBe(true);
      }
      expect(await f.expire()).toMatchObject({ expired: true });
      for (const location of nestedLocks) expect(await exists(path.join(location.root, location.relativePath))).toBe(false);
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
      expect(git(f.nested.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(path.join(base, ".git"));
    });

    it("removes only the deleted task's nested worktrees and keeps its unpushed branch", async () => {
      const f = await sharedFixture();
      const { cleanupExecutionWorkspaceArtifacts } = await import("../services/workspace-runtime.js");
      const base = await real(f.sharedBase);
      git(f.nested.cwd, "commit", "-q", "--allow-empty", "-m", "Unpushed before deletion");
      const unpushed = git(f.nested.cwd, "rev-parse", "HEAD");
      const ownBranch = git(f.nested.cwd, "symbolic-ref", "HEAD");
      const siblingBranch = git(f.sibling.cwd, "symbolic-ref", "HEAD");
      const nestedPath = await real(f.nested.cwd);
      const row = await f.row();
      const cleanup = await cleanupExecutionWorkspaceArtifacts({ workspace: { ...row, providerType: "git_worktree", metadata: {} },
        runCleanupCommands: false });
      expect(cleanup).toMatchObject({ cleaned: true, warnings: [] });
      expect(await exists(f.cwd)).toBe(false);
      expect(await worktrees(base)).not.toContain(nestedPath);
      expect(await worktrees(base)).toContain(await real(f.sibling.cwd));
      expect(git(base, "rev-parse", ownBranch)).toBe(unpushed);
      const siblingPath = await real(f.sibling.cwd);
      const siblingWorkspace = { ...row, id: randomUUID(), cwd: f.siblingCwd, providerRef: f.siblingCwd, providerType: "local_fs",
        metadata: { createdByRuntime: true } };
      expect(await cleanupExecutionWorkspaceArtifacts({ workspace: siblingWorkspace, runCleanupCommands: false }))
        .toMatchObject({ cleaned: true, warnings: [] });
      expect(await worktrees(base)).not.toContain(siblingPath);
      expect(() => git(base, "rev-parse", "--verify", "-q", siblingBranch)).toThrow();
      expect(git(base, "rev-parse", ownBranch)).toBe(unpushed);
    });
  });

});

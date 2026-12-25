import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { applyPendingMigrations } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companyMemberships, companySkillSourceEntries, companySkillSources, heartbeatRuns, heartbeatRunEvents, issueComments, issues, issueRecoveryActions, nativeRunFinalizations, environmentLeases, companies, companySkills, companySkillVersions, companySkillRepositorySnapshots, createDb, projectAccessMembers, projectSkillSources, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { companySkillService } from "../services/company-skills.js";
import { skillAccessService, withSkillActor } from "../services/skill-access.js";
import { skillSourceService, type SkillSourceContext } from "../services/skill-sources.js";
import { resolveRunScopedMentionedSkills } from "../services/heartbeat/run-preparation.js";
import { readInstalledSkills } from "../modules/skills/index.js";
import type { AuthorizationActor } from "../services/authorization.js";
import { installSkillVersion } from "../services/native-runtime/runtime-context.js";
import { repositorySkillWrapper } from "../services/skill-repository-package.js";
import { protectedVersions } from "../services/skill-version-pins.js";
import { removeRuntimeAssetTree, runtimeAssetRetention, RUNTIME_ASSET_RETENTION_MS } from "../services/native-runtime/runtime-asset-retention.js";

import { withDirectoryPublicationLock } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { canonicalNativeRuntimeContextDigest, parseNativeExecutionInput } from "../vendor/paperclip-runner/index.js";

const manifest = (source: string) => path.join(path.dirname(path.dirname(source)), "manifests", path.basename(source) + ".json");
const expired = () => new Date(Date.now() - RUNTIME_ASSET_RETENTION_MS - 60_000);
const expire = (source: string) => fs.utimes(manifest(source), expired(), expired());

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_SKILL_CACHE_TEST_DATABASE_URL");
const support = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skill cache tests require Postgres: ${support.reason}`);

describePostgres("immutable skill version cache", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let home: string;
  const previousHome = process.env.PAPERCLIP_HOME;

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("skill-version-cache-");
    if (external) await applyPendingMigrations(external);
    db = createDb(external ?? database!.connectionString);
    home = await fs.mkdtemp(path.join(os.tmpdir(), "skill-version-cache-"));
    process.env.PAPERCLIP_HOME = home;
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    if (home) await removeRuntimeAssetTree(home);
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function fixture(withWrapper = false) {
    const companyId = randomUUID();
    const skillId = randomUUID();
    const key = `company/${companyId}/saved-repository`;
    await db.insert(companies).values({ id: companyId, name: "Skill cache", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(companySkills).values({ id: skillId, companyId, key, slug: "saved-repository", name: "Saved repository",
      markdown: "# Saved skill", sourceType: "github", sourceLocator: "https://github.com/example/unavailable",
      metadata: { skillSourceId: randomUUID(), snapshotHash: "saved" } });
    const versions = [];
    for (const revision of [1, 2]) {
      const [snapshot] = await db.insert(companySkillRepositorySnapshots).values({ companyId, contentHash: `revision-${revision}`,
        fileInventory: [
          { path: "skills/example/SKILL.md", kind: "skill", content: `---\nname: saved-repository\ndescription: Saved revision ${revision} for ${companyId}\n---\nRun ../../scripts/example.sh.\n` },
          { path: "scripts/example.sh", kind: "script", content: `#!/bin/sh\necho revision-${revision}\n`, executable: true },
          { path: "marker.bin", kind: "reference", content: Buffer.from([0, revision, 255]).toString("base64"), encoding: "base64" },
        ] }).returning();
      const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skillId, revisionNumber: revision,
        repositorySnapshotId: snapshot!.id, repositorySkillPath: "skills/example/SKILL.md",
        repositoryWrapper: withWrapper ? repositorySkillWrapper("skills/example/SKILL.md", snapshot!.fileInventory[0]) : null }).returning();
      versions.push(version!);
    }
    await db.update(companySkills).set({ currentVersionId: versions[1]!.id }).where(eq(companySkills.id, skillId));
    const service = companySkillService(db);
    async function resolve(versionId: string) {
      const entries = await service.listRuntimeSkillEntries(companyId, { onlyKeys: new Set([key]), versionSelections: new Map([[key, versionId]]) });
      expect(entries).toHaveLength(1);
      expect(entries[0]!.sourceStatus, entries[0]!.missingDetail ?? undefined).toBe("available");
      return entries[0]!;
    }
    return { companyId, skillId, key, versions, resolve };
  }

  it("rebuilds an old repository-backed version from database bytes with upstream unavailable", async () => {
    const upstream = vi.fn(() => Promise.reject(new Error("Upstream is unavailable")));
    vi.stubGlobal("fetch", upstream);
    const { versions, resolve } = await fixture();
    const old = await resolve(versions[0]!.id);
    const current = await resolve(versions[1]!.id);
    await removeRuntimeAssetTree(old.source);
    const restored = await resolve(versions[0]!.id);
    expect(restored.source).toBe(old.source);
    const repository = path.join(restored.source, ".paperclip-repository");
    expect(await fs.readFile(path.join(repository, "marker.bin"))).toEqual(Buffer.from([0, 1, 255]));
    expect(await fs.readFile(path.join(repository, "scripts/example.sh"), "utf8")).toBe("#!/bin/sh\necho revision-1\n");
    expect((await fs.stat(path.join(repository, "scripts/example.sh"))).mode & 0o111).toBe(0o111);
    expect(await fs.readFile(path.join(current.source, ".paperclip-repository/marker.bin"))).toEqual(Buffer.from([0, 2, 255]));
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["latest", "pinned"] as const)("does not materialize %s repository versions while listing agent skills", async selection => {
    const f = await fixture(true);
    const version = f.versions[selection === "pinned" ? 0 : 1]!;
    const options = {
      onlyKeys: new Set([f.key]),
      ...(selection === "pinned" ? { versionSelections: new Map([[f.key, version.id]]) } : {}),
    };
    const service = companySkillService(db);
    const upstream = vi.fn(() => Promise.reject(new Error("Upstream is unavailable")));
    vi.stubGlobal("fetch", upstream);

    const writes = vi.spyOn(fs, "mkdir");
    const cold = await service.listReadOnlyRuntimeSkillEntries(f.companyId, options);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
    expect(cold).toMatchObject([{ key: f.key, versionId: version.id, sourceStatus: "missing" }]);
    await expect(fs.stat(cold[0]!.source)).rejects.toMatchObject({ code: "ENOENT" });

    const prepare = async () => {
      const entries = await service.listRuntimeSkillEntries(f.companyId, options);
      expect(entries).toMatchObject([{ key: f.key, versionId: version.id, sourceStatus: "available" }]);
      return entries[0]!;
    };
    const prepared = await prepare();
    const access = vi.spyOn(fs, "utimes");
    const read = vi.spyOn(fs, "readFile");
    const warm = await service.listReadOnlyRuntimeSkillEntries(f.companyId, options);
    expect(warm).toMatchObject([{ key: f.key, versionId: version.id, sourceStatus: "available", source: prepared.source }]);
    // Browsing must not validate every repository file or extend cache use.
    expect(read.mock.calls.some(([filename]) => String(filename).startsWith(prepared.source + path.sep))).toBe(false);
    read.mockRestore();
    expect(access).not.toHaveBeenCalled();

    // A required read repairs the pinned file without walking siblings on every mount.
    const marker = path.join(prepared.source, ".paperclip-repository/marker.bin");
    await fs.chmod(marker, 0o644);
    await fs.writeFile(marker, "corrupt");
    await installSkillVersion(db, version, undefined, ".paperclip-repository/marker.bin");
    expect(await fs.readFile(marker)).toEqual(Buffer.from([0, selection === "pinned" ? 1 : 2, 255]));
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects a symlinked cache entrypoint during read-only listing", async () => {
    const f = await fixture(true);
    const version = f.versions[1]!;
    const prepared = await f.resolve(version.id);
    const entrypoint = path.join(prepared.source, "SKILL.md");
    await fs.chmod(prepared.source, 0o700);
    await fs.unlink(entrypoint);
    await fs.symlink(path.join(prepared.source, ".paperclip-repository/scripts/example.sh"), entrypoint);
    await fs.chmod(prepared.source, 0o555);
    const entries = await companySkillService(db).listRuntimeSkillEntries(f.companyId, {
      onlyKeys: new Set([f.key]), materializeMissing: false,
    });
    expect(entries).toMatchObject([{ key: f.key, sourceStatus: "missing", source: "" }]);
    expect((await fs.lstat(entrypoint)).isSymbolicLink()).toBe(true);
    await fs.chmod(prepared.source, 0o700);
    await fs.unlink(entrypoint);
  });

  it("keeps active directory pins across restart and restores expired versions after settlement", async () => {
    const f = await fixture();
    const old = await f.resolve(f.versions[0]!.id);
    const current = await f.resolve(f.versions[1]!.id);
    await expire(old.source);
    await expire(current.source);
    const run = await activeRun(f.companyId, { skillVersions: { [f.key]: old.versionId }, skillAssetDigests: [path.basename(old.source)] });
    const sweep = () => runtimeAssetRetention(db).tick(new AbortController().signal);
    await sweep();
    await expect(fs.stat(current.source)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(old.source, ".paperclip-repository/marker.bin"))).toEqual(Buffer.from([0, 1, 255]));
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    await sweep();
    await expect(fs.stat(old.source)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.resolve(old.versionId!)).toMatchObject({ source: old.source, versionId: old.versionId });
  });

  it("preserves a fresh bundle for the runtime lease without per-read writes", async () => {
    const f = await fixture();
    const old = await f.resolve(f.versions[0]!.id);
    const before = await fs.stat(manifest(old.source));
    const writes = [vi.spyOn(fs, "writeFile"), vi.spyOn(fs, "utimes"), vi.spyOn(fs, "rename")];
    await f.resolve(old.versionId!);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    const retention = runtimeAssetRetention(db);
    await retention.tick(new AbortController().signal);
    expect(retention.nextRunAt()).toBeLessThanOrEqual(before.mtimeMs + RUNTIME_ASSET_RETENTION_MS);
    expect((await fs.stat(manifest(old.source))).mtimeMs).toBe(before.mtimeMs);
  });

  it("checks active pins once per expired batch regardless of the number of versions", async () => {
    const f = await fixture();
    const entries = await Promise.all(f.versions.map(version => f.resolve(version.id)));
    for (const entry of entries) await expire(entry.source);
    const statements: string[] = [];
    const debug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => { statements.push(query); };
    try {
      await runtimeAssetRetention(db).tick(new AbortController().signal);
      expect(statements.filter(query => /from "agents"/.test(query))).toHaveLength(0);
      expect(statements.filter(query => /from "heartbeat_runs"/.test(query))).toHaveLength(1);
      for (const entry of entries) await expect(fs.stat(entry.source)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { db.$client.options.debug = debug; }
  });

  it("rechecks a renewed lease when eviction waits for publication", async () => {
    const f = await fixture();
    const entry = await f.resolve(f.versions[0]!.id);
    await expire(entry.source);
    const observed = Promise.withResolvers<void>();
    const select = db.select.bind(db);
    const spy = vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof select>) => {
      observed.resolve();
      return select(...args);
    }) as typeof select);
    let sweep: Promise<void> | undefined;
    await withDirectoryPublicationLock(entry.source, async () => {
      sweep = runtimeAssetRetention(db).tick(new AbortController().signal);
      await Promise.race([observed.promise, sweep]);
      expect(spy).toHaveBeenCalled();
      await fs.utimes(manifest(entry.source), new Date(), new Date());
    });
    await sweep;
    expect((await fs.stat(entry.source)).isDirectory()).toBe(true);
  });

  it("cleans an expired bundle whose manifest vanished without touching its replacement", async () => {
    const f = await fixture();
    const [old, current] = await Promise.all(f.versions.map(version => f.resolve(version.id)));
    await fs.unlink(manifest(old!.source));
    await fs.utimes(old!.source, expired(), expired());
    await runtimeAssetRetention(db).tick(new AbortController().signal);
    await expect(fs.stat(old!.source)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.stat(current!.source)).isDirectory()).toBe(true);
    expect(await f.resolve(old!.versionId!)).toMatchObject({ source: old!.source });
  });

  it("does not traverse symlinked bundle roots", async () => {
    const f = await fixture();
    const entry = await f.resolve(f.versions[0]!.id);
    await expire(entry.source);
    await removeRuntimeAssetTree(entry.source);
    const outside = await fs.mkdtemp(path.join(home, "outside-"));
    await fs.writeFile(path.join(outside, "unique.txt"), "keep");
    await fs.symlink(outside, entry.source);
    try {
      await expect(runtimeAssetRetention(db).tick(new AbortController().signal)).rejects.toThrow(/plain directory|Unsafe/);
      expect(await fs.readFile(path.join(outside, "unique.txt"), "utf8")).toBe("keep");
    } finally { await fs.unlink(entry.source); }
  });

  async function activeRun(companyId: string, contextSnapshot: Record<string, unknown> | null) {
    const [agent] = await db.insert(agents).values({ companyId, name: "Cache reader", role: "engineer", adapterType: "process" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent!.id, status: "running", contextSnapshot }).returning();
    return run!;
  }

  it.each(["queued", "scheduled_retry"])("allows unused skill deletion before %s admission", async status => {
    const f = await fixture();
    await f.resolve(f.versions[0]!.id);
    const run = await activeRun(f.companyId, null);
    await db.update(heartbeatRuns).set({ status }).where(eq(heartbeatRuns.id, run.id));

    expect(await protectedVersions(db, f.companyId)).toEqual(new Set());
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).resolves.toMatchObject({ id: f.skillId });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]).toMatchObject({
      status, startedAt: null, contextSnapshot: null,
    });
  });

  it.each([
    { startedAt: new Date() },
    { runtimeModeResolvedAt: new Date() },
    { runnerInstanceId: randomUUID() },
    { nativePhase: "preparing" },
    { executionStage: "preparing" },
    { runnerProfileJson: { nativeExecutionInput: {} } },
    { contextSnapshot: { skillVersions: null } },
    { contextSnapshot: { skillSelectionSnapshot: true } },
  ])("preserves unknown skill selections for queued execution evidence %j", async evidence => {
    const f = await fixture();
    const run = await activeRun(f.companyId, null);
    await db.update(heartbeatRuns).set({ status: "queued", ...evidence }).where(eq(heartbeatRuns.id, run.id));
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).rejects.toThrow("active or recovering run");
    expect(await companySkillService(db).getById(f.companyId, f.skillId)).not.toBeNull();
  });

  it.each(["queued", "scheduled_retry"])("retains recorded skill selections before %s admission", async status => {
    const f = await fixture();
    const run = await activeRun(f.companyId, { skillVersions: { [f.key]: f.versions[0]!.id } });
    await db.update(heartbeatRuns).set({ status }).where(eq(heartbeatRuns.id, run.id));
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).rejects.toThrow("active or recovering run");
  });

  it("preserves queued execution with a retained provider event", async () => {
    const f = await fixture();
    const run = await activeRun(f.companyId, null);
    await db.update(heartbeatRuns).set({ status: "queued" }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: run.id, agentId: run.agentId,
      seq: 1, eventType: "session.started" });
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).rejects.toThrow("active or recovering run");
  });

  it("retains pinned versions and skips companies with unrecorded active selections", async () => {
    const f = await fixture();
    await f.resolve(f.versions[0]!.id);
    const run = await activeRun(f.companyId, { skillVersions: { [f.key]: f.versions[0]!.id } });
    expect(await protectedVersions(db, f.companyId)).toEqual(new Set([f.versions[0]!.id]));
    await db.update(heartbeatRuns).set({ contextSnapshot: null }).where(eq(heartbeatRuns.id, run.id));
    expect(await protectedVersions(db, f.companyId)).toBeNull();
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    expect(await protectedVersions(db, f.companyId)).toEqual(new Set());
  });

  it("releases settled interrupted runs but preserves unfinished execution and cleanup", async () => {
    const f = await fixture();
    await f.resolve(f.versions[0]!.id);
    const run = await activeRun(f.companyId, null);
    await db.update(heartbeatRuns).set({ status: "interrupted" }).where(eq(heartbeatRuns.id, run.id));
    expect(await protectedVersions(db, f.companyId)).toBeNull();
    await db.update(heartbeatRuns).set({ finishedAt: new Date(), controllerLeaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(heartbeatRuns.id, run.id));
    expect(await protectedVersions(db, f.companyId)).toBeNull();
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(0) }).where(eq(heartbeatRuns.id, run.id));
    const [lease] = await db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: run.id,
      status: "pending_cleanup", cleanupStatus: "failed" }).returning();
    expect(await protectedVersions(db, f.companyId)).toBeNull();
    await db.update(environmentLeases).set({ status: "released", cleanupStatus: "success", releasedAt: new Date() })
      .where(eq(environmentLeases.id, lease!.id));
    expect(await protectedVersions(db, f.companyId)).toEqual(new Set());
  });

  async function legacyNativeRun(companyId: string, skills: Array<{ key: string; versionId: string | null }> = []) {
    const run = await activeRun(companyId, null);
    const [issue] = await db.insert(issues).values({ companyId, title: "Saved native selection" }).returning();
    const runtimeContext = nativeRuntimeContextFixture();
    runtimeContext.skills = skills.map((skill, index) => ({ ...skill, runtimeName: `skill-${index}`, bundle: runtimeContext.instructions.bundle }));
    runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(runtimeContext);
    const execution = parseNativeExecutionInput({
      schema: "paperclip.native-execution-input.v3",
      binding: { companyId, runId: run.id, agentId: run.agentId, issueId: issue!.id, executionWorkspaceId: run.id },
      task: { identifier: "CACHE-1", title: "Saved selection", description: null, prompt: "Read saved skills", workMode: "standard" },
      workspace: { cwd: "/tmp", repoUrl: null, repoRef: null, branchName: null },
      session: { normalizedSessionId: null, driverKind: "codex_app_server", protocolVersion: 1, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
      provider: { kind: "codex", model: null },
      completionContract: { id: "contract", sha256: "saved", schemaVersion: "paperclip.completion-contract.v1",
        contract: { revision: "1", objective: "Read saved skills", criteria: [{ id: "read", requirement: "Read skills" }] } },
      interactionResponses: [], credentialBindings: [], executionMode: "default", planningContext: null, runtimeContext,
    });
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: issue!.id, status: "failed", finishedAt: new Date(),
      runnerProfileJson: { nativeExecutionInput: execution } }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ companyId, issueId: issue!.id, runId: run.id,
      phase: "terminal_failure", recoveryState: "blocked" });
    // Unresolved recovery: the same run is scheduled to resume from its saved input.
    await resumeAction(companyId, issue!.id, run.id);
    return { run, execution };
  }

  async function resumeAction(companyId: string, issueId: string, runId: string) {
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: "native_session_interrupted", fingerprint: `resume:${runId}`, nextAction: "Resume the saved run.",
      evidence: { runId }, wakePolicy: { kind: "resume_native_run", runId } }).returning();
    return action!;
  }

  it("deletes a skill whose only pin is a blocked failed run that nothing will resume", async () => {
    const f = await fixture();
    await f.resolve(f.versions[0]!.id);
    const run = await activeRun(f.companyId, { skillVersions: { [f.key]: f.versions[0]!.id } });
    const [issue] = await db.insert(issues).values({ companyId: f.companyId, title: "Failed journey" }).returning();
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: issue!.id, nativePhase: "terminal_failure",
      status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: issue!.id, runId: run.id,
      phase: "terminal_failure", recoveryState: "blocked", failureCode: "native_continuation_requires_reconciliation" });
    const action = await resumeAction(f.companyId, issue!.id, run.id);
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).rejects.toThrow("active or recovering run");
    await db.update(issueRecoveryActions).set({ status: "resolved", wakePolicy: null }).where(eq(issueRecoveryActions.id, action.id));
    await db.update(nativeRunFinalizations).set({ nextAttemptAt: new Date(Date.now() + 60_000) })
      .where(eq(nativeRunFinalizations.runId, run.id));
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).rejects.toThrow("active or recovering run");
    await db.update(nativeRunFinalizations).set({ nextAttemptAt: null, leaseOwner: "native-finalizer:other" })
      .where(eq(nativeRunFinalizations.runId, run.id));
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).rejects.toThrow("active or recovering run");
    expect(await protectedVersions(db, f.companyId)).toEqual(new Set([f.versions[0]!.id]));
    await db.update(nativeRunFinalizations).set({ leaseOwner: null }).where(eq(nativeRunFinalizations.runId, run.id));
    expect(await protectedVersions(db, f.companyId)).toEqual(new Set());
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).resolves.toMatchObject({ id: f.skillId });
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id)))[0])
      .toMatchObject({ phase: "terminal_failure", recoveryState: "blocked" });
  });

  it.each([false, true])("protects unknown legacy versions without changing unresolved recovery (bundled skill: %s)", async bundled => {
    const f = await fixture();
    const old = await f.resolve(f.versions[0]!.id);
    const { run } = await legacyNativeRun(f.companyId, bundled ? [{ key: "paperclipai/paperclip/slack", versionId: null }] : []);
    expect(await protectedVersions(db, f.companyId)).toEqual(bundled ? null : new Set());
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id)))[0])
      .toMatchObject({ phase: "terminal_failure", recoveryState: "blocked" });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]!.contextSnapshot).toBeNull();
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Upstream unavailable"))));
    expect(await f.resolve(f.versions[0]!.id)).toMatchObject({ source: old.source });
  });

  it("deletes a later skill while keeping unknown legacy recovery versions protected", async () => {
    const f = await fixture();
    const { run } = await legacyNativeRun(f.companyId, [{ key: "paperclipai/paperclip/slack", versionId: null }]);
    const [skill] = await db.select().from(companySkills).where(eq(companySkills.id, f.skillId));
    await db.update(heartbeatRuns).set({ finishedAt: new Date(skill!.createdAt.getTime() - 1_000) })
      .where(eq(heartbeatRuns.id, run.id));
    await f.resolve(f.versions[0]!.id);
    expect(await protectedVersions(db, f.companyId)).toBeNull();
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).resolves.toMatchObject({ id: f.skillId });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]).toMatchObject({ status: "failed" });
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id)))[0])
      .toMatchObject({ phase: "terminal_failure", recoveryState: "blocked" });
  });

  it.each(["renamed", "running", "malformed"])("keeps uncertain legacy selections for %s execution", async mode => {
    const f = await fixture();
    const { run, execution } = await legacyNativeRun(f.companyId, [{ key: f.key, versionId: null }]);
    const [skill] = await db.select().from(companySkills).where(eq(companySkills.id, f.skillId));
    await db.update(heartbeatRuns).set({
      finishedAt: new Date(skill!.createdAt.getTime() + (mode === "renamed" ? 1_000 : -1_000)),
      ...(mode === "running" ? { status: "running" } : {}),
      ...(mode === "malformed" ? { runnerProfileJson: { nativeExecutionInput: { ...execution, binding: { ...execution.binding, runId: randomUUID() } } } } : {}),
    }).where(eq(heartbeatRuns.id, run.id));
    if (mode === "renamed") await db.update(companySkills).set({ key: `company/${f.companyId}/renamed-skill` })
      .where(eq(companySkills.id, f.skillId));
    await expect(companySkillService(db).deleteSkill(f.companyId, f.skillId)).rejects.toThrow("active or recovering run");
  });

  it("preserves exact legacy manifest pins", async () => {
    const f = await fixture();
    await f.resolve(f.versions[0]!.id);
    await legacyNativeRun(f.companyId, [{ key: f.key, versionId: f.versions[0]!.id }]);
    expect(await protectedVersions(db, f.companyId)).toEqual(new Set([f.versions[0]!.id]));
  });

  it.each(["companyId", "runId", "agentId", "issueId", "digest", "missing", "invalid_version", "invalid_pins", "legacy_adapter"])(
    "fails closed for unusable native selection evidence (%s)", async invalid => {
      const f = await fixture();
      await f.resolve(f.versions[0]!.id);
      const { run, execution } = await legacyNativeRun(f.companyId,
        invalid === "invalid_version" ? [{ key: f.key, versionId: "not-a-version" }] : []);
      if (["companyId", "runId", "agentId", "issueId"].includes(invalid)) Object.assign(execution.binding, { [invalid]: randomUUID() });
      if (invalid === "digest" && "runtimeContext" in execution) execution.runtimeContext.aggregateDigest = "f".repeat(64);
      await db.update(heartbeatRuns).set({
        runnerProfileJson: invalid === "missing" ? {} : { nativeExecutionInput: execution },
        ...(invalid === "invalid_pins" ? { contextSnapshot: { skillVersions: null } } : {}),
        ...(invalid === "legacy_adapter" ? { runtimeMode: "legacy" } : {}),
      }).where(eq(heartbeatRuns.id, run.id));
      expect(await protectedVersions(db, f.companyId)).toBeNull();
    },
  );

  it("protects a live run from deletion by another database client during consumption", async () => {
    const f = await fixture();
    const other = createDb(external ?? database!.connectionString);
    const run = await activeRun(f.companyId, null);
    try {
      await companySkillService(db).withRuntimeSkillEntries(f.companyId, {
        onlyKeys: new Set([f.key]), versionSelections: new Map([[f.key, f.versions[0]!.id]]),
      }, async ([entry]) => {
        const deletion = () => companySkillService(other).deleteSkill(f.companyId, f.skillId);
        await expect(deletion()).rejects.toThrow("active or recovering run");
        await db.update(heartbeatRuns).set({ contextSnapshot: { skillVersions: { [f.key]: entry!.versionId } } }).where(eq(heartbeatRuns.id, run.id));
        await expect(deletion()).rejects.toThrow("active or recovering run");
        expect(await fs.readFile(path.join(entry!.source, "SKILL.md"), "utf8")).toContain("Saved revision 1");
      });
      expect(await protectedVersions(other, f.companyId)).toEqual(new Set([f.versions[0]!.id]));
    } finally { await other.$client.end({ timeout: 1 }); }
  });

  it("leaves verified bytes available when a consumer fails", async () => {
    const f = await fixture();
    let source: string | undefined;
    await expect(companySkillService(db).withRuntimeSkillEntries(f.companyId, { onlyKeys: new Set([f.key]) }, ([entry]) => {
      source = entry!.source;
      throw new Error("Failed adapter");
    })).rejects.toThrow("Failed adapter");
    expect(await f.resolve(f.versions[1]!.id)).toMatchObject({ source });
  });

  it("keeps terminal run pins until native finalization has settled", async () => {
    const f = await fixture();
    await f.resolve(f.versions[0]!.id);
    const run = await activeRun(f.companyId, { skillVersions: { [f.key]: f.versions[0]!.id } });
    const [issue] = await db.insert(issues).values({ companyId: f.companyId, title: "Pending recovery" }).returning();
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: issue!.id, status: "failed", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: issue!.id, runId: run.id, phase: "terminal_failure" });
    expect(await protectedVersions(db, f.companyId)).toEqual(new Set([f.versions[0]!.id]));
    await db.update(nativeRunFinalizations).set({ phase: "committed" }).where(eq(nativeRunFinalizations.runId, run.id));
    expect(await protectedVersions(db, f.companyId)).toEqual(new Set());
  });

  it("shares an installed bundle across six concurrent readers during deletion", async () => {
    const f = await fixture();
    const service = companySkillService(db);
    const options = { onlyKeys: new Set([f.key]) };
    const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const paths = new Set<string>();
    let readers = 0;
    const read = () => service.withRuntimeSkillEntries(f.companyId, options, async ([entry]) => {
      expect(entry!.sourceStatus).toBe("available");
      paths.add(entry!.source);
      if (++readers === 6) ready.resolve();
      await release.promise;
      return fs.readFile(path.join(entry!.source, ".paperclip-repository/marker.bin"));
    });
    const consuming = Promise.all(Array.from({ length: 6 }, read));
    try {
      await Promise.race([ready.promise, consuming]);
      expect(paths.size).toBe(1);
      await service.deleteSkill(f.companyId, f.skillId);
      expect(await service.listRuntimeSkillEntries(f.companyId, options)).toEqual([]);
    } finally {
      release.resolve();
      expect(await consuming).toEqual(Array(6).fill(Buffer.from([0, 2, 255])));
    }
  });

  it("does not stall a different digest during same-company repair", async () => {
    const f = await fixture();
    const old = await f.resolve(f.versions[0]!.id);
    await removeRuntimeAssetTree(old.source);
    let repair: ReturnType<typeof f.resolve> | undefined;
    await withDirectoryPublicationLock(old.source, async () => {
      repair = f.resolve(f.versions[0]!.id);
      const current = await f.resolve(f.versions[1]!.id);
      expect(current.source).not.toBe(old.source);
      await expect(fs.stat(old.source)).rejects.toMatchObject({ code: "ENOENT" });
    });
    expect(await repair).toMatchObject({ source: old.source });
  });

  it("repairs corrupted bytes concurrently without moving a freshly repaired bundle", async () => {
    const f = await fixture();
    const entry = await f.resolve(f.versions[0]!.id);
    const file = path.join(entry.source, "SKILL.md");
    await fs.chmod(file, 0o600);
    await fs.writeFile(file, "corrupt");
    const repair = () => installSkillVersion(db, f.versions[0]!, undefined, "SKILL.md");
    const reads = await Promise.all([repair(), repair()]);
    expect(reads.map(row => row.rootPath)).toEqual([entry.source, entry.source]);
    const before = await fs.stat(file);
    await f.resolve(entry.versionId!);
    expect((await fs.stat(file)).ino).toBe(before.ino);
    expect(await fs.readFile(file, "utf8")).toContain("Saved revision 1");
  });

  it("repairs lost content without opening a database lock transaction", async () => {
    const f = await fixture();
    const entry = await f.resolve(f.versions[0]!.id);
    await removeRuntimeAssetTree(entry.source);
    const statements: string[] = [];
    const debug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => { statements.push(query); };
    try {
      expect(await f.resolve(entry.versionId!)).toMatchObject({ source: entry.source });
      expect(statements).not.toHaveLength(0);
      expect(statements.filter(query => /advisory|idle_in_transaction_session_timeout|^begin/i.test(query))).toEqual([]);
      expect(await fs.readFile(path.join(entry.source, "SKILL.md"), "utf8")).toContain("Saved revision 1");
    } finally { db.$client.options.debug = debug; }
  });

  it("allows board users to toggle skill source accessScope between company and projects and backfills accessSourceId", async () => {
    const [company] = await db.insert(companies).values({ name: "Scope Toggle Co", issuePrefix: `SC${randomUUID().slice(0, 4).toUpperCase()}` }).returning();
    const companyId = company!.id;
    const [skillProject] = await db.insert(projects).values({ companyId, name: "Skill Project", visibility: "open" }).returning();
    const [agentProject] = await db.insert(projects).values({ companyId, name: "Agent Project", visibility: "open" }).returning();
    const sourceId = randomUUID();
    await db.insert(companySkillSources).values({
      id: sourceId,
      companyId,
      repositoryUrl: "https://github.com/acme/skills",
      fullName: "acme/skills",
      trackingRef: "main",
      accessScope: "projects",
      enabled: true,
      automaticUpdates: false,
    });
    await db.insert(projectSkillSources).values({
      companyId,
      projectId: skillProject!.id,
      sourceId,
      repositoryUrl: "https://github.com/acme/skills",
      trackingRef: "main",
      active: true,
      status: "ready",
    });
    const skillId = randomUUID();
    await db.insert(companySkills).values({
      id: skillId,
      companyId,
      key: `github/acme/skills/shared-${skillId.slice(0, 6)}`,
      slug: `shared-${skillId.slice(0, 6)}`,
      name: "Shared Principle",
      markdown: "# Shared Principle",
      sourceType: "github",
      accessSourceId: null,
    });
    await db.insert(companySkillSourceEntries).values({
      companyId,
      sourceId,
      path: "shared/SKILL.md",
      name: "Shared Principle",
      skillId,
      selection: "selected",
      present: true,
    });
    const [lowTrustAgent] = await db.insert(agents).values({
      companyId,
      name: "Low-trust reader",
      adapterType: "codex_local",
      status: "idle",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustPreset: "low_trust_review",
          trustBoundary: { mode: "low_trust_review", companyId, projectIds: [agentProject!.id] },
        },
      },
    }).returning();
    const lowTrustActor: AuthorizationActor = { type: "agent", source: "agent_jwt", agentId: lowTrustAgent!.id, companyId };
    const ctx: SkillSourceContext = {
      actor: { type: "user", userId: "board-user" },
      setup: { userId: "board-user", localTrusted: true },
      authorize: async () => {},
      audit: async () => {},
      read: () => { throw new Error("unexpected GitHub read"); },
    };
    const svc = skillSourceService(db);
    const skills = companySkillService(db);

    // Agents cannot change accessScope.
    await expect(
      svc.settings(companyId, sourceId, { revision: 0, accessScope: "company" }, { ...ctx, actor: { type: "agent", agentId: lowTrustAgent!.id } }),
    ).rejects.toThrow(/Only a board user/);

    // Switch projects -> company.
    const asCompany = await svc.settings(companyId, sourceId, { revision: 0, accessScope: "company" }, ctx);
    expect(asCompany.accessScope).toBe("company");
    await withSkillActor(lowTrustActor, async () => {
      expect((await skills.getById(companyId, skillId))?.id).toBe(skillId);
    });

    // Switch company -> projects backfills accessSourceId so previously company-scoped skills are restricted too.
    const asProjects = await svc.settings(companyId, sourceId, { revision: asCompany.revision, accessScope: "projects" }, ctx);
    expect(asProjects.accessScope).toBe("projects");
    const [storedSkill] = await db.select({ accessSourceId: companySkills.accessSourceId }).from(companySkills).where(eq(companySkills.id, skillId));
    expect(storedSkill?.accessSourceId).toBe(sourceId);
    await withSkillActor(lowTrustActor, async () => {
      expect(await skills.getById(companyId, skillId)).toBeNull();
    });
  });

  it("grants active low-trust agent runs access to user-invoked skills across runtime selection and HTTP reads without leaking edits or finished runs", async () => {
    const [company] = await db.insert(companies).values({ name: "User Invoked Co", issuePrefix: `UI${randomUUID().slice(0, 4).toUpperCase()}` }).returning();
    const companyId = company!.id;
    const [privateProject] = await db.insert(projects).values({ companyId, name: "Private Skills", visibility: "private" }).returning();
    const [agentProject] = await db.insert(projects).values({ companyId, name: "Agent Scope", visibility: "open" }).returning();
    const sourceId = randomUUID();
    await db.insert(companySkillSources).values({
      id: sourceId,
      companyId,
      repositoryUrl: "https://github.com/acme/private-skills",
      fullName: "acme/private-skills",
      trackingRef: "main",
      accessScope: "projects",
      enabled: true,
      automaticUpdates: false,
    });
    await db.insert(projectSkillSources).values({
      companyId,
      projectId: privateProject!.id,
      sourceId,
      repositoryUrl: "https://github.com/acme/private-skills",
      trackingRef: "main",
      active: true,
      status: "ready",
    });
    const invokedSkillId = randomUUID();
    const siblingSkillId = randomUUID();
    const invokedKey = `github/acme/private/invoked-${invokedSkillId.slice(0, 6)}`;
    const siblingKey = `github/acme/private/sibling-${siblingSkillId.slice(0, 6)}`;
    await db.insert(companySkills).values([
      { id: invokedSkillId, companyId, key: invokedKey, slug: `invoked-${invokedSkillId.slice(0, 6)}`, name: "Invoked Skill", markdown: "# Invoked", sourceType: "github", accessSourceId: sourceId },
      { id: siblingSkillId, companyId, key: siblingKey, slug: `sibling-${siblingSkillId.slice(0, 6)}`, name: "Sibling Skill", markdown: "# Sibling", sourceType: "github", accessSourceId: sourceId },
    ]);

    const authorizedUserId = randomUUID();
    const unauthorizedUserId = randomUUID();
    await db.insert(authUsers).values([
      { id: authorizedUserId, name: "Authorized User", email: `${authorizedUserId}@example.test`, createdAt: new Date(), updatedAt: new Date() },
      { id: unauthorizedUserId, name: "Unauthorized User", email: `${unauthorizedUserId}@example.test`, createdAt: new Date(), updatedAt: new Date() },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: authorizedUserId, membershipRole: "member", status: "active" },
      { companyId, principalType: "user", principalId: unauthorizedUserId, membershipRole: "member", status: "active" },
    ]);
    await db.insert(projectAccessMembers).values({ companyId, projectId: privateProject!.id, subjectType: "user", subjectId: authorizedUserId });

    const [lowTrustAgent] = await db.insert(agents).values({
      companyId,
      name: "Low-trust invoked agent",
      adapterType: "codex_local",
      status: "idle",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustPreset: "low_trust_review",
          trustBoundary: { mode: "low_trust_review", companyId, projectIds: [agentProject!.id] },
        },
      },
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: lowTrustAgent!.id,
      status: "running",
      invocationSource: "assignment",
    }).returning();
    const activeJwtActor: AuthorizationActor = { type: "agent", source: "agent_jwt", agentId: lowTrustAgent!.id, runId: run!.id, companyId };

    // 1. Mutable issue description does NOT borrow createdByUserId's private-skill access.
    const [editedDescIssue] = await db.insert(issues).values({
      companyId,
      projectId: agentProject!.id,
      title: "Mutable description",
      description: `Injected [invoked](skill://${invokedSkillId})`,
      status: "todo",
      assigneeAgentId: lowTrustAgent!.id,
      createdByUserId: authorizedUserId,
    }).returning();
    await expect(resolveRunScopedMentionedSkills({ db, companyId, issueId: editedDescIssue!.id, actor: activeJwtActor })).rejects.toThrow(/referenced skill is unavailable/);

    // 2. Agent comment and unauthorized-user comment are rejected.
    const [unauthIssue] = await db.insert(issues).values({
      companyId,
      projectId: agentProject!.id,
      title: "Unauthorized mention",
      status: "todo",
      assigneeAgentId: lowTrustAgent!.id,
      createdByUserId: unauthorizedUserId,
    }).returning();
    await db.insert(issueComments).values([
      { companyId, issueId: unauthIssue!.id, authorType: "agent", authorAgentId: lowTrustAgent!.id, body: `Use [invoked](skill://${invokedSkillId})` },
      { companyId, issueId: unauthIssue!.id, authorType: "user", authorUserId: unauthorizedUserId, body: `Use [invoked](skill://${invokedSkillId})` },
    ]);
    await expect(resolveRunScopedMentionedSkills({ db, companyId, issueId: unauthIssue!.id, actor: activeJwtActor })).rejects.toThrow(/referenced skill is unavailable/);

    // 3. Immutable comment from authorized user grants run-scoped access across runtime selection and HTTP reads.
    const [authIssue] = await db.insert(issues).values({
      companyId,
      projectId: agentProject!.id,
      title: "Authorized mention",
      status: "todo",
      assigneeAgentId: lowTrustAgent!.id,
      createdByUserId: authorizedUserId,
    }).returning();
    await db.insert(issueComments).values({
      companyId,
      issueId: authIssue!.id,
      authorType: "user",
      authorUserId: authorizedUserId,
      body: `Please use [invoked](skill://${invokedSkillId}).`,
    });
    const resolved = await resolveRunScopedMentionedSkills({ db, companyId, issueId: authIssue!.id, actor: activeJwtActor });
    expect(resolved).toEqual({ skillKeys: [invokedKey], userAuthorizedSkillIds: [invokedSkillId] });

    await db.update(heartbeatRuns).set({ contextSnapshot: { userAuthorizedSkillIds: resolved.userAuthorizedSkillIds } }).where(eq(heartbeatRuns.id, run!.id));

    // Restart recovery re-preparing the same run still re-verifies and preserves the grant.
    const rePrepared = await resolveRunScopedMentionedSkills({ db, companyId, issueId: authIssue!.id, actor: activeJwtActor });
    expect(rePrepared).toEqual({ skillKeys: [invokedKey], userAuthorizedSkillIds: [invokedSkillId] });

    // Active agent_jwt run can read the invoked skill via getById AND readInstalledSkills, but not the sibling.
    await withSkillActor(activeJwtActor, async () => {
      expect((await companySkillService(db).getById(companyId, invokedSkillId))?.id).toBe(invokedSkillId);
      expect(await companySkillService(db).getById(companyId, siblingSkillId)).toBeNull();
      const installed = await readInstalledSkills(db, skillAccessService(db, activeJwtActor), companyId, { keys: new Set([invokedKey, siblingKey]) });
      expect(installed.map(row => row.skill.id)).toEqual([invokedSkillId]);
    });

    // agent_key spoofing x-paperclip-run-id cannot use the run's grant.
    const agentKeyActor: AuthorizationActor = { type: "agent", source: "agent_key", agentId: lowTrustAgent!.id, runId: run!.id, companyId };
    await withSkillActor(agentKeyActor, async () => {
      expect(await companySkillService(db).getById(companyId, invokedSkillId)).toBeNull();
    });

    // Finished run revokes the grant immediately.
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run!.id));
    await withSkillActor(activeJwtActor, async () => {
      expect(await companySkillService(db).getById(companyId, invokedSkillId)).toBeNull();
    });
  });
});

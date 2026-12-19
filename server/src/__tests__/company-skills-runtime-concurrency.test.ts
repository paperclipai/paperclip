import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, companySkills, companySkillSources, companySkillVersions, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  projectAccessMembers, projects, projectSkillSources } from "@paperclipai/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { PAPERCLIP_FEEDBACK_SKILL_KEYS, PAPERCLIP_OPERATIONAL_SKILL_KEY } from "@paperclipai/adapter-utils/server-utils";
import { companySkillService, ONBOARDING_FIRST_TASK_SKILL_KEY, PAPERCLIP_CORE_SKILL_KEYS } from "../services/company-skills.js";
import { writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { withSkillVersionCacheLock } from "../services/skill-version-cache.js";
import { readAssignedSkill } from "../services/native-runtime/runner-bridge-tools.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { skillPackageStore } from "../services/skill-package-store.js";
import { installSkillVersion, materializeSelectedSkills, publishSkillVersion } from "../services/native-runtime/runtime-context.js";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import { withSkillActor } from "../services/skill-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("concurrent runtime skill preparation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  const previousHome = process.env.PAPERCLIP_HOME;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("runtime-skill-concurrency-");
    db = createDb(database.connectionString);
    home = await fs.mkdtemp(path.join(os.tmpdir(), "runtime-skill-concurrency-"));
    process.env.PAPERCLIP_HOME = home;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
    if (home) await removeRuntimeAssetTree(home);
  });

  function observeTransactionStatements(observe: (query: { sql: string; params: unknown[] }) => void) {
    const transaction = db.transaction.bind(db);
    const dialect = new PgDialect();
    return vi.spyOn(db, "transaction").mockImplementation((action, config) => transaction(async tx => {
      const execute = tx.execute.bind(tx);
      const spy = vi.spyOn(tx, "execute").mockImplementation(query => {
        const result = execute(query);
        observe(typeof query === "string" ? { sql: query, params: [] } : dialect.sqlToQuery(query.getSQL()));
        return result;
      });
      try { return await action(tx); }
      finally { spy.mockRestore(); }
    }, config));
  }

  it("uses installed bundles across concurrent readers without rechecking company setup", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Concurrent skill readers", issuePrefix: `SC${companyId.slice(0, 6)}` });
    await companySkillService(db).syncBundledSkills(companyId);
    const select = vi.spyOn(db, "select");
    try {
      const selections = await Promise.all(Array.from({ length: 6 }, () => companySkillService(db).listRuntimeSkillEntries(companyId, {
        selectionConfig: { paperclipSkillSync: { desiredSkills: [] } }, includeLegacy: true, snapshotLatest: true,
      })));
      for (const entries of selections) {
        expect(entries.map(entry => entry.key).sort()).toEqual([PAPERCLIP_OPERATIONAL_SKILL_KEY, ...PAPERCLIP_FEEDBACK_SKILL_KEYS].sort());
        expect(entries.every(entry => entry.sourceStatus === "available" && entry.versionId)).toBe(true);
      }
      expect(select.mock.calls.filter(([fields]) => fields && Object.keys(fields).length === 1 && fields.id === companies.id)).toHaveLength(0);
      await companySkillService(db).listRuntimeSkillEntries(companyId, {
        selectionConfig: { paperclipSkillSync: { desiredSkills: [] } }, includeLegacy: true, snapshotLatest: true,
      });
      expect(select.mock.calls.filter(([fields]) => fields && Object.keys(fields).length === 1 && fields.id === companies.id)).toHaveLength(0);
    } finally { select.mockRestore(); }
  }, 30_000);

  it("isolates concurrent readers and rechecks revoked project access for pins", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Separate skill readers", issuePrefix: `SV${companyId.slice(0, 6)}` });
    const readers = await db.insert(agents).values(["Allowed", "Denied"].map(name => ({ companyId, name, adapterType: "codex_local" }))).returning();
    await db.insert(companyMemberships).values(readers.map(reader => ({ companyId, principalType: "agent", principalId: reader.id, membershipRole: "member" })));
    const [project] = await db.insert(projects).values({ companyId, name: "Private skill source", visibility: "private" }).returning();
    const [source] = await db.insert(companySkillSources).values({ companyId, repositoryUrl: "https://github.com/fixture/private-skills",
      fullName: "fixture/private-skills", trackingRef: "main", accessScope: "projects" }).returning();
    await db.insert(projectSkillSources).values({ companyId, projectId: project!.id, sourceId: source!.id,
      repositoryUrl: source!.repositoryUrl, trackingRef: "main", status: "ready" });
    await db.insert(projectAccessMembers).values({ companyId, projectId: project!.id, subjectType: "agent", subjectId: readers[0]!.id });
    const skill = await companySkillService(db).createLocalSkill(companyId, { name: "Private local skill" });
    await db.update(companySkills).set({ accessSourceId: source!.id }).where(eq(companySkills.id, skill.id));
    const read = (agentId: string) => withSkillActor({ type: "agent", companyId, agentId, source: "agent_jwt" },
      () => companySkillService(db).listRuntimeSkillEntries(companyId, { onlyKeys: new Set([skill.key]), snapshotLatest: true,
        versionSelections: new Map([[skill.key, skill.currentVersionId]]), publishVersion: publishSkillVersion }));
    const [allowed, denied] = await Promise.all(readers.map(reader => read(reader.id)));
    expect(allowed!.map(entry => entry.key)).toEqual([skill.key]);
    expect(allowed![0]!.sourceStatus).toBe("available");
    expect(denied).toEqual([]);
    await db.delete(projectAccessMembers).where(and(eq(projectAccessMembers.projectId, project!.id), eq(projectAccessMembers.subjectId, readers[0]!.id)));
    expect(await read(readers[0]!.id)).toEqual([]);
  });

  it.each(["commit", "rollback"] as const)("resolves first-agent skills while a competing installer will %s", async outcome => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "First-agent skill race", issuePrefix: `ST${companyId.slice(0, 6)}` });
    await companySkillService(db).syncBundledSkills(companyId);
    await db.delete(companySkills).where(eq(companySkills.companyId, companyId));
    const previousStorage = process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED;
    process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED = "false";
    const operation = new AsyncLocalStorage<"install" | "assign">();
    const installerReady = Promise.withResolvers<void>();
    const publicationAttempt = Promise.withResolvers<void>();
    const finishTransaction = Promise.withResolvers<void>();
    const rollback = new Error("Roll back the competing installation");
    let publicationAttempted = false;
    const transaction = observeTransactionStatements(query => {
      if (operation.getStore() === "assign" && query.sql.includes("pg_advisory_xact_lock")
        && query.params.includes(`${companyId}:agentmail`)) {
        publicationAttempted = true;
        publicationAttempt.resolve();
      }
    });
    const installation = operation.run("install", () => db.transaction(async tx => {
      await companySkillService(tx as unknown as typeof db).syncBundledSkills(companyId);
      installerReady.resolve();
      await finishTransaction.promise;
      if (outcome === "rollback") throw rollback;
    })).catch(error => {
      if (error !== rollback) throw error;
    });
    let assignment: Promise<unknown> | undefined;
    try {
      await installerReady.promise;
      const requested = [...PAPERCLIP_CORE_SKILL_KEYS, ONBOARDING_FIRST_TASK_SKILL_KEY];
      assignment = operation.run("assign", async () => {
        const service = companySkillService(db);
        await service.syncBundledSkills(companyId);
        return service.resolveRequestedSkillEntries(companyId, requested);
      })
        .then(value => ({ value }), error => ({ error }));
      await Promise.race([assignment, publicationAttempt.promise]);
      finishTransaction.resolve();
      await installation;
      expect(await assignment).toEqual({ value: {
        resolved: requested.map(key => ({ key, versionId: null })), unresolved: [],
      } });
      expect(publicationAttempted).toBe(true);
      const installed = await db.select({ key: companySkills.key }).from(companySkills).where(eq(companySkills.companyId, companyId));
      for (const key of requested) expect(installed.filter(skill => skill.key === key)).toHaveLength(1);
    } finally {
      finishTransaction.resolve();
      await Promise.allSettled([installation, assignment]);
      transaction.mockRestore();
      if (previousStorage === undefined) delete process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED;
      else process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED = previousStorage;
    }
  }, 30_000);

  it.each([false, true])("rechecks a missing release after its competing installer commits (corrupt=%s)", async corrupt => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Concurrent release setup", issuePrefix: `SR${companyId.slice(0, 6)}` });
    await companySkillService(db).syncBundledSkills(companyId);
    const initial = await companySkillService(db).listFull(companyId);
    const skill = initial.find(entry => entry.key === PAPERCLIP_OPERATIONAL_SKILL_KEY)!;
    const [release] = await db.select().from(companySkillVersions).where(and(
      eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.companySkillId, skill.id),
      isNotNull(companySkillVersions.releaseId))).limit(1);
    expect(release?.releaseId).toBeTruthy();
    await db.delete(companySkillVersions).where(eq(companySkillVersions.id, release!.id));
    const installerReady = Promise.withResolvers<void>();
    const finishTransaction = Promise.withResolvers<void>();
    const publicationAttempt = Promise.withResolvers<void>();
    let publicationAttempted = false;
    const debug = db.$client.options.debug;
    const installation = db.transaction(async tx => {
      await companySkillService(tx as unknown as typeof db).syncBundledSkills(companyId);
      if (corrupt) await tx.update(companySkillVersions).set({ fileInventory: [{
        path: "SKILL.md", kind: "skill", content: "Corrupted release snapshot",
      }] }).where(and(eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.releaseId, release!.releaseId!)));
      installerReady.resolve();
      await finishTransaction.promise;
    });
    let reading: Promise<{ value?: typeof initial; error?: unknown }> | undefined;
    try {
      await installerReady.promise;
      // Observe the SQL at the driver so both query-builder and raw locks count.
      db.$client.options.debug = (_connection, query, params) => {
        if (query.includes('from "company_skills"') && query.includes("for update") && params.includes(skill.id)) {
          publicationAttempted = true;
          publicationAttempt.resolve();
        }
      };
      reading = companySkillService(db).syncBundledSkills(companyId)
        .then(() => companySkillService(db).listFull(companyId))
        .then(value => ({ value }), error => ({ error }));
      await Promise.race([reading, publicationAttempt.promise]);
      finishTransaction.resolve();
      await installation;
      const result = await reading;
      if (corrupt) expect(result).toMatchObject({ error: {
        message: `Bundled skill release ${release!.releaseId} does not match its seeded snapshot.`,
      } });
      else {
        expect(result.error).toBeUndefined();
        expect(result.value?.map(entry => ({ key: entry.key, currentVersionId: entry.currentVersionId })))
          .toEqual(initial.map(entry => ({ key: entry.key, currentVersionId: entry.currentVersionId })));
      }
      expect(publicationAttempted).toBe(true);
      const versions = await db.select().from(companySkillVersions).where(and(
        eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.releaseId, release!.releaseId!)));
      expect(versions).toHaveLength(1);
      expect(versions[0]!.fileInventory).toEqual(corrupt
        ? [{ path: "SKILL.md", kind: "skill", content: "Corrupted release snapshot" }] : release!.fileInventory);
    } finally {
      finishTransaction.resolve();
      await Promise.allSettled([installation, reading]);
      db.$client.options.debug = debug;
    }
  }, 30_000);

  it("reuses pinned bundles across readers while eviction holds the company lock and repairs lost content", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Pinned skill readers", issuePrefix: `PR${companyId.slice(0, 6)}` });
    const service = companySkillService(db);
    const skill = await service.createLocalSkill(companyId, { name: "Portable", markdown: "# Before" });
    await service.updateFile(companyId, skill.id, "scripts/task.sh", "echo task", null, { executable: true });
    const { versionId } = await service.updateFile(companyId, skill.id, "references/guide.md", "Guide");
    const keys = new Set([skill.key]);
    if (!versionId) throw new Error("Missing committed version");
    const versionSelections = new Map([[skill.key, versionId]]);
    const config = writePaperclipSkillSyncPreference({}, [{ key: skill.key, versionId }]);
    const prepare = async () => {
      const entries = await service.listRuntimeSkillEntries(companyId, { onlyKeys: keys, snapshotLatest: true,
        versionSelections, publishVersion: publishSkillVersion });
      const [result] = await materializeSelectedSkills(config, entries, true);
      expect(result!.bundle.rootPath).toBe(entries[0]!.source);
      return result!.bundle;
    };
    const [cold, concurrent] = await Promise.all([prepare(), prepare()]);
    expect(cold).toEqual(concurrent);
    expect((await fs.stat(path.join(cold.rootPath, "scripts/task.sh"))).mode & 0o777).toBe(0o555);
    await service.updateFile(companyId, skill.id, "SKILL.md", "# After");
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = withSkillVersionCacheLock(db, companyId, async () => { held.resolve(); await release.promise; });
    await held.promise;
    const inspection = vi.spyOn(fs, "lstat");
    const spies = [vi.spyOn(fs, "readdir"), vi.spyOn(fs, "open"), vi.spyOn(fs, "writeFile"), vi.spyOn(fs, "mkdir"), vi.spyOn(fs, "copyFile")];
    let blocked = false;
    const timeout = setTimeout(() => { blocked = true; release.resolve(); }, 3000);
    try {
      expect(await Promise.all([prepare(), prepare()])).toEqual([cold, cold]);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(inspection.mock.calls.filter(([file]) => String(file).startsWith(cold.rootPath + path.sep))).toEqual([]);
      expect(blocked).toBe(false);
    } finally {
      inspection.mockRestore();
      for (const spy of spies) spy.mockRestore();
      clearTimeout(timeout);
      release.resolve();
      await holder;
    }
    await removeRuntimeAssetTree(cold.rootPath);
    expect(await prepare()).toEqual(cold);
    expect(await fs.readFile(path.join(cold.rootPath, "SKILL.md"), "utf8")).toBe("# Before");
    const guide = path.join(cold.rootPath, "references/guide.md");
    await fs.chmod(guide, 0o644);
    await fs.writeFile(guide, "Wrong");
    // Warm preparation trusts the installed directory. The actual read
    // validates the requested file and can restore only the admitted version.
    expect(await prepare()).toEqual(cold);
    const version = (await skillPackageStore(db).version(companyId, skill.id, versionId))!;
    const assigned = { key: skill.key, runtimeName: skill.slug, versionId, bundle: cold };
    const context = { ...nativeRuntimeContextFixture(), skills: [assigned] };
    const repair = vi.fn(async (_skill: unknown, relative: string) =>
      ({ ...assigned, bundle: await installSkillVersion(db, version, cold, relative) }));
    const read = () => readAssignedSkill(context, { skill: skill.key, path: "references/guide.md" }, repair);
    expect(await read()).toMatchObject({ text: "Guide" });
    expect(repair).toHaveBeenCalledOnce();
    expect(await fs.readFile(guide, "utf8")).toBe("Guide");
    await fs.chmod(path.dirname(guide), 0o755);
    await fs.unlink(guide);
    await fs.chmod(path.dirname(guide), 0o555);
    expect(await read()).toMatchObject({ text: "Guide" });
    expect(repair).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(path.join(cold.rootPath, "SKILL.md"), "utf8")).toBe("# Before");
  });

  it("materializes multiple versioned skills concurrently during runtime preparation", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Parallel skill materialization", issuePrefix: `PM${companyId.slice(0, 6)}` });
    const svc = companySkillService(db);
    const skillA = await svc.createLocalSkill(companyId, { name: "Parallel skill A" });
    const skillB = await svc.createLocalSkill(companyId, { name: "Parallel skill B" });
    // Clear any pre-materialized version directories so both skills must materialize.
    await fs.rm(path.join(home, "instances", "default", "skills", companyId, "__versions__"), { recursive: true, force: true });

    let inFlight = 0;
    let peakConcurrency = 0;
    const bothStarted = Promise.withResolvers<void>();
    const originalMkdir = fs.mkdir.bind(fs);
    const mkdirSpy = vi.spyOn(fs, "mkdir").mockImplementation(async (target, options) => {
      const targetStr = String(target);
      if (targetStr.includes(`__versions__${path.sep}`) && (targetStr.includes(skillA.id) || targetStr.includes(skillB.id))) {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        if (inFlight >= 2) bothStarted.resolve();
        // Yield briefly to allow the sibling skill to enter materialization concurrently.
        await Promise.race([bothStarted.promise, new Promise<void>(resolve => setTimeout(resolve, 150))]);
        try {
          return await originalMkdir(target, options);
        } finally {
          inFlight -= 1;
        }
      }
      return originalMkdir(target, options);
    });
    try {
      const entries = await svc.listRuntimeSkillEntries(companyId, {
        onlyKeys: new Set([skillA.key, skillB.key]),
        snapshotLatest: true,
      });
      expect(entries.map(entry => entry.key)).toEqual([skillA.key, skillB.key].sort());
      expect(entries.every(entry => entry.sourceStatus === "available")).toBe(true);
      expect(peakConcurrency).toBeGreaterThanOrEqual(2);
    } finally {
      mkdirSpy.mockRestore();
    }
  }, 30_000);
});

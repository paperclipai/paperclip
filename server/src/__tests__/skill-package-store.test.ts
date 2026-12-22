import { withDirectoryPublicationLock } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { describeSkillVersion, installSkillVersion } from "../services/native-runtime/runtime-context.js";
import { removeRuntimeAssetTree, runtimeAssetPaths } from "../services/native-runtime/runtime-asset-retention.js";
import { skillPackageRuntime } from "../services/skill-package-runtime.js";
import { skillPackageWork } from "../services/skill-package-work.js";
import * as packageCache from "../services/skill-package-cache.js";
import * as recovery from "../services/skill-package-recovery.js";
import type { GitHubRead } from "../services/github-skill-source.js";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { getEventListeners } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companySkills, companySkillVersions, companySkillRepositorySnapshots as snapshots,
  skillPackageDeletions, createDb, withDedicatedDbConnection } from "@paperclipai/db";
import * as dbModule from "@paperclipai/db";
import type { CompanySkill, CompanySkillVersionFileInventoryEntry } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import * as storageModule from "../storage/index.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { withS3FailureDiagnostics } from "../storage/s3-failure.js";
import { isStorageUnavailableError } from "../storage/storage-unavailable.js";
import { companySkillService } from "../services/company-skills.js";
import {
  createPackageIoQueue,
  createVersionFileLruCache,
  flushPendingSkillPackageCacheTrims,
  shutdownSkillPackageCacheTrims,
  SKILL_PACKAGE_CACHE_TRIM_CONCURRENCY,
  SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY,
  SKILL_PACKAGE_COLD_RESPONSE_MAX_BYTES,
  SKILL_PACKAGE_INVENTORY_IO_CONCURRENCY,
  SKILL_PACKAGE_STORAGE_IO_CONCURRENCY,
  SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES,
  skillPackageStore,
  skillPackagePaths,
  skillPackageStorageIoDepth,
  withPackageIo,
  withSkillPackageReadScope,
} from "../services/skill-package-store.js";
import { skillPackageMaintenance } from "../services/skill-package-maintenance.js";
import { skillPackageManifest, validateSkillPackageManifest, writeSkillPackageArchive, extractSkillPackageArchive,
  verifySkillPackageDirectory } from "../services/skill-package-files.js";
import { skillFileBytes, skillSnapshotHash } from "../services/skill-snapshot.js";
import { readCustomerSuccessResource } from "../services/customer-success-inspection.js";
import { REPOSITORY_CONTENT_DIR, repositorySkillWrapper, repositorySkillProjection } from "../services/skill-repository-package.js";

function toSkill(row: typeof companySkills.$inferSelect): CompanySkill {
  return { ...row, sourceType: row.sourceType as CompanySkill["sourceType"], trustLevel: row.trustLevel as CompanySkill["trustLevel"],
    compatibility: row.compatibility as CompanySkill["compatibility"], fileInventory: row.fileInventory.map(entry => ({ path: String(entry.path), kind: entry.kind as CompanySkill["fileInventory"][number]["kind"] })) };
}

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("external skill packages", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let storage: storageModule.StorageService;
  const previousHome = process.env.PAPERCLIP_HOME;
  const files: CompanySkillVersionFileInventoryEntry[] = [
    { path: "skills/one/SKILL.md", kind: "skill", content: "---\nname: one\ndescription: Test one\n---\nUse ../../shared/run.sh\n" },
    { path: "skills/two/SKILL.md", kind: "skill", content: "---\nname: two\ndescription: Test two\n---\nUse ../../shared/run.sh\n" },
    { path: "shared/run.sh", kind: "script", content: "#!/bin/sh\necho original\n", executable: true },
    { path: "assets/binary", kind: "reference", content: Buffer.from([0, 255, 7]).toString("base64"), encoding: "base64" },
    { path: "assets/base64-text", kind: "reference", content: Buffer.from("text encoded explicitly").toString("base64"), encoding: "base64" },
  ];
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("skill-packages-");
    db = createDb(database.connectionString, { maxConnections: 1 });
    home = await fs.mkdtemp(path.join(os.tmpdir(), "skill-packages-"));
    process.env.PAPERCLIP_HOME = home;
    storage = createStorageService(createLocalDiskStorageProvider(path.join(home, "objects")));
  });
  afterEach(async () => {
    await flushPendingSkillPackageCacheTrims(db);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await flushPendingSkillPackageCacheTrims();
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (home) await removeRuntimeAssetTree(home);
  });
  async function company() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: "Package test", issuePrefix: `P${id.slice(0, 6)}` });
    return id;
  }
  async function fixture(recoverable = false, contents = files) {
    const companyId = await company();
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
    const store = skillPackageStore(db, storage);
    const recipe = recoverable ? { version: 1 as const, sourceId: randomUUID(), repositoryId: "123", repositoryUrl: "https://github.com/acme/skills",
      commitSha: "a".repeat(40), skillPath: null, manifest: skillPackageManifest(contents) } : undefined;
    const id = await store.prepare(companyId, contents, false, undefined, recipe);
    const skills: { skill: CompanySkill; version: typeof companySkillVersions.$inferSelect }[] = [];
    for (const name of ["one", "two"]) {
      const [skill] = await db.insert(companySkills).values({ companyId, key: `company/${companyId}/${name}`, slug: name,
        name, markdown: files.find(file => file.path === `skills/${name}/SKILL.md`)!.content, sourceType: "github",
        metadata: { skillSourceId: randomUUID(), snapshotHash: "saved" } }).returning();
      const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 1,
        repositorySnapshotId: id, repositorySkillPath: `skills/${name}/SKILL.md`, packageSnapshotId: id, migrationAt: null,
        packageFileMap: [{ path: "SKILL.md", kind: "skill", sourcePath: `skills/${name}/SKILL.md` }] }).returning();
      await db.update(companySkills).set({ currentVersionId: version!.id }).where(eq(companySkills.id, skill!.id));
      skills.push({ skill: toSkill(skill!), version: version! });
    }
    const service = companySkillService(db);
    const resolve = () => service.listRuntimeSkillEntries(companyId, { onlyKeys: new Set(skills.map(({ skill }) => skill.key)) });
    return { companyId, id, store, skills, service, resolve };
  }

  it("queues historical versions one page at a time and resumes at the next ID", async () => {
    const { companyId, skills } = await fixture();
    const { id: _id, ...version } = skills[0]!.version;
    await db.insert(companySkillVersions).values([2, 3, 4].map(revisionNumber => ({ ...version, revisionNumber })));
    const worker = skillPackageWork(db, storage);
    const register = vi.fn<Parameters<typeof worker.start>[0]["register"]>();
    worker.start({ register });
    const task = register.mock.calls[0]![1];
    const read = () => db.select().from(companySkillVersions).where(eq(companySkillVersions.companyId, companyId))
      .orderBy(companySkillVersions.id);
    const signal = new AbortController().signal;
    await task.run(signal);
    const first = await read();
    expect(first.slice(0, 4).every(row => row.repositoryWrapper != null)).toBe(true);
    expect(first[4]).toMatchObject({ migrationAt: null, repositoryWrapper: null });
    expect(task.nextRunAt!()).not.toBeNull();
    await task.run(signal);
    expect((await read()).every(row => row.repositoryWrapper != null && row.migrationAt == null)).toBe(true);
  });

  it("runs linked versions and pins without inspecting changed local files or creating execution snapshots", async () => {
    const companyId = await company();
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
    const directory = path.join(home, `linked-${companyId}`);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "SKILL.md"), "# Linked");
    await fs.writeFile(path.join(directory, "support.txt"), "unchanged support");
    const [skill] = await db.insert(companySkills).values({ companyId, key: "linked", slug: "linked", name: "Linked",
      markdown: "# Linked", sourceType: "local_path", sourceLocator: directory,
      fileInventory: [{ path: "SKILL.md", kind: "skill" }, { path: "support.txt", kind: "other" }] }).returning();
    const service = companySkillService(db);
    const inventory: CompanySkillVersionFileInventoryEntry[] = [
      { path: "SKILL.md", kind: "skill", content: "# Linked" },
      { path: "support.txt", kind: "other", content: "unchanged support" },
      { path: "scripts/run.sh", kind: "script", content: "#!/bin/sh\nexit 0\n", executable: true },
    ];
    const version = await service.createVersion(companyId, skill!.id, {}, null, { fileInventory: inventory });
    await fs.writeFile(path.join(directory, "support.txt"), "changed outside Paperclip");
    const probes = [vi.spyOn(fs, "readFile"), vi.spyOn(fs, "readdir"), vi.spyOn(fs, "stat"), vi.spyOn(fs, "lstat"), vi.spyOn(fs, "realpath")];
    const selection = { onlyKeys: new Set([skill!.key]) };
    for (const options of [selection, { ...selection, versionSelections: new Map([[skill!.key, version.id]]) }]) {
      const [runtime] = await service.listRuntimeSkillEntries(companyId, options);
      expect(runtime).toMatchObject({ versionId: version.id, sourceStatus: "available" });
      expect(await fs.readFile(path.join(runtime!.source, "support.txt"), "utf8")).toBe("unchanged support");
      expect((await fs.stat(path.join(runtime!.source, "scripts/run.sh"))).mode & 0o111).toBeTruthy();
    }
    expect(await service.listReadOnlyRuntimeSkillEntries(companyId)).toMatchObject([{ versionId: version.id }]);
    await db.update(companySkills).set({ metadata: { missingSource: { reason: "local_source_missing", sourcePath: directory } } })
      .where(eq(companySkills.id, skill!.id));
    expect(await service.listReadOnlyRuntimeSkillEntries(companyId)).toMatchObject([{ sourceStatus: "missing" }]);
    expect(await service.listRuntimeSkillEntries(companyId, selection)).toMatchObject([{ sourceStatus: "missing" }]);
    const selectVersions = vi.fn(async () => new Set([skill!.key]));
    expect(await service.listRuntimeSkillEntries(companyId, { ...selection, selectVersions })).toEqual([]);
    expect(selectVersions).toHaveBeenCalledWith([]);
    const versionSelections = new Map([[skill!.key, version.id]]);
    const [pinned] = await service.listRuntimeSkillEntries(companyId, { ...selection, selectVersions, versionSelections });
    expect(pinned).toMatchObject({ sourceStatus: "available", versionId: version.id });
    expect(await fs.readFile(path.join(pinned!.source, "support.txt"), "utf8")).toBe("unchanged support");
    for (const probe of probes) expect(probe.mock.calls.filter(([file]) => String(file).startsWith(directory))).toEqual([]);
    expect(await service.listVersions(companyId, skill!.id)).toHaveLength(1);
  });

  it("orders skill and package locks consistently with an edit's dedicated upload connection", async () => {
    const f = await fixture();
    const skill = f.skills[0]!.skill;
    const options = { skill, fileInventory: files, packageSnapshotId: f.id };
    let waitingOnSkill!: () => void;
    const waiting = new Promise<void>(resolve => { waitingOnSkill = resolve; });
    const debug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => {
      if (query.includes('from "company_skills"') && query.includes('for update')) waitingOnSkill();
    };
    let saving: Promise<unknown> | undefined;
    try {
      await withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
        // updateFile owns this lock before its package is prepared separately.
        await tx.select({ id: companySkills.id }).from(companySkills).where(eq(companySkills.id, skill.id)).for("update");
        saving = f.service.createVersion(f.companyId, skill.id, {}, null, options);
        await waiting;
        await withDedicatedDbConnection(db, async upload => {
          // A regression fails promptly and releases the outer lock instead of
          // leaving a hidden cross-connection wait cycle hanging the suite.
          await upload.execute(sql`set statement_timeout = '3s'`);
          expect(await skillPackageStore(upload, storage).prepare(f.companyId, files)).toBe(f.id);
        });
        await f.service.createVersion(f.companyId, skill.id, {}, null, { ...options, database: tx });
      }));
      await saving;
      expect(await f.service.listVersions(f.companyId, skill.id)).toHaveLength(3);
    } finally { db.$client.options.debug = debug; await saving; }
  }, 15_000);

  it("follows a package published between version metadata and summary reads", async () => {
    const companyId = await company();
    const [skill] = await db.insert(companySkills).values({ companyId, key: "summary", slug: "summary", name: "Summary", markdown: files[0]!.content }).returning();
    const [stale] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 1, fileInventory: files }).returning();
    await skillPackageMaintenance(db, storage).migrateVersions({ id: stale!.id, apply: true, clearLegacy: true });
    expect(await skillPackageStore(db, storage).versionInventory(stale!)).toEqual(files.map(({ path, kind }) => ({ path, kind })));
  });

  it("prepares a repository fork before its publication transaction with a one-connection pool", async () => {
    const f = await fixture();
    let publishing = false;
    const read = storage.getObject.bind(storage);
    vi.spyOn(storage, "getObject").mockImplementation((...args) => {
      expect(publishing, "Package acquisition must finish before publication takes database locks").toBe(false);
      return read(...args);
    });
    const fork = await f.service.createLocalSkill(f.companyId,
      { name: "Idempotent fork", slug: "idempotent-fork", forkedFromSkillId: f.skills[0]!.skill.id }, null, {
        beforeLock: async () => { publishing = true; },
        afterPublish: async (tx, skill, version) => {
          expect((await tx.select().from(companySkillVersions).where(eq(companySkillVersions.id, version.id)))[0])
            .toMatchObject({ companySkillId: skill.id });
        },
      });
    publishing = false;
    const saved = await f.service.getVersion(f.companyId, fork.id, fork.currentVersionId!);
    expect(saved!.fileInventory).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ".paperclip-repository/shared/run.sh", content: files[2]!.content }),
    ]));
  }, 15_000);

  it("publishes a fork and agent reassignment atomically with a one-connection pool", async () => {
    const f = await fixture();
    const original = f.skills[0]!.skill;
    const [agent] = await db.insert(agents).values({ companyId: f.companyId, name: "Fork user", adapterType: "codex_local",
      adapterConfig: { paperclipSkillSync: { desiredSkills: [{ key: original.key }] } } }).returning();
    await expect(f.service.forkSkill(f.companyId, original.id, { slug: "atomic-fork", reassignAgentIds: [agent!.id] }, null,
      { afterPublish: async () => { throw new Error("audit rollback"); } })).rejects.toThrow("audit rollback");
    expect(await f.service.getByKey(f.companyId, `company/${f.companyId}/atomic-fork`)).toBeNull();
    expect((await db.select().from(agents).where(eq(agents.id, agent!.id)))[0]!.adapterConfig).toEqual(agent!.adapterConfig);
    const fork = await f.service.forkSkill(f.companyId, original.id, { slug: "atomic-fork", reassignAgentIds: [agent!.id] });
    expect(fork.reassignments).toEqual([{ agentId: agent!.id, previousSkillKey: original.key, nextSkillKey: fork.skill.key }]);
  });

  it("lists version metadata without reading archives, while inspection reads the requested historical bytes", async () => {
    const f = await fixture();
    const { skill, version } = f.skills[0]!;
    await db.update(companySkills).set({ markdown: "New current markdown" }).where(eq(companySkills.id, skill.id));
    const read = vi.spyOn(storage, "getObject");
    const history = await f.service.listVersions(f.companyId, skill.id);
    expect(history[0]!.fileInventory).toEqual([{ path: "SKILL.md", kind: "skill" }]);
    expect(read.mock.calls.filter(call => call[1].endsWith("files.tar.gz"))).toHaveLength(0);
    await db.update(companySkillVersions).set({ packageFileMap: [
      ...version.packageFileMap!, { path: "run.sh", kind: "script", sourcePath: "shared/run.sh" },
    ] }).where(eq(companySkillVersions.id, version.id));
    const script = await readCustomerSuccessResource(db, storage, {
      operation: "skills.file", companyId: f.companyId, resourceId: skill.id, versionId: version.id, path: "run.sh",
    }) as { content: string };
    expect(Buffer.from(script.content, "base64").toString()).toBe(files[2]!.content);
    const result = await readCustomerSuccessResource(db, storage, {
      operation: "skills.file", companyId: f.companyId, resourceId: skill.id, versionId: version.id, path: "SKILL.md",
    }) as { content: string };
    expect(Buffer.from(result.content, "base64").toString()).toBe(files[0]!.content);
    const missing = await readCustomerSuccessResource(db, storage, {
      operation: "skills.file", companyId: f.companyId, resourceId: skill.id, versionId: version.id, path: "not-saved.md",
    });
    expect(missing).toEqual({ available: false, reason: "skill_file_not_snapshotted" });
  });

  it("does not block a warm turn behind a paused archive read for retention", async () => {
    const f = await fixture();
    await f.resolve();
    await fs.rm(skillPackagePaths(f.companyId, f.id).directory, { recursive: true, force: true });
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const original = storage.getObject.bind(storage);
    vi.spyOn(storage, "getObject").mockImplementation(async (companyId, key, options) => {
      if (key.endsWith("files.tar.gz")) { entered(); await blocked; }
      return original(companyId, key, options);
    });
    const cleanup = f.store.verifyDurable(f.companyId, f.id);
    try {
      await reading;
      const warm = await f.resolve();
      expect(warm.map(entry => entry.sourceStatus)).toEqual(["available", "available"]);
    } finally { release(); await cleanup; }
    expect(await fs.stat(skillPackagePaths(f.companyId, f.id).directory).catch(() => null)).toBeNull();
  }, 15_000);

  it("skips an in-flight publication without waiting on its row or the warm preparation lock", async () => {
    const f = await fixture(true);
    await db.update(companySkills).set({ currentVersionId: null }).where(eq(companySkills.companyId, f.companyId));
    await db.update(snapshots).set({ createdAt: new Date(0), maintenanceAt: new Date(0) }).where(eq(snapshots.id, f.id));
    let retirementStarted!: () => void;
    const waiting = new Promise<void>(resolve => { retirementStarted = resolve; });
    const debug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => {
      if (query.includes('company_skill_repository_snapshots') && query.includes('for update')) retirementStarted();
    };
    let sweep: Promise<void> | undefined;
    try {
      await withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
        await tx.select({ id: snapshots.id }).from(snapshots).where(eq(snapshots.id, f.id)).for("update");
        await tx.update(companySkills).set({ currentVersionId: f.skills[0]!.version.id }).where(eq(companySkills.id, f.skills[0]!.skill.id));
        sweep = skillPackageWork(db, storage).tick(new AbortController().signal);
        await waiting;
        await sweep;
      }));
      await sweep;
      expect((await f.store.descriptor(f.companyId, f.id)).storage).not.toBeNull();
    } finally { db.$client.options.debug = debug; await sweep; }
  }, 15_000);

  it("refuses to publish a package retired before the publication row lock", async () => {
    const f = await fixture(true);
    await db.update(companySkills).set({ currentVersionId: null }).where(eq(companySkills.companyId, f.companyId));
    await db.update(snapshots).set({ storage: null }).where(eq(snapshots.id, f.id));
    await expect(f.service.createVersion(f.companyId, f.skills[0]!.skill.id, {}, null, {
      skill: f.skills[0]!.skill, fileInventory: files,
      packageSnapshotId: f.id, repositorySnapshotId: f.id, repositorySkillPath: files[0]!.path,
    })).rejects.toThrow(/changed during publication/);
    const [skill] = await db.select().from(companySkills).where(eq(companySkills.id, f.skills[0]!.skill.id));
    expect(skill!.currentVersionId).toBeNull();
  });

  it("converts a legacy fork with the scanner's deepest accepted repository path", async () => {
    const companyId = await company();
    const deep = [...Array(63).fill("d"), "SKILL.md"].join("/");
    const projected = repositorySkillProjection([{ ...files[0]!, path: deep }], deep);
    const [skill] = await db.insert(companySkills).values({ companyId, key: "deep", slug: "deep", name: "Deep", markdown: projected[0]!.content }).returning();
    const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 1, fileInventory: projected }).returning();
    await skillPackageMaintenance(db, storage).migrateVersions({ id: version!.id, apply: true, clearLegacy: true });
    const [saved] = await db.select().from(companySkillVersions).where(eq(companySkillVersions.id, version!.id));
    expect(saved!.migrationAt).toBeNull();
    expect(await skillPackageStore(db, storage).versionFiles(saved!)).toEqual(projected);
  });

  it("backfills distinct entrypoints from one pinned archive without changing the installed files", async () => {
    const contents = [...files, { path: "skills/one/agents/openai.yaml", kind: "other" as const,
      content: "interface: {}\n", executable: true }];
    const { companyId, id, skills, store } = await fixture(false, contents);
    const runtime = skillPackageRuntime(db);
    const maintenance = skillPackageMaintenance(db, storage);
    const existing = await Promise.all(skills.map(({ version }) => runtime.prepare(version)));
    expect((await maintenance.migrateVersions({ companyId, apply: true })).migrated).toBe(2);
    expect((await maintenance.migrateVersions({ companyId, apply: true })).inspected).toBe(0);
    for (const [index, { version }] of skills.entries()) {
      const current = (await store.version(companyId, version.companySkillId, version.id))!;
      const original = await describeSkillVersion(db, version);
      expect(current).toMatchObject({ ...version, repositoryWrapper: expect.stringContaining(version.repositorySkillPath!),
        runtimeReceipt: { packageId: id, archive: true, digest: original.digest, manifestDigest: original.manifestDigest,
          fileCount: original.fileCount, totalBytes: original.totalBytes } });
      expect(current.runtimeReceipt?.policy).toBe(index === 0 ? "skills/one/agents/openai.yaml" : undefined);
      expect(await describeSkillVersion(db, current)).toEqual(original);
      const prepared = await runtime.prepare(current);
      expect(prepared.files).toEqual(existing[index]!.files);
      const directory = await fs.mkdtemp(path.join(home, "installed-"));
      await prepared.populate(directory);
      expect(await verifySkillPackageDirectory(directory, existing[index]!.files)).toBe(true);
      expect(current.packageSnapshotId).toBe(id);
      const expected = repositorySkillProjection(contents, version.repositorySkillPath!);
      expect(await verifySkillPackageDirectory(directory, skillPackageManifest(expected).files)).toBe(true);
    }
    // The shared archive can be installed in a fresh home without ever
    // materializing its original tree in the package cache.
    process.env.PAPERCLIP_HOME = await fs.mkdtemp(path.join(home, "cold-"));
    try {
      const versions = await Promise.all(skills.map(({ version }) => store.version(companyId, version.companySkillId, version.id)));
      const reads = vi.spyOn(storage, "getObject");
      const installs = await withSkillPackageReadScope(db, () => Promise.all(versions.map(async saved => {
        const install = await runtime.prepare(saved!);
        const root = await fs.mkdtemp(path.join(home, "runtime-"));
        await install.populate(root);
        expect(await verifySkillPackageDirectory(root, install.files)).toBe(true);
        return fs.readFile(path.join(root, "SKILL.md"), "utf8");
      })));
      expect(installs[0]).not.toEqual(installs[1]);
      expect(reads.mock.calls.filter(([, key]) => key.endsWith("files.tar.gz"))).toHaveLength(1);
      await expect(fs.stat(skillPackagePaths(companyId, id).directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { process.env.PAPERCLIP_HOME = home; }
  });

  it("does not clear a missing version as migrated or substitute the current head", async () => {
    const { companyId, skills } = await fixture();
    const [lost] = await db.insert(companySkillVersions).values({
      companyId, companySkillId: skills[0]!.version.companySkillId, revisionNumber: 2, fileInventory: [],
    }).returning();
    await expect(skillPackageMaintenance(db, storage).migrateVersions({ id: lost!.id, apply: true, clearLegacy: true }))
      .rejects.toThrow(/missing.*content/i);
    expect(await skillPackageStore(db, storage).version(companyId, lost!.companySkillId, lost!.id)).toMatchObject({
      migrationAt: lost!.migrationAt, packageSnapshotId: null,
    });
  });

  it("retries interrupted release conversion without replacing the pinned inventory", async () => {
    const { companyId, skills, store } = await fixture();
    const files = [{ path: "SKILL.md", kind: "skill" as const, content: "# Historical release" }];
    const [version] = await db.insert(companySkillVersions).values({
      companyId, companySkillId: skills[0]!.version.companySkillId, fileInventory: files,
      revisionNumber: 3, label: "Pinned label", releaseId: "old", migrationAt: null,
    }).returning();
    const migration = skillPackageMaintenance(db, storage);
    const request = { id: version!.id, apply: true, clearLegacy: true };
    vi.spyOn(storage, "putFile").mockRejectedValueOnce(new Error("interrupted"));
    await expect(migration.migrateVersions(request)).rejects.toThrow("interrupted");
    expect(await store.versionFiles(version!)).toEqual(files);
    expect((await migration.migrateVersions(request)).migrated).toBe(1);
    expect((await migration.migrateVersions(request)).inspected).toBe(0);
    const [saved] = await db.select().from(companySkillVersions).where(eq(companySkillVersions.id, version!.id));
    expect(saved).toMatchObject({ ...version, packageSnapshotId: expect.any(String), packageFileMap: expect.any(Array), runtimeReceipt: expect.objectContaining({ archive: true }) });
    expect(await store.versionFiles(saved!)).toEqual(files);
  });

  it("automatically converts legacy rows, clears verified payloads and preserves version identities", async () => {
    const companyId = await company();
    const [snapshot] = await db.insert(snapshots).values({ companyId, migrationAt: new Date(0), contentHash: skillSnapshotHash(files), fileInventory: files }).returning();
    const [skill] = await db.insert(companySkills).values({ companyId, key: "legacy", slug: "legacy", name: "Legacy", markdown: files[0]!.content }).returning();
    const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 7, migrationAt: new Date(0),
      repositorySnapshotId: snapshot!.id, repositorySkillPath: files[0]!.path,
      fileInventory: [{ ...files[0]!, path: "SKILL.md" }] }).returning();
    const work = skillPackageWork(db, storage);
    await work.tick(new AbortController().signal);
    const [saved] = await db.select().from(snapshots).where(eq(snapshots.id, snapshot!.id));
    const [converted] = await db.select().from(companySkillVersions).where(eq(companySkillVersions.id, version!.id));
    expect(saved!.fileInventory).toEqual([]);
    expect(saved!.migrationAt).toBeNull();
    expect(saved!.storage).not.toBeNull();
    expect(converted!.fileInventory).toEqual([]);
    expect(converted!.migrationAt).toBeNull();
    expect(converted!.packageSnapshotId).toBe(snapshot!.id);
    expect(converted!.revisionNumber).toBe(7);
    expect(await skillPackageStore(db, storage).versionFiles(converted!)).toEqual([{ ...files[0]!, path: "SKILL.md" }]);
  });

  it.each(["file", "folder"] as const)("keeps committed %s contents when the replacement package upload fails", async target => {
    const companyId = await company();
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
    const service = companySkillService(db);
    const skill = await service.createLocalSkill(companyId, { name: "Delete rollback", slug: "delete-rollback", markdown: "# Keep the skill\n" });
    const binary = Buffer.from([0, 255, 7, 128]);
    await service.updateFile(companyId, skill.id, "bundle/probe.sh", "#!/bin/sh\nprintf kept\n", null, { executable: true });
    await service.updateFile(companyId, skill.id, "bundle/nested/data.bin", binary.toString("base64"), null, { encoding: "base64" });
    await service.updateFile(companyId, skill.id, "keep.txt", "Unrelated file\n");
    const [before] = await db.select().from(companySkills).where(eq(companySkills.id, skill.id));
    const versionsBefore = await db.select({ id: companySkillVersions.id }).from(companySkillVersions)
      .where(eq(companySkillVersions.companySkillId, skill.id));
    const input = { path: target === "file" ? "bundle/probe.sh" : "bundle", target };
    const upload = vi.spyOn(storage, "putFile").mockRejectedValue(new Error("Object storage unavailable"));
    try {
      await expect(service.deleteFile(companyId, skill.id, input)).rejects.toThrow("Object storage unavailable");
      expect(upload).toHaveBeenCalled();
    } finally { upload.mockRestore(); }
    expect(await service.readFile(companyId, skill.id, "bundle/probe.sh"))
      .toMatchObject({ content: "#!/bin/sh\nprintf kept\n", executable: true });
    expect(await service.readFile(companyId, skill.id, "bundle/nested/data.bin"))
      .toMatchObject({ content: binary.toString("base64"), encoding: "base64" });
    const [after] = await db.select().from(companySkills).where(eq(companySkills.id, skill.id));
    expect(after).toEqual(before);
    expect(await db.select({ id: companySkillVersions.id }).from(companySkillVersions)
      .where(eq(companySkillVersions.companySkillId, skill.id))).toEqual(versionsBefore);
    // Failed uploads keep a durable claim for reconciliation. Simulate its
    // expiry before retrying the same package with recovered storage.
    await db.update(snapshots).set({ upload: sql`jsonb_set(${snapshots.upload}, '{expiresAt}', to_jsonb(${new Date(0).toISOString()}::text))` })
      .where(and(eq(snapshots.companyId, companyId), sql`${snapshots.upload} is not null`));
    const deleted = await service.deleteFile(companyId, skill.id, input);
    expect(deleted.deletedPaths).toContain("bundle/probe.sh");
    await expect(service.readFile(companyId, skill.id, "bundle/probe.sh")).rejects.toMatchObject({ status: 404 });
    if (target === "folder") await expect(service.readFile(companyId, skill.id, "bundle/nested/data.bin")).rejects.toMatchObject({ status: 404 });
    expect(await service.readFile(companyId, skill.id, "keep.txt")).toMatchObject({ content: "Unrelated file\n" });
    expect((await service.getVersion(companyId, skill.id, before!.currentVersionId!))!.fileInventory)
      .toEqual(expect.arrayContaining([expect.objectContaining({ path: "bundle/probe.sh", executable: true })]));
  });

  it.each(["committed", "rolled_back", "newer_edit", "unavailable"] as const)("reconciles a lost deletion commit reply when %s", async outcome => {
    const companyId = await company();
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
    const service = companySkillService(db);
    const skill = await service.createLocalSkill(companyId, { name: "Commit reply", slug: "commit-reply", markdown: "# Keep\n" });
    await service.updateFile(companyId, skill.id, "notes.txt", "Original notes\n");
    await service.updateFile(companyId, skill.id, "keep.txt", "Keep\n");
    const before = (await service.getById(companyId, skill.id))!;
    let deletionFinished = false;
    const ambiguousDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "transaction") return async (callback: (tx: any) => Promise<any>, ...options: any[]) => {
          if (deletionFinished && outcome === "unavailable") throw new Error("Database unavailable");
          const result = await target.transaction(async tx => {
            const value = await callback(tx);
            if (value?.skill?.id === skill.id && value?.version) {
              deletionFinished = true;
              if (outcome === "rolled_back") throw new Error("Lost commit reply");
            }
            return value;
          }, ...options);
          if (result?.skill?.id !== skill.id || !result?.version) return result;
          if (outcome === "newer_edit") await service.updateFile(companyId, skill.id, "notes.txt", "Newer edit\n");
          throw new Error("Lost commit reply");
        };
        return Reflect.get(target, property, receiver);
      },
    });
    await expect(companySkillService(ambiguousDb, { packageDb: db }).deleteFile(companyId, skill.id,
      { path: "notes.txt", target: "file", expectedVersionId: before.currentVersionId })).rejects.toThrow("Lost commit reply");
    expect(deletionFinished).toBe(true);
    const [saved] = await db.select().from(companySkills).where(eq(companySkills.id, skill.id));
    if (outcome === "rolled_back") {
      expect(saved!.currentVersionId).toBe(before.currentVersionId);
      expect(await service.readFile(companyId, skill.id, "notes.txt")).toMatchObject({ content: "Original notes\n" });
      await expect(service.deleteFile(companyId, skill.id, { path: "notes.txt", target: "file", expectedVersionId: before.currentVersionId }))
        .resolves.toMatchObject({ deletedPaths: ["notes.txt"] });
    } else {
      expect(saved!.currentVersionId).not.toBe(before.currentVersionId);
      if (outcome === "newer_edit") expect(await service.readFile(companyId, skill.id, "notes.txt"))
        .toMatchObject({ content: "Newer edit\n" });
      else await expect(service.readFile(companyId, skill.id, "notes.txt")).rejects.toMatchObject({ status: 404 });
      await expect(service.deleteFile(companyId, skill.id, { path: "notes.txt", target: "file", expectedVersionId: before.currentVersionId }))
        .rejects.toMatchObject({ status: 409 });
    }
    expect((await service.getVersion(companyId, skill.id, before.currentVersionId!))!.fileInventory)
      .toEqual(expect.arrayContaining([expect.objectContaining({ path: "notes.txt", content: "Original notes\n" })]));

  });

  it("expires an unused Git package and reacquires its exact bytes without a migration command", async () => {
    const f = await fixture(true);
    const recipe = { version: 1 as const, sourceId: randomUUID(), repositoryId: "123", repositoryUrl: "https://github.com/acme/skills",
      commitSha: "a".repeat(40), skillPath: null, manifest: skillPackageManifest(files) };
    await f.store.prepare(f.companyId, files, true, undefined, recipe);
    await f.store.files(f.companyId, f.id);
    await db.update(snapshots).set({ createdAt: new Date(Date.now() - 40 * 86_400_000), maintenanceAt: new Date(0), migrationAt: null }).where(eq(snapshots.id, f.id));
    // Current versions stay pinned even after their cache age expires.
    await skillPackageWork(db, storage).tick(new AbortController().signal);
    expect((await f.store.descriptor(f.companyId, f.id)).storage).not.toBeNull();
    for (const { skill } of f.skills) await db.update(companySkills).set({ currentVersionId: null }).where(eq(companySkills.id, skill.id));
    await db.update(snapshots).set({ maintenanceAt: new Date(0) }).where(eq(snapshots.id, f.id));
    await skillPackageWork(db, storage).tick(new AbortController().signal);
    expect((await f.store.descriptor(f.companyId, f.id)).storage).toBeNull();
    expect(await fs.stat(skillPackagePaths(f.companyId, f.id).directory).catch(() => null)).toBeNull();
    const version = f.skills[0]!.version;
    await db.update(companySkillVersions).set({ runtimeReceipt: null, migrationAt: new Date(0),
      repositoryWrapper: repositorySkillWrapper(version.repositorySkillPath!, files[0]) }).where(eq(companySkillVersions.id, version.id));
    const migration = skillPackageMaintenance(db, storage);
    const job = { companyId: f.companyId, id: version.id, apply: true, clearLegacy: true };
    expect((await migration.migrateVersions(job)).migrated).toBe(1);
    expect((await migration.migrateVersions(job)).inspected).toBe(0);
    expect((await f.store.version(f.companyId, version.companySkillId, version.id))?.runtimeReceipt?.packageId).toBe(f.id);
    expect((await f.store.descriptor(f.companyId, f.id)).storage).toBeNull();
    const entries = recipe.manifest.files.map((file, i) => ({ path: file.path, mode: file.executable ? "100755" : "100644", type: "blob", size: file.size, sha: String(i).repeat(40) }));
    const read = Object.assign(vi.fn(async () => ({ id: 123 })), { openSnapshot: vi.fn(async () => ({ commitSha: recipe.commitSha, entries,
      readBlob: async (entry: typeof entries[number]) => skillFileBytes(files[entries.indexOf(entry)]!), release: async () => {} })) }) as unknown as GitHubRead;
    const authorization = vi.spyOn(recovery, "skillPackageRecoveryReader").mockResolvedValue(read);
    expect(await f.store.files(f.companyId, f.id)).toEqual(files);
    expect(read.openSnapshot).toHaveBeenCalledOnce();
    await f.store.files(f.companyId, f.id);
    expect(authorization).toHaveBeenCalledOnce();
    await fs.rm(skillPackagePaths(f.companyId, f.id).directory, { recursive: true });
    authorization.mockRejectedValue(new Error("grant revoked"));
    await expect(f.store.files(f.companyId, f.id)).rejects.toThrow("grant revoked");
    await expect(f.store.files(f.companyId, f.id)).rejects.toThrow("backoff");
    expect(authorization).toHaveBeenCalledTimes(2);
  });

  it("recovers missing archive and manifest objects while a published receipt still exists", async () => {
    const companyId = await company();
    const store = skillPackageStore(db, storage);
    const recipe = { version: 1 as const, sourceId: randomUUID(), repositoryId: "123", repositoryUrl: "https://github.com/acme/skills",
      commitSha: "a".repeat(40), skillPath: null, manifest: skillPackageManifest(files) };
    const id = await store.prepare(companyId, files, true, undefined, recipe);
    const receipt = (await store.descriptor(companyId, id)).storage!;
    await storage.deleteObject(companyId, receipt.archiveKey);
    await storage.deleteObject(companyId, receipt.manifestKey);
    await expect(recovery.skillPackageRecoveryReader(db, companyId, recipe)).rejects.toThrow("Reconnect its original repository");
    const entries = recipe.manifest.files.map((file, i) => ({ path: file.path, mode: file.executable ? "100755" : "100644", type: "blob", size: file.size, sha: String(i).repeat(40) }));
    const read = Object.assign(vi.fn(async () => ({ id: 123 })), { openSnapshot: vi.fn(async () => ({ commitSha: recipe.commitSha, entries,
      readBlob: async (entry: typeof entries[number]) => skillFileBytes(files[entries.indexOf(entry)]!), release: async () => {} })) }) as unknown as GitHubRead;
    vi.spyOn(recovery, "skillPackageRecoveryReader").mockResolvedValue(read);
    // PostgreSQL JSONB has reordered recipe object keys; its canonical bytes must
    // still agree with the original externally written manifest checksum.
    expect(await store.files(companyId, id)).toEqual(files);
    expect(read.openSnapshot).toHaveBeenCalledOnce();
  });

  it("retains referenced historical bytes without an exact Git recipe", async () => {
    const f = await fixture();
    for (const { skill } of f.skills) await db.update(companySkills).set({ currentVersionId: null }).where(eq(companySkills.id, skill.id));
    await db.update(snapshots).set({ createdAt: new Date(0), migrationAt: null, maintenanceAt: new Date(0) }).where(eq(snapshots.id, f.id));
    await skillPackageWork(db, storage).tick(new AbortController().signal);
    expect((await f.store.descriptor(f.companyId, f.id)).storage).not.toBeNull();
    expect(await f.store.files(f.companyId, f.id)).toEqual(files);
  });

  it("retains authored history when a Git import shares its package and later loses access", async () => {
    const f = await fixture();
    const [authored] = await db.insert(companySkillVersions).values({ companyId: f.companyId, companySkillId: f.skills[0]!.skill.id,
      revisionNumber: 2, packageSnapshotId: f.id, migrationAt: null }).returning();
    const recipe = { version: 1 as const, sourceId: randomUUID(), repositoryId: "123", repositoryUrl: "https://github.com/acme/skills",
      commitSha: "a".repeat(40), skillPath: null, manifest: skillPackageManifest(files) };
    expect(await f.store.prepare(f.companyId, files, true, undefined, recipe)).toBe(f.id);
    for (const { skill } of f.skills) await db.update(companySkills).set({ currentVersionId: null }).where(eq(companySkills.id, skill.id));
    await db.update(snapshots).set({ createdAt: new Date(0), migrationAt: null, maintenanceAt: new Date(0) }).where(eq(snapshots.id, f.id));
    await skillPackageWork(db, storage).tick(new AbortController().signal);
    expect((await f.store.descriptor(f.companyId, f.id)).storage).not.toBeNull();
    await fs.rm(skillPackagePaths(f.companyId, f.id).directory, { recursive: true, force: true });
    const upstream = vi.spyOn(recovery, "skillPackageRecoveryReader").mockRejectedValue(new Error("grant revoked"));
    expect(await f.store.versionFiles(authored!)).toEqual(files);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("keeps authored durability when it joins an in-flight Git package upload", async () => {
    const companyId = await company();
    const store = skillPackageStore(db, storage);
    const recipe = { version: 1 as const, sourceId: randomUUID(), repositoryId: "123", repositoryUrl: "https://github.com/acme/skills",
      commitSha: "a".repeat(40), skillPath: null, manifest: skillPackageManifest(files) };
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const uploading = new Promise<void>(resolve => { entered = resolve; });
    const put = storage.putFile.bind(storage);
    vi.spyOn(storage, "putFile").mockImplementationOnce(async input => { entered(); await blocked; return put(input); });
    const git = store.prepare(companyId, files, true, undefined, recipe);
    await uploading;
    const authored = store.prepare(companyId, files);
    release();
    const ids = await Promise.all([git, authored]);
    expect(ids[0]).toBe(ids[1]);
    expect((await store.descriptor(companyId, ids[0]!)).storage?.durable).toBe(true);
    expect(await db.select().from(skillPackageDeletions).where(eq(skillPackageDeletions.companyId, companyId))).toEqual([]);
  });

  it("preserves version kinds and encodings when identical package bytes are deduplicated", async () => {
    const companyId = await company();
    const original: CompanySkillVersionFileInventoryEntry[] = [{ path: "SKILL.md", kind: "skill", content: files[0]!.content },
      { path: "helper", kind: "other", content: "#!/bin/sh\necho same\n" }];
    const changed: CompanySkillVersionFileInventoryEntry[] = [original[0]!, { ...original[1]!, kind: "script", encoding: "base64",
      content: Buffer.from(original[1]!.content).toString("base64") }];
    const store = skillPackageStore(db, storage);
    const packageId = await store.prepare(companyId, original);
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
    const [skill] = await db.insert(companySkills).values({ companyId, key: "metadata", slug: "metadata", name: "Metadata", markdown: original[0]!.content }).returning();
    const service = companySkillService(db);
    const saved = await service.createVersion(companyId, skill!.id, {}, null, { skill: toSkill(skill!), fileInventory: changed });
    expect((await service.getVersion(companyId, skill!.id, saved.id))!.fileInventory).toEqual(changed);
    const [legacy] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 2, fileInventory: changed }).returning();
    await skillPackageMaintenance(db, storage).migrateVersions({ id: legacy!.id, apply: true, clearLegacy: true });
    const [converted] = await db.select().from(companySkillVersions).where(eq(companySkillVersions.id, legacy!.id));
    expect(converted!.packageSnapshotId).toBe(packageId);
    expect(converted!.fileInventory).toEqual([]);
    expect(await store.versionFiles(converted!)).toEqual(changed);
  });

  it("does not delete an orphan whose expired upload was reclaimed after selection", async () => {
    const companyId = await company();
    const upload = { token: randomUUID(), provider: "local_disk" as const, archiveKey: `${companyId}/old/archive`, manifestKey: `${companyId}/old/manifest`, expiresAt: new Date(0).toISOString() };
    const [row] = await db.insert(snapshots).values({ companyId, contentHash: skillSnapshotHash(files), createdAt: new Date(0), upload }).returning();
    const renewed = { ...upload, token: randomUUID(), expiresAt: new Date(Date.now() + 600_000).toISOString() };
    let unlock!: () => void, locked!: () => void, waiting!: () => void;
    const release = new Promise<void>(resolve => { unlock = resolve; });
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    const deleting = new Promise<void>(resolve => { waiting = resolve; });
    const renewal = withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
      await tx.select().from(snapshots).where(eq(snapshots.id, row!.id)).for("update");
      await tx.update(snapshots).set({ upload: renewed }).where(eq(snapshots.id, row!.id));
      locked(); await release;
    }));
    await acquired;
    const debug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => {
      if (query.includes('from "company_skill_repository_snapshots"') && query.includes("for update")) waiting();
    };
    try {
      const collection = skillPackageMaintenance(db, storage).collectOrphans({ companyId, apply: true });
      await deleting; unlock(); await renewal;
      expect((await collection).removed).toBe(0);
    } finally { unlock(); db.$client.options.debug = debug; }
    const [saved] = await db.select().from(snapshots).where(eq(snapshots.id, row!.id));
    expect(saved!.upload).toEqual(renewed);
  });

  it("keeps a partial package private and ignores an obsolete runtime receipt", async () => {
    const { companyId, id, skills } = await fixture();
    const row = skills[0]!.version;
    await db.update(companySkillVersions).set({ repositorySnapshotId: null, repositorySkillPath: null })
      .where(eq(companySkillVersions.id, row.id));
    const maintenance = skillPackageMaintenance(db, storage);
    const reads = vi.spyOn(storage, "getObject");
    await maintenance.migrateVersions({ companyId, id: row.id, apply: true });
    expect(reads.mock.calls.filter(call => call[1].endsWith("files.tar.gz"))).toHaveLength(0);
    const { runtimeSkillColumns, currentSkillPackage, currentSkillVersion } = await import("../modules/skills/index.js");
    const select = async () => (await db.select(runtimeSkillColumns).from(companySkills)
      .leftJoin(companySkillVersions, currentSkillVersion).leftJoin(snapshots, currentSkillPackage)
      .where(eq(companySkills.id, row.companySkillId)))[0]!.version!;
    const projected = await select();
    expect(projected.runtimeReceipt).toMatchObject({ archive: false, packageId: id, fileCount: 1 });
    expect(projected.packageFileMap).toEqual(row.packageFileMap);
    await db.update(companySkillVersions).set({ runtimeReceipt: { ...projected.runtimeReceipt!, archive: true,
      manifestSha256: "0".repeat(64) } }).where(eq(companySkillVersions.id, row.id));
    const outdated = await select();
    expect(outdated.runtimeReceipt).toBeNull();
    expect(outdated.packageFileMap).toEqual(row.packageFileMap);
    expect(await describeSkillVersion(db, outdated)).toEqual(await describeSkillVersion(db, projected));
  });

  it("installs distinct repository entrypoints directly from a shared archive and projects only mapped files", async () => {
    const { companyId, id, skills } = await fixture();
    const versions = skills.map(({ version }, i) => ({ ...version,
      repositoryWrapper: repositorySkillWrapper(version.repositorySkillPath!, files[i]) }));
    const mapped = { ...versions[0]!, repositorySnapshotId: null, repositorySkillPath: null, repositoryWrapper: null };
    const read = vi.spyOn(storage, "getObject");
    const descriptions = await Promise.all([...versions, mapped].map(version => describeSkillVersion(db, version)));
    const archives = () => read.mock.calls.filter(call => call[1].endsWith("files.tar.gz"));
    expect(archives()).toHaveLength(0);
    expect(new Set(descriptions.map(asset => asset.digest)).size).toBe(3);
    const copy = vi.spyOn(fs, "copyFile");
    try {
      await withSkillPackageReadScope(db, () => Promise.all([...versions, mapped, versions[0]!].map(async (version, index) => {
        const asset = await installSkillVersion(db, version);
        expect(asset).toEqual(descriptions[index % 3]);
        expect(await fs.readFile(path.join(asset.rootPath, "SKILL.md"), "utf8")).toBe(version.repositoryWrapper ?? files[0]!.content);
        if (!version.repositorySnapshotId) expect(await fs.readdir(asset.rootPath)).toEqual(["SKILL.md"]);
        else {
          const executable = path.join(asset.rootPath, REPOSITORY_CONTENT_DIR, "shared/run.sh");
          expect((await fs.stat(executable)).mode & 0o777).toBe(0o555);
          expect(await fs.readFile(executable, "utf8")).toBe(files[2]!.content);
        }
      })));
      expect(archives()).toHaveLength(1);
      expect(copy).not.toHaveBeenCalled();
      await expect(fs.stat(skillPackagePaths(companyId, id).directory)).rejects.toMatchObject({ code: "ENOENT" });
      read.mockClear();
      await expect(installSkillVersion(db, mapped)).resolves.toEqual(descriptions[2]);
      expect(archives()).toHaveLength(0);
    } finally {
      for (const asset of descriptions) {
        await removeRuntimeAssetTree(asset.rootPath);
        await fs.rm(runtimeAssetPaths(asset.digest).manifest, { force: true });
      }
    }
  });

  it("shares verified archive bytes only while readers hold them and rejects corruption before consumption", async () => {
    const { companyId, id, store } = await fixture();
    const consume = vi.fn();
    await expect(store.withArchive(await company(), id, consume)).rejects.toThrow("unavailable");
    const read = vi.spyOn(storage, "getObject");
    const file = await withSkillPackageReadScope(db, async () => {
      const archive = await store.withArchive(companyId, id, async path => path);
      await expect(store.withArchive(companyId, id, async peer => {
        expect(peer).toBe(archive);
        throw new Error("reader interrupted");
      })).rejects.toThrow("reader interrupted");
      expect((await fs.stat(archive)).size).toBeGreaterThan(0);
      return archive;
    });
    expect(read).toHaveBeenCalledTimes(1);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.truncate(path.join(home, "objects", (await store.descriptor(companyId, id)).storage!.archiveKey), 20);
    await expect(store.withArchive(companyId, id, consume)).rejects.toThrow("checksum mismatch");
    expect(consume).not.toHaveBeenCalled();
  });

  it("restores one shared archive, then prepares a warm turn without object reads or SQL file bodies", async () => {
    const f = await fixture();
    const read = vi.spyOn(storage, "getObject");
    const cold = await f.resolve();
    expect(cold.map(entry => entry.sourceStatus)).toEqual(["available", "available"]);
    expect(read.mock.calls.filter(call => call[1].endsWith("files.tar.gz"))).toHaveLength(1);
    expect(read.mock.calls.filter(call => call[1].endsWith("manifest.json"))).toHaveLength(1);
    const [row] = await db.select().from(snapshots).where(eq(snapshots.id, f.id));
    expect(row!.fileInventory).toEqual([]);
    const sql: string[] = [];
    const oldDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => { sql.push(query); };
    read.mockClear();
    try { expect(await f.resolve()).toEqual(cold); }
    finally { db.$client.options.debug = oldDebug; }
    expect(read).not.toHaveBeenCalled();
    expect(sql.length).toBeLessThanOrEqual(6);
    for (const query of sql.filter(query => /from "company_skill_(repository_snapshots|versions)"/.test(query))) {
      // Bundled release validation returns only a DB-side digest.
      if (!query.includes("encode(sha256(")) expect(query).not.toMatch(/"file_inventory"/);
    }
    expect((await f.service.getVersion(f.companyId, f.skills[0]!.skill.id, f.skills[0]!.version.id))!.fileInventory)
      .toEqual([{ path: "SKILL.md", kind: "skill", content: files[0]!.content }]);
    const restored = await f.store.files(f.companyId, f.id);
    expect(restored.map(skillFileBytes)).toEqual(files.map(skillFileBytes));
    await expect(f.store.files(await company(), f.id)).rejects.toThrow("unavailable");
  });

  it("repairs a same-size cached edit and restores old versions without upstream access", async () => {
    const f = await fixture();
    const entries = await f.resolve();
    const target = path.join(entries[0]!.source, ".paperclip-repository/shared/run.sh");
    const stat = await fs.stat(target);
    await fs.chmod(target, 0o755);
    await fs.writeFile(target, "#!/bin/sh\necho modified\n");
    await fs.utimes(target, stat.atime, stat.mtime);
    const read = vi.spyOn(storage, "getObject");
    const selected = f.skills.find(item => item.version.id === entries[0]!.versionId)!;
    await installSkillVersion(db, selected.version, undefined, ".paperclip-repository/shared/run.sh");
    expect(await fs.readFile(target, "utf8")).toBe(files[2]!.content);
    expect(read).not.toHaveBeenCalled();
    const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    for (const entry of entries) await removeRuntimeAssetTree(entry.source);
    await fs.rm(skillPackagePaths(f.companyId, f.id).directory, { recursive: true });
    expect((await f.resolve()).every(entry => entry.sourceStatus === "available")).toBe(true);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses cache eviction when durable objects are missing, even after an earlier verification", async () => {
    const f = await fixture();
    await f.resolve();
    expect(await f.store.verifyDurable(f.companyId, f.id)).toBe(true);
    const receipt = (await f.store.descriptor(f.companyId, f.id)).storage!;
    await storage.deleteObject(f.companyId, receipt.archiveKey);
    await expect(f.store.verifyDurable(f.companyId, f.id)).rejects.toThrow();
    // Existing local verified files remain usable while storage is unavailable.
    expect((await f.resolve()).every(entry => entry.sourceStatus === "available")).toBe(true);
  });

  it("reads verified cached versions offline while independently checking durable bytes and rejecting corrupt files", async () => {
    const f = await fixture();
    await f.store.files(f.companyId, f.id);
    const read = vi.spyOn(storage, "getObject").mockRejectedValue(new Error("storage offline"));
    const saved = f.skills[0]!;
    expect((await f.service.getVersion(f.companyId, saved.skill.id, saved.version.id))!.fileInventory)
      .toEqual([{ path: "SKILL.md", kind: "skill", content: files[0]!.content }]);
    expect(await f.store.versionFiles({ ...saved.version, packageFileMap: null })).toEqual(files);
    expect(read).not.toHaveBeenCalled();
    await expect(f.store.verifyDurable(f.companyId, f.id)).rejects.toThrow("storage offline");
    const target = path.join(skillPackagePaths(f.companyId, f.id).directory, files[0]!.path);
    await fs.chmod(target, 0o600);
    await fs.writeFile(target, "x".repeat(Buffer.byteLength(files[0]!.content)));
    await expect(f.store.versionFiles(saved.version)).rejects.toThrow("storage offline");
  });

  it("coalesces cold version reads and retains the verified package for subsequent reads", async () => {
    const f = await fixture();
    await f.resolve();
    const root = skillPackagePaths(f.companyId, f.id).directory;
    await fs.rm(root, { recursive: true });
    const read = vi.spyOn(storage, "getObject");
    const saved = f.skills[0]!;
    const get = () => f.service.getVersion(f.companyId, saved.skill.id, saved.version.id);
    const [first, second, third] = await Promise.all([get(), get(), get()]);
    expect(first!.fileInventory).toEqual([{ path: "SKILL.md", kind: "skill", content: files[0]!.content }]);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(await get()).toEqual(first);
    expect(await f.store.readVersionFile(saved.version, "SKILL.md")).toMatchObject({ content: files[0]!.content });
    expect(read.mock.calls.filter(call => call[1].endsWith("files.tar.gz"))).toHaveLength(1);
    expect(await verifySkillPackageDirectory(root, skillPackageManifest(files).files)).toBe(true);
  });

  it("shares one cold archive download across distinct skills even when cache publication is busy", async () => {
    const f = await fixture();
    const root = skillPackagePaths(f.companyId, f.id).directory;
    const read = vi.spyOn(storage, "getObject");
    await packageCache.withActiveSkillPackage(root, async () => {
      const [first, second] = await Promise.all([
        f.store.readVersionFile(f.skills[0]!.version, "SKILL.md"),
        f.store.readVersionFile(f.skills[1]!.version, "SKILL.md"),
      ]);
      expect(first).toMatchObject({ content: files[0]!.content });
      expect(second).toMatchObject({ content: files[1]!.content });
    });
    expect(read.mock.calls.filter(call => call[1].endsWith("files.tar.gz"))).toHaveLength(1);
  });

  it("shares a cold package fill with an in-flight transaction on a one-connection pool without deadlocking", async () => {
    const f = await fixture();
    const root = skillPackagePaths(f.companyId, f.id).directory;
    let calls = 0;
    let secondCheck!: () => void;
    const readyToEnterFill = new Promise<void>(resolve => { secondCheck = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const lstat = fs.lstat.bind(fs);
    const stat = vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      if (String(args[0]) === root && ++calls === 2) {
        secondCheck();
        await blocked;
      }
      return lstat(...args);
    });
    const read = vi.spyOn(storage, "getObject");
    const outside = f.store.readVersionFile(f.skills[0]!.version, "SKILL.md");
    try {
      await readyToEnterFill;
      await db.transaction(async tx => {
        await tx.execute(sql`select 1`);
        release();
        const cancellation = new AbortController();
        const timer = setTimeout(() => cancellation.abort(new Error("Same-package cold read deadlocked the pool")), 2_000);
        try {
          const inner = await skillPackageStore(tx as unknown as typeof db, storage, db)
            .versionFiles(f.skills[1]!.version, true, cancellation.signal);
          expect(inner).toEqual([{ path: "SKILL.md", kind: "skill", content: files[1]!.content }]);
        } finally {
          clearTimeout(timer);
        }
      });
      expect(await outside).toMatchObject({ content: files[0]!.content });
      expect(read.mock.calls.filter(call => call[1].endsWith("files.tar.gz"))).toHaveLength(1);
    } finally {
      release();
      stat.mockRestore();
      await outside.catch(() => undefined);
    }
  });

  it("honors caller cancellation during a shared cold fill without aborting a peer reader", async () => {
    const f = await fixture();
    const receipt = (await f.store.descriptor(f.companyId, f.id)).storage!;
    const originalGet = storage.getObject.bind(storage);
    let enteredDownload!: () => void;
    const downloadStarted = new Promise<void>(resolve => { enteredDownload = resolve; });
    let releaseDownload!: () => void;
    const downloadBlocked = new Promise<void>(resolve => { releaseDownload = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (...args) => {
      if (args[1] === receipt.archiveKey) {
        enteredDownload();
        await downloadBlocked;
      }
      return originalGet(...args);
    });
    const cancellation = new AbortController();
    const cancelled = f.store.versionFiles(f.skills[0]!.version, true, cancellation.signal).catch(error => error);
    await downloadStarted;
    // The manifest is now cached. Wait for the peer's subscription to the
    // blocked archive fill before cancelling the owner. A lone owner waits
    // for cleanup, which cannot finish until this test releases the download.
    const observer = new AbortController();
    const peer = f.store.versionFiles(f.skills[1]!.version, true, observer.signal);
    try {
      await vi.waitFor(() => expect(getEventListeners(observer.signal, "abort")).not.toHaveLength(0));
      cancellation.abort(new Error("Caller cancelled during cold fill"));
      expect((await cancelled).message).toBe("Caller cancelled during cold fill");
      releaseDownload();
      expect(await peer).toEqual([{ path: "SKILL.md", kind: "skill", content: files[1]!.content }]);
    } finally {
      releaseDownload();
      await Promise.allSettled([cancelled, peer]);
    }
  });

  it("recovers joined cold readers when the published cache directory is evicted before they read", async () => {
    const f = await fixture();
    const root = skillPackagePaths(f.companyId, f.id).directory;
    vi.spyOn(packageCache, "trimSkillPackageCache").mockImplementationOnce(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });
    const [first, second] = await Promise.all([
      f.store.readVersionFile(f.skills[0]!.version, "SKILL.md"),
      f.store.readVersionFile(f.skills[1]!.version, "SKILL.md"),
    ]);
    expect(first).toMatchObject({ content: files[0]!.content });
    expect(second).toMatchObject({ content: files[1]!.content });
  });

  it("shares a cold manifest while allowing one caller to cancel without aborting another", async () => {
    const f = await fixture();
    const get = storage.getObject.bind(storage);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let storageSignal: AbortSignal | undefined;
    const read = vi.spyOn(storage, "getObject").mockImplementation(async (...args) => {
      storageSignal = args[2]?.signal;
      entered();
      await blocked;
      return get(...args);
    });
    const cancellation = new AbortController();
    const first = f.store.manifest(f.companyId, f.id, cancellation.signal).catch(error => error);
    await started;
    const second = f.store.manifest(f.companyId, f.id);
    try {
      // The shared one-slot pool places this query after the second descriptor.
      await db.select({ id: snapshots.id }).from(snapshots).where(eq(snapshots.id, f.id));
      cancellation.abort(new Error("Caller stopped"));
      expect((await first).message).toBe("Caller stopped");
      expect(storageSignal?.aborted).toBe(false);
      release();
      expect(await second).toEqual(skillPackageManifest(files));
      expect(read).toHaveBeenCalledOnce();
    } finally { release(); await Promise.allSettled([first, second]); }
  });

  it("keeps older package readers and their cleanup separate during an upgrade", async () => {
    const f = await fixture();
    const paths = skillPackagePaths(f.companyId, f.id);
    const legacy = path.join(home, "instances", process.env.PAPERCLIP_INSTANCE_ID ?? "default", "skills", f.companyId, "__packages__", f.id);
    await fs.mkdir(legacy, { recursive: true });
    const marker = path.join(legacy, "held-by-old-reader");
    await fs.writeFile(marker, "held");
    await f.store.withPackage(f.companyId, f.id, async root => {
      expect(root).toBe(paths.directory);
      expect(await fs.readFile(marker, "utf8")).toBe("held");
      await fs.rm(legacy, { recursive: true });
      expect(await fs.readFile(path.join(root, files[0]!.path), "utf8")).toBe(files[0]!.content);
    });
  });

  it("skips a busy trim candidate and preserves it when verification is cancelled", async () => {
    const f = await fixture();
    await f.resolve();
    const { directory, parent } = skillPackagePaths(f.companyId, f.id);
    const later = new Date(Date.now() + 60_000);
    for (let i = 0; i < 9; i++) {
      const other = path.join(parent, randomUUID());
      await fs.mkdir(other);
      await fs.utimes(other, later, later);
    }
    const trim = (verify: () => Promise<boolean>, signal?: AbortSignal) =>
      packageCache.trimSkillPackageCache(db, f.companyId, path.join(parent, "latest"), verify, signal);
    const verified = vi.fn(async () => true);
    await withDirectoryPublicationLock(directory, async () => {
      const deadline = AbortSignal.timeout(1500);
      await Promise.race([trim(verified), new Promise((_, reject) =>
        deadline.addEventListener("abort", () => reject(new Error("Trim waited on an active publisher")), { once: true }))]);
    });
    expect(verified).toHaveBeenCalledOnce();
    const controller = new AbortController();
    await trim(async () => { controller.abort(); return true; }, controller.signal);
    expect(controller.signal.aborted).toBe(true);
    expect((await fs.stat(directory)).isDirectory()).toBe(true);
  });

  it("keeps warm preparation responsive while a read-triggered cache trim verifies storage", async () => {
    const f = await fixture();
    await f.resolve();
    const paths = skillPackagePaths(f.companyId, f.id);
    // Exceed the directory bound without manufacturing large file payloads.
    for (let index = 0; index < 63; index++) {
      const orphan = path.join(paths.parent, randomUUID());
      await fs.mkdir(orphan);
      const later = new Date(Date.now() + 60_000);
      await fs.utimes(orphan, later, later);
    }
    const changed = files.map((file, index) => index ? file : { ...file, content: `${file.content}Updated\n` });
    const id = await f.store.prepare(f.companyId, changed);
    const [version] = await db.insert(companySkillVersions).values({ companyId: f.companyId,
      companySkillId: f.skills[0]!.skill.id, revisionNumber: 2, packageSnapshotId: id, migrationAt: null,
      packageFileMap: f.skills[0]!.version.packageFileMap }).returning();
    const receipt = (await f.store.descriptor(f.companyId, f.id)).storage!;
    const get = storage.getObject.bind(storage);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (...args) => {
      if (args[1] === receipt.manifestKey) { entered(); await blocked; }
      return get(...args);
    });
    const reading = f.store.versionFiles(version!);
    let warming: ReturnType<typeof f.resolve> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await started;
      warming = f.resolve();
      expect((await Promise.race([warming, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Warm preparation waited for eviction storage")), 1_000);
      })])).every(entry => entry.sourceStatus === "available")).toBe(true);
      // Preparation can reuse its separate projection. Also access the shared
      // package itself to prove eviction rechecks use after verification.
      await f.store.versionFiles(f.skills[0]!.version);
      release();
      expect((await reading)[0]!.content).toBe(changed[0]!.content);
      await flushPendingSkillPackageCacheTrims(db);
      expect((await fs.stat(paths.directory)).isDirectory()).toBe(true);
    } finally { clearTimeout(timeout); release(); await Promise.allSettled([reading, warming]); }
  });

  it("bounds concurrent cold fills without blocking warm preparation", async () => {
    const warm = await fixture();
    await warm.resolve();
    const fixtures = await Promise.all(
      Array.from({ length: SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY + 1 }, () => fixture()),
    );
    const activeArchiveKeys = new Set(await Promise.all(
      fixtures.slice(0, SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY).map(async f => (await f.store.descriptor(f.companyId, f.id)).storage!.archiveKey),
    ));
    const originalGet = storage.getObject.bind(storage);
    let allEntered!: () => void;
    const started = new Promise<void>(resolve => { allEntered = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let activeFills = 0;
    const storageRead = vi.spyOn(storage, "getObject").mockImplementation(async (...args) => {
      if (activeArchiveKeys.has(args[1])) {
        if (++activeFills === SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY) allEntered();
        await blocked;
      }
      return originalGet(...args);
    });
    const reads = fixtures.slice(0, SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY).map(f => f.store.versionFiles(f.skills[0]!.version));
    try {
      await started;
      const queuedFixture = fixtures[SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY]!;
      reads.push(queuedFixture.store.versionFiles(queuedFixture.skills[0]!.version));
      expect((await warm.resolve()).every(entry => entry.sourceStatus === "available")).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(activeFills).toBe(SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY);
      const queuedStorage = (await queuedFixture.store.descriptor(queuedFixture.companyId, queuedFixture.id)).storage!;
      expect(storageRead.mock.calls.filter(call => call[1] === queuedStorage.archiveKey)).toHaveLength(0);
      release();
      expect((await Promise.all(reads)).every(entries => entries[0]!.path === "SKILL.md")).toBe(true);
    } finally { release(); await Promise.allSettled(reads); }
  });

  it("runs up to SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY cold fills concurrently", async () => {
    const fixtures = await Promise.all(
      Array.from({ length: SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY }, () => fixture()),
    );
    const archiveKeys = new Set(await Promise.all(
      fixtures.map(async f => (await f.store.descriptor(f.companyId, f.id)).storage!.archiveKey),
    ));
    const originalGet = storage.getObject.bind(storage);
    let inFlight = 0;
    let maxInFlight = 0;
    let allEntered!: () => void;
    const allInFlight = new Promise<void>(resolve => { allEntered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (...args) => {
      if (archiveKeys.has(args[1])) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY) allEntered();
        try {
          await gate;
          return await originalGet(...args);
        } finally {
          inFlight--;
        }
      }
      return originalGet(...args);
    });
    const reads = Promise.all(fixtures.map(f => f.store.versionFiles(f.skills[0]!.version)));
    try {
      await allInFlight;
      expect(inFlight).toBe(SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY);
      expect(maxInFlight).toBe(SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY);
      release();
      const results = await reads;
      expect(results.every(entries => entries[0]!.path === "SKILL.md")).toBe(true);
    } finally {
      release();
      await reads.catch(() => undefined);
    }
  });

  it("caps concurrent cold response memory at SKILL_PACKAGE_COLD_RESPONSE_MAX_BYTES without starving waiters", async () => {
    const halfBudget = SKILL_PACKAGE_COLD_RESPONSE_MAX_BYTES / 2;
    const queue = createPackageIoQueue(SKILL_PACKAGE_COLD_RESPONSE_CONCURRENCY, SKILL_PACKAGE_COLD_RESPONSE_MAX_BYTES);
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const startHold = (bytes: number, signal?: AbortSignal) => withPackageIo(
      () => new Promise<void>(resolve => {
        active++;
        maxActive = Math.max(maxActive, active);
        releases.push(() => { active--; resolve(); });
      }),
      signal,
      queue,
      null,
      bytes,
    );

    const large1 = startHold(halfBudget + 1024);
    await vi.waitFor(() => expect(active).toBe(1));

    const abortHead = new AbortController();
    const blockedHead = startHold(halfBudget, abortHead.signal);
    const smallFollower = startHold(1024);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(active).toBe(1);
    expect(queue.waiting).toHaveLength(2);

    abortHead.abort(new Error("cancelled"));
    await expect(blockedHead).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(active).toBe(2));
    expect(queue.activeBytes).toBe(halfBudget + 2048);
    expect(queue.waiting).toHaveLength(0);

    while (releases.length > 0) releases.shift()!();
    await Promise.all([large1, smallFollower]);

    maxActive = 0;
    const fill1 = startHold(halfBudget);
    const fill2 = startHold(halfBudget);
    await vi.waitFor(() => expect(active).toBe(2));

    const small1 = startHold(1024);
    const small2 = startHold(1024);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(active).toBe(2);
    expect(maxActive).toBe(2);
    expect(queue.activeBytes).toBe(SKILL_PACKAGE_COLD_RESPONSE_MAX_BYTES);
    expect(queue.waiting).toHaveLength(2);

    releases.shift()!();
    await vi.waitFor(() => expect(active).toBe(3));
    expect(queue.activeBytes).toBe(halfBudget + 2048);

    while (releases.length > 0) releases.shift()!();
    await Promise.all([fill1, fill2, small1, small2]);
    expect(queue.active).toBe(0);
    expect(queue.activeBytes).toBe(0);
    expect(queue.waiting).toHaveLength(0);
  });

  it.each(["manifest", "files"] as const)("does not load queued legacy bodies for %s reads", async kind => {
    const f = await fixture();
    const companyId = await company();
    const rows = await db.insert(snapshots).values(Array.from({ length: 33 }, (_, index) => {
      const inventory = files.map((file, i) => i ? file : { ...file, content: `${file.content}${index}` });
      return { companyId, contentHash: skillSnapshotHash(inventory), fileInventory: inventory };
    })).returning({ id: snapshots.id });
    const store = skillPackageStore(db, storage);
    if (kind === "files") for (const row of rows) await store.manifest(companyId, row.id);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let active = 0;
    const occupying = Array.from({ length: SKILL_PACKAGE_STORAGE_IO_CONCURRENCY }, () => f.store.withIsolatedPackage(f.companyId, f.id, async () => {
      active++;
      await blocked;
    }));
    await vi.waitFor(() => expect(active).toBe(SKILL_PACKAGE_STORAGE_IO_CONCURRENCY));
    let bodies = 0;
    const observe = (_connection: number, query: string) => {
      if (query.includes('"file_inventory"') && query.includes('"company_skill_repository_snapshots"')) bodies++;
    };
    const debug = db.$client.options.debug;
    db.$client.options.debug = observe;
    const dedicated = dbModule.withDedicatedDbConnection;
    let ready = 0;
    vi.spyOn(dbModule, "withDedicatedDbConnection").mockImplementation((owner, action) => dedicated(owner, connection => {
      connection.$client.options.debug = observe;
      return action(connection);
    }));
    if (kind === "manifest") {
      const parent = skillPackagePaths(companyId, rows[0]!.id).parent;
      const lstat = fs.lstat.bind(fs);
      vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
        const result = await lstat(...args);
        if (args[0] === parent) ready++;
        return result;
      });
    }
    const read = (id: string) => kind === "files" ? store.files(companyId, id, true) : store.manifest(companyId, id);
    const queued = rows.slice(0, 32).map(row => read(row.id));
    try {
      await vi.waitFor(() => expect(kind === "files" ? skillPackageStorageIoDepth().waiting : ready).toBe(32));
      if (kind === "files") expect(dbModule.dedicatedDbConnectionStats(db)?.inUse).toBe(SKILL_PACKAGE_STORAGE_IO_CONCURRENCY);
      // The final reader observes the full queue only after all earlier readers
      // have reached admission. None may preload repository bodies while waiting.
      await expect(read(rows[32]!.id)).rejects.toThrow("busy");
      expect(bodies).toBe(0);
      release();
      expect(await Promise.all(queued)).toHaveLength(32);
    } finally {
      release();
      await Promise.allSettled([...occupying, ...queued]);
      db.$client.options.debug = debug;
    }
  }, 15_000);

  it("does not deadlock a transaction behind cold reads on a one-connection pool", async () => {
    const fixtures = [await fixture(), await fixture(), await fixture()];
    const roots = new Map(fixtures.slice(0, 2).map(f => [skillPackagePaths(f.companyId, f.id).directory, 0]));
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const lstat = fs.lstat.bind(fs);
    const stat = vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      const root = String(args[0]);
      if (roots.has(root)) {
        roots.set(root, roots.get(root)! + 1);
        await blocked;
        throw Object.assign(new Error("Cold package"), { code: "ENOENT" });
      }
      return lstat(...args);
    });
    const reads = fixtures.slice(0, 2).map(f => f.store.versionFiles(f.skills[0]!.version));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      // Both callers have loaded metadata but have not entered cold fallback.
      await vi.waitFor(() => expect([...roots.values()]).toEqual([1, 1]));
      await db.transaction(async tx => {
        await tx.execute(sql`select 1`);
        release();
        // Their second cache misses now enter the cold fallback (and may even
        // complete trimSkillPackageCache's stat) without stalling on the
        // ordinary connection held by this transaction.
        await vi.waitFor(() => expect([...roots.values()].every(count => count >= 2)).toBe(true));
        const cancellation = new AbortController();
        timeout = setTimeout(() => cancellation.abort(new Error("Cold read deadlocked the pool")), 1_000);
        const third = fixtures[2]!;
        expect(await skillPackageStore(tx as unknown as typeof db, storage, db)
          .versionFiles(third.skills[0]!.version, true, cancellation.signal))
          .toEqual([{ path: "SKILL.md", kind: "skill", content: files[0]!.content }]);
      });
    } finally {
      clearTimeout(timeout);
      release();
      stat.mockRestore();
      await Promise.allSettled(reads);
    }
    expect((await Promise.all(reads)).every(result => result[0]!.content === files[0]!.content)).toBe(true);
  });

  it("bounds concurrent cached inventories while leaving warm turn preparation responsive", async () => {
    const f = await fixture();
    await f.resolve();
    const target = path.join(skillPackagePaths(f.companyId, f.id).directory, files[0]!.path);
    const open = fs.open.bind(fs);
    let entered = 0;
    let bothEntered!: () => void;
    const started = new Promise<void>(resolve => { bothEntered = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === target) {
        if (++entered === SKILL_PACKAGE_INVENTORY_IO_CONCURRENCY) bothEntered();
        await blocked;
      }
      return open(...args);
    });
    const version = { ...f.skills[0]!.version, packageFileMap: null };
    const storageRead = vi.spyOn(storage, "getObject");
    const reads = Array.from({ length: SKILL_PACKAGE_INVENTORY_IO_CONCURRENCY }, () => f.store.versionFiles(version));
    let preview: ReturnType<typeof f.store.readVersionFile> | undefined;
    try {
      await started;
      reads.push(f.store.versionFiles(version));
      preview = f.store.readVersionFile(version, files[2]!.path);
      reads.push(...Array.from({ length: 30 }, () => f.store.versionFiles(version)));
      // These queries share the one-connection pool, so the extra inventory has
      // loaded its descriptor by the time preparation finishes. Its byte read
      // must still be queued behind the active readers.
      expect((await f.resolve()).every(entry => entry.sourceStatus === "available")).toBe(true);
      expect(entered).toBe(SKILL_PACKAGE_INVENTORY_IO_CONCURRENCY);
      await expect(f.store.versionFiles(version)).rejects.toThrow("busy");
      expect(storageRead).not.toHaveBeenCalled();
      release();
      expect(await Promise.all(reads)).toEqual(reads.map(() => files));
      expect(await preview).toMatchObject(files[2]!);
    } finally { release(); await Promise.allSettled([...reads, preview]); }
  });

  it("reads cached versions while both storage operations are stalled", async () => {
    const f = await fixture();
    await f.resolve();
    const get = storage.getObject.bind(storage);
    let entered = 0;
    let bothEntered!: () => void;
    const started = new Promise<void>(resolve => { bothEntered = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (...args) => {
      if (++entered === 2) bothEntered();
      await blocked;
      return get(...args);
    });
    const pending = [f.store.withIsolatedPackage(f.companyId, f.id, async () => null),
      f.store.withIsolatedPackage(f.companyId, f.id, async () => null)];
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await started;
      const reading = db.transaction(tx => skillPackageStore(tx as unknown as typeof db, storage)
        .versionFiles({ ...f.skills[0]!.version, packageFileMap: null }));
      expect(await Promise.race([reading, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Cached read waited for storage")), 1_000);
      })])).toEqual(files);
    } finally { clearTimeout(timeout); release(); await Promise.allSettled(pending); }
  });

  it("retries failed upload claims immediately with fresh keys and only deletes the abandoned attempt", async () => {
    const companyId = await company();
    const store = skillPackageStore(db, storage);
    const put = vi.spyOn(storage, "putFile").mockRejectedValueOnce(new Error("connection lost"));
    await expect(store.prepare(companyId, files)).rejects.toThrow("connection lost");
    put.mockRestore();
    const [pending] = await db.select().from(snapshots).where(eq(snapshots.companyId, companyId));
    expect(pending!.storage).toBeNull();
    // The claim and the retry predicate both use the database clock.
    const [clock] = await db.select({ expired: sql<boolean>`(${snapshots.upload}->>'expiresAt')::timestamptz <= now()` })
      .from(snapshots).where(eq(snapshots.id, pending!.id));
    expect(clock!.expired).toBe(true);
    const id = await store.prepare(companyId, files);
    expect(id).toBe(pending!.id);
    const receipt = (await store.descriptor(companyId, id)).storage!;
    expect(receipt.archiveKey).not.toBe(pending!.upload!.archiveKey);
    const [deletion] = await db.select().from(skillPackageDeletions).where(eq(skillPackageDeletions.companyId, companyId));
    expect(deletion!.archiveKey).toBe(pending!.upload!.archiveKey);
    await db.update(skillPackageDeletions).set({ deleteAfter: new Date(0) }).where(eq(skillPackageDeletions.id, deletion!.id));
    expect((await skillPackageMaintenance(db, storage).deleteObjects({ companyId, apply: true })).removed).toBe(1);
    expect(await store.verifyDurable(companyId, id)).toBe(true);
    // Company cascades retain a receipt after removing the snapshot's DB row.
    await db.delete(companies).where(eq(companies.id, companyId));
    expect(await db.select().from(skillPackageDeletions).where(eq(skillPackageDeletions.companyId, companyId)))
      .toEqual([expect.objectContaining({ archiveKey: receipt.archiveKey })]);
  });

  it("cancels queued and active uploads without publishing or leaking I/O capacity", async () => {
    const limit = SKILL_PACKAGE_STORAGE_IO_CONCURRENCY;
    const ids = await Promise.all(Array.from({ length: limit + 1 }, company));
    const active = new AbortController();
    const queued = new AbortController();
    const put = vi.spyOn(storage, "putFile").mockImplementation(async input => {
      expect(input.signal).toBeDefined();
      await new Promise<void>((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true });
      });
      throw new Error("Unreachable cancelled upload");
    });
    const store = skillPackageStore(db, storage);
    const running = ids.slice(0, limit).map(id => store.prepare(id!, files, false, active.signal).catch(error => error));
    try {
      await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(limit));
      const waiting = store.prepare(ids[limit]!, files, false, queued.signal).catch(error => error);
      await vi.waitFor(async () => expect(await db.select({ id: snapshots.id }).from(snapshots)
        .where(eq(snapshots.companyId, ids[limit]!))).toHaveLength(1));
      queued.abort(new Error("queued cancellation"));
      expect((await waiting).message).toBe("queued cancellation");
      expect(put).toHaveBeenCalledTimes(limit);
    } finally {
      active.abort(new Error("active cancellation"));
      await Promise.all(running);
      put.mockRestore();
    }
    for (const id of ids) {
      const [row] = await db.select().from(snapshots).where(eq(snapshots.companyId, id!));
      expect(row!.storage).toBeNull();
      expect(row!.upload).not.toBeNull();
    }
    expect(await store.prepare(await company(), files)).toEqual(expect.any(String));
  });

  it("migrates both legacy payload locations in bounded resumable pages without changing version IDs", async () => {
    const companyId = await company();
    const [snapshot] = await db.insert(snapshots).values({ companyId, contentHash: skillSnapshotHash(files), fileInventory: files }).returning();
    const [skill] = await db.insert(companySkills).values({ companyId, key: "legacy", slug: "legacy", name: "Legacy", markdown: files[0]!.content }).returning();
    const original = { path: "SKILL.md", kind: "skill" as const, content: files[0]!.content };
    const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 7,
      repositorySnapshotId: snapshot!.id, repositorySkillPath: files[0]!.path, fileInventory: [original] }).returning();
    const maintenance = skillPackageMaintenance(db, storage);
    expect((await maintenance.migrateSnapshots({ companyId })).migrated).toBe(0);
    const fail = vi.spyOn(storage, "getObject").mockRejectedValueOnce(new Error("verification interrupted"));
    await expect(maintenance.migrateSnapshots({ companyId, apply: true })).rejects.toThrow("verification interrupted");
    fail.mockRestore();
    const [pending] = await db.select().from(snapshots).where(eq(snapshots.id, snapshot!.id));
    expect(pending!.fileInventory).toEqual(files);
    await db.update(snapshots).set({ upload: { ...pending!.upload!, expiresAt: new Date(0).toISOString() } }).where(eq(snapshots.id, snapshot!.id));
    expect((await maintenance.migrateSnapshots({ companyId, limit: 1, apply: true })).migrated).toBe(1);
    const [soaked] = await db.select().from(snapshots).where(eq(snapshots.id, snapshot!.id));
    expect(soaked!.storage).not.toBeNull();
    expect(soaked!.fileInventory).toEqual(files);
    expect((await maintenance.migrateSnapshots({ companyId, limit: 1, apply: true, clearLegacy: true })).migrated).toBe(1);
    expect((await maintenance.migrateSnapshots({ companyId, apply: true })).inspected).toBe(0);
    expect((await maintenance.migrateVersions({ companyId, apply: true, clearLegacy: true })).migrated).toBe(1);
    const [saved] = await db.select().from(companySkillVersions).where(and(eq(companySkillVersions.id, version!.id), eq(companySkillVersions.companyId, companyId)));
    expect(saved).toMatchObject({ id: version!.id, revisionNumber: 7, fileInventory: [], repositorySnapshotId: snapshot!.id, packageSnapshotId: snapshot!.id });
    expect(await skillPackageStore(db, storage).versionFiles(saved!)).toEqual([original]);
  });

  it("batches historical receipts without reloading selected versions", async () => {
    const { companyId, skills, id, service, store } = await fixture();
    const other = await store.prepare(companyId, files.map((file, i) => i ? file : { ...file, content: "# Updated" }));
    const companySkillId = skills[0]!.skill.id;
    await db.insert(companySkillVersions).values([2, 3, 4].map(revisionNumber => ({
      companyId, companySkillId, revisionNumber, packageSnapshotId: revisionNumber === 4 ? other : id, packageFileMap: null, fileInventory: [],
    })));
    const debug = db.$client.options.debug;
    const queries: string[] = [];
    db.$client.options.debug = (_connection, query) => { queries.push(query); };
    try {
      const history = await service.listVersions(companyId, companySkillId);
      expect(history.map(row => row.revisionNumber)).toEqual([4, 3, 2, 1]);
      for (const row of history.slice(0, 3)) {
        expect(row.fileInventory).toEqual(expect.arrayContaining(files.map(({ path, kind }) => ({ path, kind }))));
      }
      expect(queries.filter(q => q.includes('from "company_skill_versions"'))).toHaveLength(1);
      expect(queries.filter(q => q.includes('from "company_skill_repository_snapshots"'))).toHaveLength(1);
    } finally { db.$client.options.debug = debug; }
  });

  it("backfills a cleared version's metadata index without changing its identity or bytes", async () => {
    const f = await fixture();
    const [version] = await db.insert(companySkillVersions).values({ companyId: f.companyId,
      companySkillId: f.skills[0]!.skill.id, revisionNumber: 2, packageSnapshotId: f.id,
      packageFileMap: null, fileInventory: [], migrationAt: null }).returning();
    expect((await skillPackageMaintenance(db, storage).migrateVersions({ id: version!.id, apply: true })).migrated).toBe(1);
    const [saved] = await db.select().from(companySkillVersions).where(eq(companySkillVersions.id, version!.id));
    expect(saved).toMatchObject({ id: version!.id, revisionNumber: 2, packageSnapshotId: f.id, fileInventory: [] });
    expect(await f.store.versionFiles(saved!)).toEqual(expect.arrayContaining(files));
    const read = vi.spyOn(storage, "getObject").mockRejectedValue(new Error("Metadata must not fetch objects"));
    expect(await f.store.versionInventory(saved!)).toEqual(expect.arrayContaining(files.map(({ path, kind }) => ({ path, kind }))));
    expect(read).not.toHaveBeenCalled();
    expect((await skillPackageMaintenance(db, storage).migrateVersions({ id: version!.id, apply: true })).inspected).toBe(0);
  });

  it.each([false, true])("restores across legacy payload clearing with a cached manifest: %s", async cachedManifest => {
    const companyId = await company();
    const [snapshot] = await db.insert(snapshots).values({ companyId, contentHash: skillSnapshotHash(files), fileInventory: files }).returning();
    const store = skillPackageStore(db, storage);
    await withSkillPackageReadScope(db, async () => {
      expect((await store.descriptor(companyId, snapshot!.id)).storage).toBeNull();
      if (cachedManifest) await store.manifest(companyId, snapshot!.id);
      await store.prepare(companyId, files, true);
      await db.update(snapshots).set({ fileInventory: [] }).where(eq(snapshots.id, snapshot!.id));
      expect(skillSnapshotHash(await store.files(companyId, snapshot!.id))).toBe(skillSnapshotHash(files));
      expect(await store.verifyDurable(companyId, snapshot!.id)).toBe(true);
    });
  });

  it("rejects archive traversal, links, invalid modes and unsafe projection targets before publishing", async () => {
    const root = await fs.mkdtemp(path.join(home, "unsafe-archive-"));
    const manifest = skillPackageManifest([{ path: "SKILL.md", kind: "skill", content: "" }]);
    const source = { name: "files/SKILL.md", mode: 0o444, size: 0 };
    const projected = new Map([["SKILL.md", "SKILL.md"]]);
    for (const header of [{ ...source, name: "../escape" }, { ...source, mode: 0o777 },
      { ...source, type: "symlink" as const, linkname: "../escape" }, { ...source, type: "link" as const, linkname: "../escape" }]) {
      const archive = pack();
      archive.entry(header, Buffer.alloc(0));
      archive.finalize();
      const parts: Buffer[] = [];
      for await (const chunk of archive) parts.push(chunk);
      await expect(extractSkillPackageArchive(gzipSync(Buffer.concat(parts)), root, manifest, undefined, projected))
        .rejects.toThrow("Unexpected skill package archive entry");
    }
    const valid = path.join(root, "valid.tar.gz");
    await writeSkillPackageArchive(valid, [{ path: "SKILL.md", kind: "skill", content: "" }]);
    await expect(extractSkillPackageArchive(valid, root, manifest, undefined, new Map([["SKILL.md", "../escape"]])))
      .rejects.toThrow("Invalid skill file path");
    expect(await fs.readdir(root)).toEqual(["valid.tar.gz"]);
  });

  it("bounds and validates archives, binaries, paths, executable modes, and corruption", async () => {
    const root = await fs.mkdtemp(path.join(home, "codec-"));
    const archive = path.join(root, "files.tar.gz");
    const manifest = skillPackageManifest(files);
    await writeSkillPackageArchive(archive, files);
    const output = path.join(root, "out");
    await fs.mkdir(output);
    await extractSkillPackageArchive(archive, output, manifest);
    expect(await verifySkillPackageDirectory(output, manifest.files)).toBe(true);
    expect((await fs.stat(path.join(output, "shared/run.sh"))).mode & 0o111).toBe(0o111);
    expect(() => validateSkillPackageManifest({ ...manifest, files: [{ ...manifest.files[0], path: "../escape" }] })).toThrow();
    expect(() => validateSkillPackageManifest({ ...manifest, files: [manifest.files[0], manifest.files[0]] })).toThrow();
    expect(() => validateSkillPackageManifest({ ...manifest, totalBytes: 1 })).toThrow();
    const boundary = { ...manifest, totalBytes: 100 * 1024 * 1024,
      files: [{ ...manifest.files[0]!, size: 100 * 1024 * 1024 }] };
    expect(validateSkillPackageManifest(boundary).totalBytes).toBe(boundary.totalBytes);
    expect(() => validateSkillPackageManifest({ ...boundary, totalBytes: boundary.totalBytes + 1,
      files: [{ ...boundary.files[0]!, size: boundary.totalBytes + 1 }] })).toThrow("byte bound");
    const bad = path.join(root, "bad");
    await fs.mkdir(bad);
    await fs.truncate(archive, 20);
    await expect(extractSkillPackageArchive(archive, bad, manifest)).rejects.toThrow();
  });

  it("stores and converts a saved directory package above 64 MiB without losing its history", async () => {
    const companyId = await company();
    const content = "x".repeat(1024 * 1024);
    const large = [{ path: "SKILL.md", kind: "skill" as const, content: "---\nname: large\n---\nlarge skill" },
      ...Array.from({ length: 65 }, (_, index) => ({ path: `asset-${index}`, kind: "asset" as const, content }))];
    const store = skillPackageStore(db, storage);
    const id = await store.prepare(companyId, large);
    const [skill] = await db.insert(companySkills).values({ companyId, key: "large", slug: "large", name: "Large", markdown: large[0]!.content }).returning();
    const [version] = await db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id,
      revisionNumber: 1, fileInventory: large }).returning();
    await skillPackageMaintenance(db, storage).migrateVersions({ id: version!.id, apply: true, clearLegacy: true });
    const [converted] = await db.select().from(companySkillVersions).where(eq(companySkillVersions.id, version!.id));
    expect(converted!.fileInventory).toEqual([]);
    expect(converted!.migrationAt).toBeNull();
    expect(converted!.packageSnapshotId).toBe(id);
    expect(skillSnapshotHash(await store.versionFiles(converted!))).toBe(skillSnapshotHash(large));
  }, 90_000);

  it("starts package transfer deadlines after queued storage waits", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 180_000 ? 1_000 : ms));
    const busy = [await fixture(), await fixture()];
    const target = await fixture();
    for (const f of [...busy, target]) await fs.rm(skillPackagePaths(f.companyId, f.id).directory, { recursive: true, force: true });
    const stalled = new Set(await Promise.all(busy.map(async f => (await f.store.descriptor(f.companyId, f.id)).storage!.archiveKey)));
    const get = storage.getObject.bind(storage);
    let entered = 0;
    let bothEntered!: () => void;
    const started = new Promise<void>(resolve => { bothEntered = resolve; });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (...args) => {
      if (stalled.has(args[1])) {
        if (++entered === 2) bothEntered();
        await blocked;
      }
      return get(...args);
    });
    const occupied = busy.map(f => f.resolve());
    let herd: ReturnType<typeof target.resolve>[] = [];
    try {
      await started;
      herd = Array.from({ length: 5 }, () => target.resolve());
      await new Promise(resolve => setTimeout(resolve, 1_500));
      release();
      for (const entries of await Promise.all(herd)) {
        expect(entries.map(entry => entry.missingDetail ?? entry.sourceStatus)).toEqual(["available", "available"]);
      }
    } finally { release(); await Promise.allSettled([...occupied, ...herd]); }
  });

  it("trims obsolete packages after cold reads without removing an active directory", async () => {
    const f = await fixture();
    const paths = skillPackagePaths(f.companyId, f.id);
    await fs.rm(paths.directory, { recursive: true, force: true });
    await fs.mkdir(paths.parent, { recursive: true });
    // Seed 65 obsolete orphan package directories (> MAX_PACKAGES = 64) with old mtimes.
    const orphans = Array.from({ length: 65 }, () => randomUUID());
    const oldTime = new Date(Date.now() - 60 * 60_000);
    for (const orphanId of orphans) {
      const dir = path.join(paths.parent, orphanId);
      await fs.mkdir(dir, { recursive: true });
      await fs.utimes(dir, oldTime, oldTime);
    }

    const held = path.join(paths.parent, orphans[0]!);
    await packageCache.withActiveSkillPackage(held, async () => {
      expect(await f.store.files(f.companyId, f.id)).toEqual(files);
      await flushPendingSkillPackageCacheTrims(db);
      expect((await fs.stat(held)).isDirectory()).toBe(true);
    });
    const remaining = (await fs.readdir(paths.parent)).filter(name => /^[a-f0-9-]{36}$/i.test(name));
    expect(remaining).toContain(f.id);
    expect(remaining.length).toBeLessThan(66);
  });

  it("returns readVersionFile immediately without waiting on slow post-fill cache trim and coalesces concurrent trims", async () => {
    const f = await fixture();
    const secondFiles = files.map((file, index) => index ? file : { ...file, content: `${file.content}Second\n` });
    const secondId = await f.store.prepare(f.companyId, secondFiles);
    const [secondVersion] = await db.insert(companySkillVersions).values({
      companyId: f.companyId,
      companySkillId: f.skills[0]!.skill.id,
      revisionNumber: 2,
      packageSnapshotId: secondId,
      migrationAt: null,
      packageFileMap: f.skills[0]!.version.packageFileMap,
    }).returning();

    let enteredTrim!: () => void;
    const trimStarted = new Promise<void>(resolve => { enteredTrim = resolve; });
    let releaseTrim!: () => void;
    const trimBlocked = new Promise<void>(resolve => { releaseTrim = resolve; });
    const trimSpy = vi.spyOn(packageCache, "trimSkillPackageCache").mockImplementation(async () => {
      enteredTrim();
      await trimBlocked;
    });

    try {
      const firstResult = await Promise.race([
        f.store.readVersionFile(f.skills[0]!.version, "SKILL.md"),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("readVersionFile waited on trimSkillPackageCache")), 1_000)),
      ]);
      expect(firstResult).toMatchObject({ path: "SKILL.md", content: files[0]!.content });
      await trimStarted;

      const secondResult = await Promise.race([
        f.store.readVersionFile(secondVersion!, "SKILL.md"),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("second readVersionFile waited on trimSkillPackageCache")), 1_000)),
      ]);
      expect(secondResult).toMatchObject({ path: "SKILL.md", content: secondFiles[0]!.content });
      // Concurrent cold fills for the same company serialize onto one active background trim
      // (no parallel trim storm) and run a follow-up pass sequentially after it finishes.
      expect(trimSpy).toHaveBeenCalledTimes(1);
    } finally {
      releaseTrim();
      await flushPendingSkillPackageCacheTrims(db);
    }
    expect(trimSpy).toHaveBeenCalledTimes(2);

    // Background trim failures are swallowed cleanly with zero unhandled rejections.
    const thirdFiles = files.map((file, index) => index ? file : { ...file, content: `${file.content}Third\n` });
    const thirdId = await f.store.prepare(f.companyId, thirdFiles);
    const [thirdVersion] = await db.insert(companySkillVersions).values({
      companyId: f.companyId,
      companySkillId: f.skills[0]!.skill.id,
      revisionNumber: 3,
      packageSnapshotId: thirdId,
      migrationAt: null,
      packageFileMap: f.skills[0]!.version.packageFileMap,
    }).returning();
    trimSpy.mockRejectedValueOnce(new Error("transient trim failure"));
    const thirdResult = await f.store.readVersionFile(thirdVersion!, "SKILL.md");
    expect(thirdResult).toMatchObject({ path: "SKILL.md", content: thirdFiles[0]!.content });
    await flushPendingSkillPackageCacheTrims(db);
  });

  it("caches immutable stored version files per company in a bounded LRU without redundant DB or storage reads", async () => {
    const f1 = await fixture();
    const f2 = await fixture();

    // First read populates disk cache and bounded in-memory LRU cache.
    const first = await f1.store.readVersionFile(f1.skills[0]!.version, "SKILL.md");
    expect(first).toMatchObject({ path: "SKILL.md", content: files[0]!.content, encoding: "utf8" });

    let dbQueries = 0;
    const prevDebug = db.$client.options.debug;
    db.$client.options.debug = () => { dbQueries++; };
    const storageSpy = vi.spyOn(storage, "getObject");
    const openSpy = vi.spyOn(fs, "open");
    try {
      const second = await f1.store.readVersionFile(f1.skills[0]!.version, "SKILL.md");
      expect(second).toEqual(first);
      expect(dbQueries).toBe(0);
      expect(storageSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();

      // Size bounds are still enforced on cache hits.
      await expect(f1.store.readVersionFile(f1.skills[0]!.version, "SKILL.md", true, 1)).rejects.toThrow(/byte|size|large/i);
    } finally {
      db.$client.options.debug = prevDebug;
    }

    // Strict company isolation: another company cannot read f1's cached snapshot.
    await expect(
      f2.store.readVersionFile({ ...f1.skills[0]!.version, companyId: f2.companyId }, "SKILL.md"),
    ).rejects.toThrow(/unavailable/i);

    // Oversized files (> SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES) are not cached in memory.
    const largeContent = "a".repeat(SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES + 128);
    const largeFiles: CompanySkillVersionFileInventoryEntry[] = [
      { path: "SKILL.md", kind: "skill", content: largeContent },
    ];
    const largeId = await f1.store.prepare(f1.companyId, largeFiles);
    const [largeVersion] = await db.insert(companySkillVersions).values({
      companyId: f1.companyId,
      companySkillId: f1.skills[0]!.skill.id,
      revisionNumber: 2,
      packageSnapshotId: largeId,
      migrationAt: null,
      packageFileMap: [{ path: "SKILL.md", kind: "skill", sourcePath: "SKILL.md" }],
    }).returning();
    expect(await f1.store.readVersionFile(largeVersion!, "SKILL.md")).toMatchObject({ content: largeContent });
    openSpy.mockClear();
    expect(await f1.store.readVersionFile(largeVersion!, "SKILL.md")).toMatchObject({ content: largeContent });
    expect(openSpy).toHaveBeenCalled();

    // Non-storage (legacy) snapshots are not cached in the immutable LRU.
    const [legacySnapshot] = await db.insert(snapshots).values({
      companyId: f1.companyId,
      contentHash: skillSnapshotHash([{ path: "SKILL.md", kind: "skill", content: "# Legacy\n" }]),
      fileInventory: [{ path: "SKILL.md", kind: "skill", content: "# Legacy\n" }],
    }).returning();
    const [legacyVersion] = await db.insert(companySkillVersions).values({
      companyId: f1.companyId,
      companySkillId: f1.skills[0]!.skill.id,
      revisionNumber: 3,
      packageSnapshotId: legacySnapshot!.id,
      migrationAt: null,
      packageFileMap: [{ path: "SKILL.md", kind: "skill", sourcePath: "SKILL.md" }],
    }).returning();
    expect(await f1.store.readVersionFile(legacyVersion!, "SKILL.md")).toMatchObject({ content: "# Legacy\n" });
    openSpy.mockClear();
    expect(await f1.store.readVersionFile(legacyVersion!, "SKILL.md")).toMatchObject({ content: "# Legacy\n" });
    expect(openSpy).toHaveBeenCalled();
  });

  it("enforces LRU recency promotion, entry-count, byte-budget, and encoded per-entry caps", () => {
    const cache = createVersionFileLruCache(16, 24, 2);
    const make = (content: string, size = Buffer.byteLength(content, "utf8"), encoding: "utf8" | "base64" = "utf8") => ({
      size,
      kind: "skill" as const,
      encoding,
      executable: false,
      content,
    });

    // Rejects entries whose encoded string exceeds maxEntryBytes (e.g. base64 expansion).
    expect(cache.set("too-big-base64", make("A".repeat(20), 15, "base64"))).toBe(false);
    expect(cache.entries.size).toBe(0);
    expect(cache.bytes).toBe(0);

    expect(cache.set("a", make("1234567890"))).toBe(true); // 10 bytes
    expect(cache.set("b", make("abcdefghij"))).toBe(true); // 10 bytes -> total 20
    expect(cache.bytes).toBe(20);

    // Accessing "a" promotes it above "b" so inserting "c" evicts "b" (entry cap = 2).
    expect(cache.get("a")?.content).toBe("1234567890");
    expect(cache.set("c", make("1234567890"))).toBe(true);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")?.content).toBe("1234567890");
    expect(cache.bytes).toBe(20);

    // Replacing an existing key updates byte accounting accurately.
    expect(cache.set("c", make("12345678901234"))).toBe(true); // 14 bytes -> total 24
    expect(cache.bytes).toBe(24);

    // Exceeding byte budget evicts oldest ("a") to fit "d" (12 bytes).
    expect(cache.set("d", make("123456789012"))).toBe(true); // 12 + 14 > 24 -> evicts "a", wait "c" is newest so "a" evicted: 14 + 12 = 26 > 24 -> evicts "c" too -> 12
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("c")).toBeUndefined();
    expect(cache.get("d")?.content).toBe("123456789012");
    expect(cache.bytes).toBe(12);
  });

  it("bounds concurrent background cache trims across companies and cancels them cleanly on shutdown", async () => {
    const fixtures = await Promise.all(
      Array.from({ length: SKILL_PACKAGE_CACHE_TRIM_CONCURRENCY + 1 }, () => fixture()),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    let reachedCap!: () => void;
    const capReached = new Promise<void>(resolve => { reachedCap = resolve; });
    const trimSignals: AbortSignal[] = [];
    vi.spyOn(packageCache, "trimSkillPackageCache").mockImplementation(async (_db, _companyId, _dir, _verify, signal) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (signal) trimSignals.push(signal);
      if (inFlight === SKILL_PACKAGE_CACHE_TRIM_CONCURRENCY) reachedCap();
      try {
        await new Promise<void>(resolve => {
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        inFlight--;
      }
    });

    const results = await Promise.all(
      fixtures.map(f => f.store.readVersionFile(f.skills[0]!.version, "SKILL.md")),
    );
    expect(results.every(entry => entry?.content === files[0]!.content)).toBe(true);
    await capReached;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(maxInFlight).toBe(SKILL_PACKAGE_CACHE_TRIM_CONCURRENCY);
    expect(inFlight).toBe(SKILL_PACKAGE_CACHE_TRIM_CONCURRENCY);

    await shutdownSkillPackageCacheTrims(db);
    expect(inFlight).toBe(0);
    expect(trimSignals.length).toBe(SKILL_PACKAGE_CACHE_TRIM_CONCURRENCY);
    expect(trimSignals.every(signal => signal.aborted)).toBe(true);
  });

  it("extracts multi-file archives concurrently without redundant verify reads and still catches post-extract tampering", async () => {
    const root = await fs.mkdtemp(path.join(home, "extract-fast-"));
    const archive = path.join(root, "files.tar.gz");
    const manyFiles = [
      { path: "SKILL.md", kind: "skill" as const, content: "---\nname: many\n---\nMany files\n" },
      { path: "bin/run.sh", kind: "script" as const, content: "#!/bin/sh\necho ok\n", executable: true },
      { path: "empty.txt", kind: "other" as const, content: "" },
      ...Array.from({ length: 120 }, (_, i) => ({
        path: `nested/dir-${i % 12}/file-${i}.txt`,
        kind: "reference" as const,
        content: `payload-${i}-`.repeat(32),
      })),
    ];
    const manifest = skillPackageManifest(manyFiles);
    await writeSkillPackageArchive(archive, manyFiles);

    const output = path.join(root, "out");
    await fs.mkdir(output);
    await extractSkillPackageArchive(archive, output, manifest);

    const openSpy = vi.spyOn(fs, "open");
    try {
      expect(await verifySkillPackageDirectory(output, manifest.files)).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
    expect((await fs.stat(path.join(output, "bin/run.sh"))).mode & 0o111).toBe(0o111);
    expect((await fs.stat(path.join(output, "empty.txt"))).size).toBe(0);

    // Tampering with a file changes its ctime/content; verification must fail closed.
    const tampered = path.join(output, "nested/dir-0/file-0.txt");
    await fs.chmod(tampered, 0o600);
    await fs.writeFile(tampered, "tampered-content");
    await fs.chmod(tampered, 0o444);
    expect(await verifySkillPackageDirectory(output, manifest.files)).toBe(false);
  });

  it("retries once when a late-joining cold-fill subscriber inherits an already-expiring timeout", async () => {
    const f = await fixture();
    const paths = skillPackagePaths(f.companyId, f.id);
    await fs.rm(paths.directory, { recursive: true, force: true });
    const row = await f.store.descriptor(f.companyId, f.id);
    const archiveKey = row.storage!.archiveKey;

    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => realTimeout(ms === 180_000 ? 250 : ms));

    const realGetObject = storage.getObject.bind(storage);
    let archiveAttempts = 0;
    let firstStarted!: () => void;
    const firstArchiveRequested = new Promise<void>(resolve => { firstStarted = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (companyId, key, opts) => {
      if (key === archiveKey) {
        archiveAttempts++;
        if (archiveAttempts === 1) {
          firstStarted();
          await new Promise<never>((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(opts.signal!.reason), { once: true });
          });
        }
      }
      return realGetObject(companyId, key, opts);
    });

    const ownerRead = f.store.readVersionFile(f.skills[0]!.version, "SKILL.md");
    await firstArchiveRequested;
    // Wait briefly so the subscriber joins strictly after the owner started.
    await new Promise(resolve => setTimeout(resolve, 40));
    const lateSubscriberRead = f.store.readVersionFile(f.skills[1]!.version, "SKILL.md");

    const [ownerOutcome, subscriberOutcome] = await Promise.allSettled([ownerRead, lateSubscriberRead]);
    expect(ownerOutcome.status).toBe("rejected");
    expect((ownerOutcome as PromiseRejectedResult).reason).toMatchObject({ name: "TimeoutError" });
    expect(subscriberOutcome.status).toBe("fulfilled");
    expect((subscriberOutcome as PromiseFulfilledResult<{ content: string } | undefined>).value?.content).toBe(
      files.find(file => file.path === "skills/two/SKILL.md")!.content,
    );
    expect(archiveAttempts).toBe(2);
  });

  it("bounds late-subscriber timeout retries to one fresh attempt when storage keeps timing out", async () => {
    const f = await fixture();
    const paths = skillPackagePaths(f.companyId, f.id);
    await fs.rm(paths.directory, { recursive: true, force: true });
    const row = await f.store.descriptor(f.companyId, f.id);
    const archiveKey = row.storage!.archiveKey;

    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => realTimeout(ms === 180_000 ? 200 : ms));

    const realGetObject = storage.getObject.bind(storage);
    let archiveAttempts = 0;
    let firstStarted!: () => void;
    const firstArchiveRequested = new Promise<void>(resolve => { firstStarted = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (companyId, key, opts) => {
      if (key === archiveKey) {
        archiveAttempts++;
        if (archiveAttempts === 1) firstStarted();
        await new Promise<never>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(opts.signal!.reason), { once: true });
        });
      }
      return realGetObject(companyId, key, opts);
    });

    const ownerRead = f.store.readVersionFile(f.skills[0]!.version, "SKILL.md");
    await firstArchiveRequested;
    await new Promise(resolve => setTimeout(resolve, 40));
    const lateSubscriberRead = f.store.readVersionFile(f.skills[1]!.version, "SKILL.md");

    const [ownerOutcome, subscriberOutcome] = await Promise.allSettled([ownerRead, lateSubscriberRead]);
    expect(ownerOutcome.status).toBe("rejected");
    expect((ownerOutcome as PromiseRejectedResult).reason).toMatchObject({ name: "TimeoutError" });
    expect(subscriberOutcome.status).toBe("rejected");
    expect((subscriberOutcome as PromiseRejectedResult).reason).toMatchObject({ name: "TimeoutError" });
    expect(archiveAttempts).toBe(2);
  });

  it("preserves storage unavailability diagnostics when a storage timeout aborts package restore", async () => {
    const f = await fixture();
    const paths = skillPackagePaths(f.companyId, f.id);
    await fs.rm(paths.directory, { recursive: true, force: true });
    const row = await f.store.descriptor(f.companyId, f.id);
    const archiveKey = row.storage!.archiveKey;

    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => realTimeout(ms === 180_000 ? 120 : ms));

    const realGetObject = storage.getObject.bind(storage);
    vi.spyOn(storage, "getObject").mockImplementation(async (companyId, key, opts) => {
      if (key === archiveKey) {
        return withS3FailureDiagnostics("get_object", () => new Promise<never>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            const aborted = new Error("Request aborted");
            aborted.name = "AbortError";
            reject(aborted);
          }, { once: true });
        }), opts?.signal);
      }
      return realGetObject(companyId, key, opts);
    });

    const error = await f.store.withPackage(f.companyId, f.id, async root => root).catch((err: unknown) => err);
    expect(isStorageUnavailableError(error)).toBe(true);
  });

  it("retries once when a late-joining withPackage caller inherits an already-expiring materialize timeout", async () => {
    const f = await fixture();
    const paths = skillPackagePaths(f.companyId, f.id);
    await fs.rm(paths.directory, { recursive: true, force: true });
    const row = await f.store.descriptor(f.companyId, f.id);
    const archiveKey = row.storage!.archiveKey;

    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => realTimeout(ms === 180_000 ? 250 : ms));

    const realGetObject = storage.getObject.bind(storage);
    let archiveAttempts = 0;
    let firstStarted!: () => void;
    const firstArchiveRequested = new Promise<void>(resolve => { firstStarted = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (companyId, key, opts) => {
      if (key === archiveKey) {
        archiveAttempts++;
        if (archiveAttempts === 1) {
          firstStarted();
          return withS3FailureDiagnostics("get_object", () => new Promise<never>((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => {
              const aborted = new Error("Request aborted");
              aborted.name = "AbortError";
              reject(aborted);
            }, { once: true });
          }), opts?.signal);
        }
      }
      return realGetObject(companyId, key, opts);
    });

    const ownerFill = f.store.withPackage(f.companyId, f.id, async root => root);
    await firstArchiveRequested;
    await new Promise(resolve => setTimeout(resolve, 40));
    const lateJoinerFill = f.store.withPackage(f.companyId, f.id, async root => root);

    const [ownerOutcome, joinerOutcome] = await Promise.allSettled([ownerFill, lateJoinerFill]);
    expect(ownerOutcome.status).toBe("rejected");
    expect(isStorageUnavailableError((ownerOutcome as PromiseRejectedResult).reason)).toBe(true);
    expect(joinerOutcome.status).toBe("fulfilled");
    expect((joinerOutcome as PromiseFulfilledResult<string>).value).toBe(paths.directory);
    expect(archiveAttempts).toBe(2);
  });

  it("bounds late-joining withPackage timeout retries to one fresh attempt when storage keeps timing out", async () => {
    const f = await fixture();
    const paths = skillPackagePaths(f.companyId, f.id);
    await fs.rm(paths.directory, { recursive: true, force: true });
    const row = await f.store.descriptor(f.companyId, f.id);
    const archiveKey = row.storage!.archiveKey;

    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => realTimeout(ms === 180_000 ? 200 : ms));

    const realGetObject = storage.getObject.bind(storage);
    let archiveAttempts = 0;
    let firstStarted!: () => void;
    const firstArchiveRequested = new Promise<void>(resolve => { firstStarted = resolve; });
    vi.spyOn(storage, "getObject").mockImplementation(async (companyId, key, opts) => {
      if (key === archiveKey) {
        archiveAttempts++;
        if (archiveAttempts === 1) firstStarted();
        return withS3FailureDiagnostics("get_object", () => new Promise<never>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            const aborted = new Error("Request aborted");
            aborted.name = "AbortError";
            reject(aborted);
          }, { once: true });
        }), opts?.signal);
      }
      return realGetObject(companyId, key, opts);
    });

    const ownerFill = f.store.withPackage(f.companyId, f.id, async root => root);
    await firstArchiveRequested;
    await new Promise(resolve => setTimeout(resolve, 40));
    const lateJoinerFill = f.store.withPackage(f.companyId, f.id, async root => root);

    const [ownerOutcome, joinerOutcome] = await Promise.allSettled([ownerFill, lateJoinerFill]);
    expect(ownerOutcome.status).toBe("rejected");
    expect(isStorageUnavailableError((ownerOutcome as PromiseRejectedResult).reason)).toBe(true);
    expect(joinerOutcome.status).toBe("rejected");
    expect(isStorageUnavailableError((joinerOutcome as PromiseRejectedResult).reason)).toBe(true);
    expect(archiveAttempts).toBe(2);
  });
});

import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { companies, companySkillSources, companySkills, createDb, projects, projectWorkspaces } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { companySkillService } from "../services/company-skills.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("company skill import key namespace", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let oldPaperclipHome: string | undefined;
  let oldPaperclipInstanceId: string | undefined;
  let paperclipHome: string | null = null;
  const cleanupDirs = new Set<string>();

  async function writeSkill(dir: string, slug: string) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "SKILL.md"),
      `---\nname: ${slug}\ndescription: ${slug}\n---\n# ${slug}\n`,
      "utf8",
    );
    return dir;
  }

  async function waitForAdvisoryLockWaiter(waiters = 1, stop: () => boolean = () => false) {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const [row] = await db.execute<{ waiting: number }>(
        sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`,
      );
      if ((row?.waiting ?? 0) >= waiters) return true;
      if (stop()) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("The import never waited on the slug lock");
  }

  // Takes the slug lock in another transaction and keeps it until released.
  function holdSlugLock(lockKey: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const acquired = new Promise<void>((resolve) => { held = resolve; });
    const done = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      held();
      await released;
    });
    return { acquired, release, done };
  }

  // Every attempt to create the row takes the slug lock first. Keep the lock
  // held in front of the operation and count how many times it queues for it:
  // each time it does, queue the next holder behind it before letting it in.
  async function countSlugLockAttempts(lockKey: string, start: () => Promise<unknown>) {
    let gate = holdSlugLock(lockKey);
    await gate.acquired;
    let settled = false;
    const operation = start().finally(() => { settled = true; });
    operation.catch(() => {});
    let attempts = 0;
    while (await waitForAdvisoryLockWaiter(1, () => settled)) {
      attempts += 1;
      const next = holdSlugLock(lockKey);
      await waitForAdvisoryLockWaiter(2);
      gate.release();
      await gate.done;
      gate = next;
      await gate.acquired;
    }
    gate.release();
    await gate.done;
    return { attempts, operation };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-skill-import-key-");
    oldPaperclipHome = process.env.PAPERCLIP_HOME;
    oldPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skill-import-key-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(companySkills);
    await db.delete(companySkillSources);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
    await Promise.all([...cleanupDirs].map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  afterAll(async () => {
    if (oldPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = oldPaperclipHome;
    if (oldPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = oldPaperclipInstanceId;
    if (paperclipHome) await fs.rm(paperclipHome, { recursive: true, force: true });
    await tempDb?.cleanup();
  });

  it("keeps the company namespace for managed-root imports and hashes project-scanned ones", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-import-key-workspace-"));
    cleanupDirs.add(workspace);

    await db.insert(companies).values({
      id: companyId,
      name: "Import Key Co",
      issuePrefix: `K${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Approved project" });
    await db.insert(projectWorkspaces).values({
      companyId,
      projectId,
      name: "Primary",
      cwd: workspace,
      isPrimary: true,
    });

    const managedSkill = await writeSkill(
      path.join(paperclipHome!, "instances", "default", "skills", companyId, "managed-import"),
      "managed-import",
    );
    const workspaceSkill = await writeSkill(
      path.join(workspace, ".agents", "skills", "scanned-import"),
      "scanned-import",
    );

    const service = companySkillService(db);
    const managed = await service.importFromSource(companyId, managedSkill);
    const scanned = await service.importFromSource(companyId, workspaceSkill);

    // A skill living in the company managed-skills root needs no path
    // disambiguation: its slug is unique there, so it keeps the documented
    // `company/<companyId>/<slug>` key even though the local import path does
    // not stamp `sourceKind: "managed_local"`.
    expect(managed.imported[0]).toMatchObject({
      slug: "managed-import",
      sourceType: "local_path",
      key: `company/${companyId}/managed-import`,
    });

    // Project-scanned skills keep the hashed namespace: the same slug can live
    // under many unrelated workspace directories.
    expect(scanned.imported[0]?.key).toMatch(/^local\/[0-9a-f]{10}\/scanned-import$/);
  }, 30_000);

  it("adopts a legacy hashed row for the same managed directory instead of duplicating it", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Legacy Key Co",
      issuePrefix: `L${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const skillDir = await writeSkill(
      path.join(paperclipHome!, "instances", "default", "skills", companyId, "legacy-import"),
      "legacy-import",
    );
    const legacyKey = `local/${createHash("sha256").update(skillDir).digest("hex").slice(0, 10)}/legacy-import`;
    await db.insert(companySkills).values({
      id: randomUUID(),
      companyId,
      key: legacyKey,
      slug: "legacy-import",
      name: "legacy-import",
      markdown: "# legacy-import\n",
      sourceType: "local_path",
      sourceLocator: skillDir,
      trustLevel: "markdown_only",
      compatibility: "compatible",
      fileInventory: [{ path: "SKILL.md", kind: "skill" }],
      metadata: { sourceKind: "local_path" },
    });

    const service = companySkillService(db);
    const result = await service.importFromSource(companyId, skillDir);

    // The stored key stays put: agents already reference it, and the company
    // must not end up with two catalog rows for one directory.
    expect(result.imported[0]?.key).toBe(legacyKey);
    // `importFromSource` also seeds the bundled catalog, so count only the
    // rows that point at the imported directory.
    const rows = await db.select().from(companySkills).where(eq(companySkills.sourceLocator, skillDir));
    expect(rows.map((row) => row.key)).toEqual([legacyKey]);
  }, 30_000);

  it("leaves the company key with the directory that already holds it when two managed directories declare the same slug", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Slug Clash Co",
      issuePrefix: `C${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const managedRoot = path.join(paperclipHome!, "instances", "default", "skills", companyId);
    // Both directories declare `shared-slug` in their frontmatter, which wins
    // over the directory name — so both ask for `company/<companyId>/shared-slug`.
    const firstDir = await writeSkill(path.join(managedRoot, "first-dir"), "shared-slug");
    const secondDir = await writeSkill(path.join(managedRoot, "second-dir"), "shared-slug");

    const service = companySkillService(db);
    const first = await service.importFromSource(companyId, firstDir);
    const second = await service.importFromSource(companyId, secondDir);

    expect(first.imported[0]?.key).toBe(`company/${companyId}/shared-slug`);
    // The second directory does not repoint the first row at itself: it keeps
    // the path-hashed key, which is exactly what that namespace is for.
    expect(second.imported[0]?.key).toMatch(/^local\/[0-9a-f]{10}\/shared-slug$/);
    expect(second.imported[0]?.sourceLocator).toBe(secondDir);

    const firstRows = await db.select().from(companySkills).where(eq(companySkills.sourceLocator, firstDir));
    expect(firstRows.map((row) => row.key)).toEqual([`company/${companyId}/shared-slug`]);
    const secondRows = await db.select().from(companySkills).where(eq(companySkills.sourceLocator, secondDir));
    expect(secondRows).toHaveLength(1);
    expect(secondRows[0]?.key).not.toBe(`company/${companyId}/shared-slug`);

    // Importing both again finds each row under the key it already holds.
    const againSecond = await service.importFromSource(companyId, secondDir);
    const againFirst = await service.importFromSource(companyId, firstDir);
    expect([againFirst.imported[0]?.key, againSecond.imported[0]?.key]).toEqual([first.imported[0]?.key, second.imported[0]?.key]);
    expect(await db.select().from(companySkills).where(eq(companySkills.companyId, companyId))).toHaveLength(2);
  }, 30_000);
  it("gives the loser of a concurrent import its hashed key instead of failing", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Race Co",
      issuePrefix: `R${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const managedRoot = path.join(paperclipHome!, "instances", "default", "skills", companyId);
    const winnerDir = await writeSkill(path.join(managedRoot, "race-a"), "race-slug");
    const loserDir = await writeSkill(path.join(managedRoot, "race-b"), "race-slug");
    const companyKey = `company/${companyId}/race-slug`;

    // Reproduce the interleaving with the real slug lock: another transaction
    // holds it, this import reads the company key as free and waits on the
    // lock, then the other directory's row commits and the lock is released.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let lockHeld!: () => void;
    const held = new Promise<void>((resolve) => { lockHeld = resolve; });
    const winner = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${companyId}:race-slug`}, 0))`);
      lockHeld();
      await released;
      await tx.insert(companySkills).values({
        companyId,
        key: companyKey,
        slug: "race-slug",
        name: "race-slug",
        markdown: "# race-slug\n",
        sourceType: "local_path",
        sourceLocator: winnerDir,
        trustLevel: "markdown_only",
        compatibility: "compatible",
        fileInventory: [{ path: "SKILL.md", kind: "skill" }],
        metadata: { sourceKind: "local_path" },
      });
    });
    await held;
    const importing = companySkillService(db).importFromSource(companyId, loserDir);
    importing.catch(() => {});
    await waitForAdvisoryLockWaiter();
    release();
    await winner;

    const result = await importing;
    expect(result.imported[0]?.key).toMatch(/^local\/[0-9a-f]{10}\/race-slug$/);
    expect(result.imported[0]?.sourceLocator).toBe(loserDir);

    const winnerRows = await db.select().from(companySkills).where(eq(companySkills.sourceLocator, winnerDir));
    expect(winnerRows.map((row) => row.key)).toEqual([companyKey]);
    const loserRows = await db.select().from(companySkills).where(eq(companySkills.sourceLocator, loserDir));
    expect(loserRows).toHaveLength(1);
    expect(loserRows[0]?.key).not.toBe(companyKey);
  }, 30_000);

  it("updates a fallback-key row written by a concurrent import instead of failing", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Fallback Race Co",
      issuePrefix: `F${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const managedRoot = path.join(paperclipHome!, "instances", "default", "skills", companyId);
    const holderDir = await writeSkill(path.join(managedRoot, "fallback-a"), "fallback-slug");
    const importDir = await writeSkill(path.join(managedRoot, "fallback-b"), "fallback-slug");
    const service = companySkillService(db);
    await service.importFromSource(companyId, holderDir);
    const fallbackKey = `local/${createHash("sha256").update(importDir).digest("hex").slice(0, 10)}/fallback-slug`;

    // The import reads the fallback key as free, then waits on the slug lock
    // while another writer commits a row for the same directory at that key.
    const gate = holdSlugLock(`${companyId}:fallback-slug`);
    await gate.acquired;
    const importing = service.importFromSource(companyId, importDir);
    importing.catch(() => {});
    await waitForAdvisoryLockWaiter();
    await db.insert(companySkills).values({
      companyId,
      key: fallbackKey,
      slug: "fallback-slug",
      name: "fallback-slug",
      markdown: "# fallback-slug\n",
      sourceType: "local_path",
      sourceLocator: importDir,
      trustLevel: "markdown_only",
      compatibility: "compatible",
      fileInventory: [{ path: "SKILL.md", kind: "skill" }],
      metadata: { sourceKind: "local_path" },
    });
    gate.release();
    await gate.done;

    const result = await importing;
    expect(result.imported[0]?.key).toBe(fallbackKey);
    expect(await db.select().from(companySkills).where(eq(companySkills.sourceLocator, importDir))).toHaveLength(1);
  }, 30_000);

  it("retries a key conflict once and then reports it", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Hidden Co",
      issuePrefix: `H${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const managedRoot = path.join(paperclipHome!, "instances", "default", "skills", companyId);
    const rivalDir = await writeSkill(path.join(managedRoot, "hidden-a"), "hidden-slug");
    const importDir = await writeSkill(path.join(managedRoot, "hidden-b"), "hidden-slug");
    const companyKey = `company/${companyId}/hidden-slug`;

    // A row this actor cannot see: its source is project-scoped and bound to
    // no project. The key lookup misses it on every attempt; the create under
    // the slug lock does not.
    const [hiddenSource] = await db.insert(companySkillSources).values({
      companyId, repositoryUrl: "https://github.com/fixture/hidden", fullName: "fixture/hidden",
      trackingRef: "HEAD", accessScope: "projects",
    }).returning();
    await db.insert(companySkills).values({
      companyId,
      key: companyKey,
      slug: "hidden-slug",
      name: "hidden-slug",
      markdown: "# hidden-slug\n",
      sourceType: "local_path",
      sourceLocator: rivalDir,
      accessSourceId: hiddenSource!.id,
      trustLevel: "markdown_only",
      compatibility: "compatible",
      fileInventory: [{ path: "SKILL.md", kind: "skill" }],
      metadata: { sourceKind: "local_path" },
    });
    const svc = companySkillService(db, { actor: { type: "board", userId: "importer", source: "local_implicit" } });
    expect(await svc.list(companyId)).toHaveLength(0);

    const { attempts, operation } = await countSlugLockAttempts(
      `${companyId}:hidden-slug`,
      () => svc.importFromSource(companyId, importDir),
    );
    await expect(operation).rejects.toMatchObject({ status: 409 });
    // The first conflict is retried once; the second is reported.
    expect(attempts).toBe(2);
    expect(await db.select().from(companySkills).where(eq(companySkills.sourceLocator, importDir))).toHaveLength(0);
  }, 30_000);
});

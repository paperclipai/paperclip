import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { companies, companySkills, createDb, folders, type Db } from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { folderService } from "../services/folders.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("folder service ancestor walk performance and parity", () => {
  let db!: Db;
  let meter!: ReturnType<typeof meterDatabaseStatements>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-folders-perf-");
    db = createDb(tempDb.connectionString);
    meter = meterDatabaseStatements(db, tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(companySkills);
    await db.delete(folders);
    await db.delete(companies);
  });

  afterAll(async () => {
    meter?.uninstall();
    await tempDb?.cleanup();
  });

  async function captureStatements<T>(fn: () => Promise<T>) {
    meter.startLog();
    try {
      const result = await fn();
      return { result, statements: meter.stopLog() };
    } catch (error) {
      meter.stopLog();
      throw error;
    }
  }

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `F${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    return companyId;
  }

  async function seedSkill(companyId: string, slug: string, folderId?: string | null) {
    const [skill] = await db.insert(companySkills).values({
      companyId,
      folderId: folderId ?? null,
      key: `company/${companyId}/${slug}`,
      slug,
      name: slug,
      markdown: `# ${slug}`,
    }).returning();
    return skill!;
  }

  async function seedFolderChain(companyId: string, depth: number, rootSystemKey: string | null) {
    const chain: Array<typeof folders.$inferSelect> = [];
    for (let i = 0; i < depth; i += 1) {
      const [row] = await db.insert(folders).values({
        companyId,
        kind: "skill",
        parentId: i === 0 ? null : chain[i - 1]!.id,
        name: `Level ${i + 1}`,
        slug: `level-${i + 1}-${randomUUID().slice(0, 6)}`,
        systemKey: i === 0 ? rootSystemKey : null,
        position: i,
      }).returning();
      chain.push(row!);
    }
    return chain;
  }

  it("issues zero extra ancestor queries for root non-bundled and direct bundled folders", async () => {
    const companyId = await seedCompany();
    const svc = folderService(db);
    const root = await svc.create(companyId, { kind: "skill", name: "Engineering" });
    const bundledCategory = await svc.ensureBundledCategory(companyId, "ops");
    const bundledRootId = bundledCategory.parentId!;

    const rootValidation = await captureStatements(() =>
      svc.validateSkillFolder(companyId, root.id),
    );
    expect(rootValidation.result.id).toBe(root.id);
    expect(rootValidation.statements).toHaveLength(2);
    expect(rootValidation.statements.some((s) => s.sql.toLowerCase().includes("with recursive"))).toBe(false);

    const bundledRootCapture = await captureStatements(async () => {
      await expect(svc.validateSkillFolder(companyId, bundledRootId)).rejects.toMatchObject({
        status: 403,
        message: "Bundled folders are read-only",
      });
    });
    expect(bundledRootCapture.statements).toHaveLength(2);
    expect(bundledRootCapture.statements.some((s) => s.sql.toLowerCase().includes("with recursive"))).toBe(false);

    const createUnderRoot = await captureStatements(() =>
      svc.create(companyId, { kind: "skill", parentId: root.id, name: "Backend" }),
    );
    expect(createUnderRoot.result.parentId).toBe(root.id);
    expect(createUnderRoot.statements.some((s) => s.inTransaction)).toBe(true);
    expect(createUnderRoot.statements.some((s) => s.sql.toLowerCase().includes("with recursive"))).toBe(false);
    const folderSelects = createUnderRoot.statements.filter((s) => {
      const lower = s.sql.toLowerCase();
      return lower.includes("select") && (lower.includes('from "folders"') || lower.includes("from folders"));
    });
    expect(folderSelects).toHaveLength(6);
  });

  it("uses a single WITH RECURSIVE query instead of N+1 lookups on deep hierarchies", async () => {
    const companyId = await seedCompany();
    const svc = folderService(db);
    const nonBundledChain = await seedFolderChain(companyId, 6, null);
    const bundledChain = await seedFolderChain(companyId, 6, "bundled");
    const shallowNonBundled = await seedFolderChain(companyId, 3, null);
    const leafNonBundled = nonBundledChain.at(-1)!;
    const leafBundled = bundledChain.at(-1)!;
    const editableSkill = await seedSkill(companyId, "editable-deep", leafNonBundled.id);
    const bundledSkill = await seedSkill(companyId, "bundled-deep", leafBundled.id);

    const moveEditable = await captureStatements(() =>
      svc.moveItem(companyId, { kind: "skill", itemId: editableSkill.id, folderId: null }),
    );
    expect(moveEditable.result).toEqual({
      kind: "skill",
      itemId: editableSkill.id,
      folderId: null,
    });
    expect(moveEditable.statements.filter((s) => s.sql.toLowerCase().includes("with recursive"))).toHaveLength(1);
    expect(moveEditable.statements).toHaveLength(3);

    const moveBundled = await captureStatements(async () => {
      await expect(
        svc.moveItem(companyId, { kind: "skill", itemId: bundledSkill.id, folderId: null }),
      ).rejects.toMatchObject({
        status: 403,
        message: "Bundled skills cannot be moved",
      });
    });
    expect(moveBundled.statements.filter((s) => s.sql.toLowerCase().includes("with recursive"))).toHaveLength(1);
    expect(moveBundled.statements).toHaveLength(2);

    const validateDeepBundled = await captureStatements(async () => {
      await expect(svc.validateSkillFolder(companyId, leafBundled.id)).rejects.toMatchObject({
        status: 403,
        message: "Bundled folders are read-only",
      });
    });
    expect(validateDeepBundled.statements.filter((s) => s.sql.toLowerCase().includes("with recursive"))).toHaveLength(1);
    expect(validateDeepBundled.statements).toHaveLength(3);

    const createUnderNested = await captureStatements(() =>
      svc.create(companyId, { kind: "skill", parentId: shallowNonBundled.at(-1)!.id, name: "Leaf" }),
    );
    expect(createUnderNested.result.depth).toBe(4);
    expect(createUnderNested.statements.some((s) => s.inTransaction)).toBe(true);
    expect(createUnderNested.statements.filter((s) => s.sql.toLowerCase().includes("with recursive"))).toHaveLength(1);
  });

  it("terminates safely on cyclic parent references and enforces cross-company isolation", async () => {
    const companyA = await seedCompany();
    const companyB = await seedCompany();
    const svc = folderService(db);

    const [cycleA] = await db.insert(folders).values({
      companyId: companyA, kind: "skill", name: "Cycle A", slug: "cycle-a", position: 0,
    }).returning();
    const [cycleB] = await db.insert(folders).values({
      companyId: companyA, kind: "skill", parentId: cycleA!.id, name: "Cycle B", slug: "cycle-b", position: 1,
    }).returning();
    await db.update(folders).set({ parentId: cycleB!.id }).where(eq(folders.id, cycleA!.id));

    const cycleSkill = await seedSkill(companyA, "cycle-skill", cycleA!.id);
    const moveCycle = await captureStatements(() =>
      svc.moveItem(companyA, { kind: "skill", itemId: cycleSkill.id, folderId: null }),
    );
    expect(moveCycle.result.folderId).toBeNull();
    expect(moveCycle.statements.filter((s) => s.sql.toLowerCase().includes("with recursive"))).toHaveLength(1);

    const [bundledB] = await db.insert(folders).values({
      companyId: companyB, kind: "skill", name: "Bundled", slug: "bundled", systemKey: "bundled", position: 0,
    }).returning();
    const [crossCompanyChild] = await db.insert(folders).values({
      companyId: companyA, kind: "skill", parentId: bundledB!.id, name: "Cross Ref", slug: "cross-ref", position: 2,
    }).returning();
    const crossSkill = await seedSkill(companyA, "cross-skill", crossCompanyChild!.id);
    const moveCross = await captureStatements(() =>
      svc.moveItem(companyA, { kind: "skill", itemId: crossSkill.id, folderId: null }),
    );
    expect(moveCross.result.folderId).toBeNull();
    expect(moveCross.statements.filter((s) => s.sql.toLowerCase().includes("with recursive"))).toHaveLength(1);
  });

  it("preserves 403/404 parity for bundled and reserved system parent folders", async () => {
    const companyId = await seedCompany();
    const svc = folderService(db);
    const bundledCategory = await svc.ensureBundledCategory(companyId, "testing");
    const personal = await svc.ensureMyFolder(companyId, "user-1", "Ada");
    const myRootId = personal.parentId!;
    const routineRoot = await svc.create(companyId, { kind: "routine", name: "Daily" });

    await expect(
      svc.create(companyId, { kind: "skill", parentId: bundledCategory.id, name: "Child" }),
    ).rejects.toMatchObject({ status: 403, message: "Bundled folders are read-only" });

    await expect(
      svc.create(companyId, { kind: "skill", parentId: myRootId, name: "Child" }),
    ).rejects.toMatchObject({ status: 403, message: "Reserved skill folders are system-managed" });

    await expect(
      svc.create(companyId, { kind: "skill", parentId: routineRoot.id, name: "Wrong Kind" }),
    ).rejects.toMatchObject({ status: 404, message: "Parent folder not found" });

    await expect(
      svc.update(companyId, bundledCategory.id, { name: "Renamed" }),
    ).rejects.toMatchObject({ status: 403, message: "System-managed folders cannot be changed" });
  });
});

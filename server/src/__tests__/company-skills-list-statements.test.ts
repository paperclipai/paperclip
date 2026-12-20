import { companySkillService } from "../services/company-skills.js";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import request from "supertest";
import { and, eq, like } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { agents, companySkills, companySkillVersions, folders } from "@paperclipai/db";
import { companySkillRoutes } from "../routes/company-skills.js";
import { folderService } from "../services/folders.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { describeEmbeddedPostgres, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("GET /api/companies/:companyId/skills statements per request", () => {
  const ctx = useEmbeddedPostgres("company-skills-list-statements-");

  function meter() {
    const { host, port } = (ctx.db.$client as unknown as { options: { host: string[]; port: number[] } }).options;
    return meterDatabaseStatements(ctx.db, `postgres://${host[0]}:${port[0]}/skills`);
  }

  const bundledFolders = (companyId: string) => ctx.db.select().from(folders)
    .where(and(eq(folders.companyId, companyId), like(folders.systemKey, "bundled%")));

  it("lists skills with plain reads once the bundled folders exist", async () => {
    const statements = meter();
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "Skills list");
      await companySkillService(ctx.db).syncBundledSkills(company.companyId);
      const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
      const first = await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      expect(first.body.length).toBeGreaterThan(0);
      const foldersAfterFirst = await bundledFolders(company.companyId);

      const before = statements.read();
      statements.startLog();
      const second = await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      const log = statements.stopLog();
      const after = statements.read();

      expect(second.body).toEqual(first.body);
      expect(after.transactions - before.transactions).toBe(0);
      expect(log.filter((entry) => /pg_advisory/.test(entry.sql))).toEqual([]);
      expect(after.statements - before.statements).toBeLessThanOrEqual(7);
      expect(await bundledFolders(company.companyId)).toEqual(foldersAfterFirst);
    } finally {
      statements.uninstall();
    }
  }, 60_000);

  it("keeps statement count bounded on a realistic 100-skill and 30-agent library", async () => {
    const statements = meter();
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "Skills scale");
      await companySkillService(ctx.db).syncBundledSkills(company.companyId);
      const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
      await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);

      const rootFolder = await folderService(ctx.db).create(company.companyId, {
        kind: "skill",
        name: "Engineering",
      });
      const childFolder = await folderService(ctx.db).create(company.companyId, {
        kind: "skill",
        name: "Backend",
        parentId: rootFolder.id,
      });

      const insertedSkills = Array.from({ length: 100 }, (_, index) => {
        const id = randomUUID();
        const slug = `custom-skill-${String(index).padStart(3, "0")}`;
        return {
          id,
          companyId: company.companyId,
          folderId: index % 3 === 0 ? rootFolder.id : index % 3 === 1 ? childFolder.id : null,
          key: `company/${company.companyId}/${slug}`,
          slug,
          name: `Custom Skill ${String(index).padStart(3, "0")}`,
          description: `Skill description ${index}`,
          markdown: `# Custom Skill ${index}\n\nBody`,
          sourceType: "local_path" as const,
          trustLevel: "markdown_only" as const,
          compatibility: "compatible" as const,
          categories: index % 2 === 0 ? ["engineering", "ops"] : ["product"],
          metadata: { sourceKind: "managed_local" },
        };
      });
      await ctx.db.insert(companySkills).values(insertedSkills);
      await ctx.db.insert(companySkillVersions).values(insertedSkills.slice(0, 20).map((skill) => ({
        companyId: company.companyId,
        companySkillId: skill.id,
        revisionNumber: 1,
        authorUserId: company.actor.userId,
        fileInventory: [{ path: "SKILL.md", kind: "skill" as const, content: skill.markdown }],
      })));

      const skillKeys = insertedSkills.map((skill) => skill.key);
      await ctx.db.insert(agents).values(Array.from({ length: 30 }, (_, index) => ({
        companyId: company.companyId,
        name: `Agent ${index}`,
        adapterType: "process",
        adapterConfig: {
          paperclipSkillSync: {
            desiredSkills: skillKeys.slice((index * 3) % 80, ((index * 3) % 80) + 12),
          },
        },
      })));

      await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);

      const beforeDefault = statements.read();
      const defaultRes = await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      const afterDefault = statements.read();

      const beforeFiltered = statements.read();
      const filteredRes = await request(app)
        .get(`/api/companies/${company.companyId}/skills`)
        .query({ folderId: rootFolder.id, includeSubtree: "true", include: "lastEditor", sort: "agents" })
        .expect(200);
      const afterFiltered = statements.read();

      expect(defaultRes.body.length).toBeGreaterThanOrEqual(100);
      expect(filteredRes.body.length).toBe(67);
      expect(filteredRes.body.some((item: { lastEditor?: { kind?: string } | null }) => item.lastEditor?.kind === "user")).toBe(true);
      expect(filteredRes.body[0].attachedAgentCount).toBeGreaterThanOrEqual(filteredRes.body[filteredRes.body.length - 1].attachedAgentCount);
      expect(afterDefault.transactions - beforeDefault.transactions).toBe(0);
      expect(afterFiltered.transactions - beforeFiltered.transactions).toBe(0);
      expect(afterDefault.statements - beforeDefault.statements).toBeLessThanOrEqual(5);
      expect(afterFiltered.statements - beforeFiltered.statements).toBeLessThanOrEqual(6);

      await request(app)
        .get(`/api/companies/${company.companyId}/skills`)
        .query({ folderId: randomUUID() })
        .expect(404);

      const coreFolder = (await bundledFolders(company.companyId)).find((row) => row.systemKey === "bundled:paperclip-core");
      expect(coreFolder).toBeTruthy();
      await ctx.db.update(folders).set({ name: "Renamed Core" }).where(eq(folders.id, coreFolder!.id));
      await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      expect((await bundledFolders(company.companyId)).find((row) => row.id === coreFolder!.id)?.name).toBe("Renamed Core");
      await companySkillService(ctx.db).syncBundledSkills(company.companyId);
      expect((await bundledFolders(company.companyId)).find((row) => row.id === coreFolder!.id)?.name).toBe("Paperclip Core");
    } finally {
      statements.uninstall();
    }
  }, 60_000);

  it("creates exactly one folder when two first requests ensure the same category at once", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills race");
    const [left, right] = await Promise.all([
      folderService(ctx.db).ensureBundledCategory(company.companyId, "Race Category"),
      folderService(ctx.db).ensureBundledCategory(company.companyId, "Race Category"),
    ]);
    expect(left.id).toBe(right.id);
    const rows = await bundledFolders(company.companyId);
    expect(rows.filter((row) => row.systemKey === "bundled:race-category")).toHaveLength(1);
    expect(rows.filter((row) => row.systemKey === "bundled")).toHaveLength(1);

    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
    await Promise.all([
      request(app).get(`/api/companies/${company.companyId}/skills`).expect(200),
      request(app).get(`/api/companies/${company.companyId}/skills`).expect(200),
    ]);
    const systemKeys = (await bundledFolders(company.companyId)).map((row) => row.systemKey);
    expect(new Set(systemKeys).size).toBe(systemKeys.length);
  }, 60_000);

  it("still renames a changed category and prunes an empty one under the lock", async () => {
    const statements = meter();
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "Skills repair");
      const svc = folderService(ctx.db);
      const locked = async (write: () => Promise<unknown>) => {
        const before = statements.read();
        statements.startLog();
        await write();
        const log = statements.stopLog();
        const lockIndex = log.findIndex((entry) => /pg_advisory_xact_lock/.test(entry.sql));
        const writes = log.filter((entry) => /^\s*(insert|update|delete)\b/i.test(entry.sql));
        return {
          transactions: statements.read().transactions - before.transactions,
          lockedBeforeWrite: lockIndex >= 0 && writes.every((entry) => entry.inTransaction && log.indexOf(entry) > lockIndex),
          writes: writes.length,
        };
      };

      const created = await locked(() => svc.ensureBundledCategory(company.companyId, "Repair Category"));
      expect(created).toMatchObject({ transactions: 1, lockedBeforeWrite: true });
      expect(created.writes).toBeGreaterThan(0);
      const [category] = (await bundledFolders(company.companyId)).filter((row) => row.systemKey === "bundled:repair-category");
      await ctx.db.update(folders).set({ name: "Renamed by hand" }).where(eq(folders.id, category!.id));
      const renamed = await locked(() => svc.ensureBundledCategory(company.companyId, "Repair Category"));
      expect(renamed).toMatchObject({ transactions: 1, lockedBeforeWrite: true, writes: 1 });
      expect((await bundledFolders(company.companyId)).find((row) => row.id === category!.id)?.name).toBe("Repair Category");

      expect(await locked(() => svc.pruneEmptyBundledCategories(company.companyId, ["Repair Category"])))
        .toEqual({ transactions: 0, lockedBeforeWrite: false, writes: 0 });
      expect((await bundledFolders(company.companyId)).map((row) => row.id)).toContain(category!.id);
      expect(await locked(() => svc.pruneEmptyBundledCategories(company.companyId, [])))
        .toEqual({ transactions: 1, lockedBeforeWrite: true, writes: 1 });
      expect((await bundledFolders(company.companyId)).map((row) => row.id)).not.toContain(category!.id);
    } finally {
      statements.uninstall();
    }
  }, 60_000);

  it("retries bundled skill and release disk reads after a transient filesystem error", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills transient retry");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
    const transientCwd = `${process.cwd()}/nonexistent-transient-${randomUUID()}`;
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(transientCwd);
    const originalStat = fs.stat.bind(fs);
    const originalReadFile = fs.readFile.bind(fs);
    const statSpy = vi.spyOn(fs, "stat").mockImplementation((async (targetPath: Parameters<typeof fs.stat>[0], ...rest: unknown[]) => {
      if (String(targetPath).endsWith("/skills")) {
        const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
        throw error;
      }
      return (originalStat as (...args: unknown[]) => ReturnType<typeof fs.stat>)(targetPath, ...rest);
    }) as typeof fs.stat);
    const readFileSpy = vi.spyOn(fs, "readFile").mockImplementation((async (targetPath: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      if (String(targetPath).endsWith("/releases.json")) {
        const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
        throw error;
      }
      return (originalReadFile as (...args: unknown[]) => ReturnType<typeof fs.readFile>)(targetPath, ...rest);
    }) as typeof fs.readFile);

    try {
      const svc = companySkillService(ctx.db);
      await expect(svc.syncBundledSkills(company.companyId)).rejects.toThrow("permission denied");
      const degraded = await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      expect(degraded.body.map((item: { key: string }) => item.key)).toEqual([]);

      statSpy.mockRestore();
      readFileSpy.mockRestore();
      await svc.syncBundledSkills(company.companyId);

      const recovered = await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      const keys = recovered.body.map((item: { key: string }) => item.key);
      expect(keys).toContain("paperclipai/paperclip/paperclip");
      expect(keys.length).toBeGreaterThan(1);

      const paperclipSkill = recovered.body.find((item: { key: string }) => item.key === "paperclipai/paperclip/paperclip");
      const releaseVersions = await ctx.db
        .select({ releaseId: companySkillVersions.releaseId })
        .from(companySkillVersions)
        .where(and(
          eq(companySkillVersions.companyId, company.companyId),
          eq(companySkillVersions.companySkillId, paperclipSkill.id),
        ));
      expect(releaseVersions.some((row) => row.releaseId !== null)).toBe(true);
    } finally {
      statSpy.mockRestore();
      readFileSpy.mockRestore();
      cwdSpy.mockRestore();
    }
  }, 60_000);

  it("lists assigned and unused linked skills in one read without touching missing sources", async () => {
    const statements = meter();
    const checks = [vi.spyOn(fs, "stat"), vi.spyOn(fs, "lstat"), vi.spyOn(fs, "realpath"), vi.spyOn(fs, "readdir"), vi.spyOn(fs, "readFile")];
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "Skills linked sources");
      const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
      const base = `/api/companies/${company.companyId}/skills`;
      const externalSkills = Array.from({ length: 21 }, (_, index) => {
        const id = randomUUID();
        const slug = `project-scan-skill-${String(index).padStart(2, "0")}`;
        return {
          id,
          companyId: company.companyId,
          key: `local/missing-${index}/${slug}`,
          slug,
          name: `Project Scan Skill ${String(index).padStart(2, "0")}`,
          description: `Scanned workspace skill ${index}`,
          markdown: `---\nname: ${slug}\n---\n\n# ${slug}\n`,
          sourceType: "local_path" as const,
          sourceLocator: `/nonexistent-paperclip-workspace-${company.companyId}/${slug}`,
          trustLevel: "markdown_only" as const,
          compatibility: "compatible" as const,
          fileInventory: [{ path: "SKILL.md", kind: "skill" as const }],
          metadata: { sourceKind: "project_scan" },
        };
      });
      await ctx.db.insert(companySkills).values(externalSkills);
      await ctx.db.insert(agents).values(Array.from({ length: 10 }, (_, index) => ({
        companyId: company.companyId,
        name: `Workspace Agent ${index}`,
        adapterType: "process",
        adapterConfig: {
          paperclipSkillSync: {
            desiredSkills: externalSkills.slice(index * 2, index * 2 + 2).map((skill) => skill.key),
          },
        },
      })));

      const assertList = async (suffix = "") => {
        const before = statements.read();
        statements.startLog();
        const res = await request(app).get(base + suffix).expect(200);
        const log = statements.stopLog();
        const after = statements.read();

        const linked = res.body.filter((item: { key: string }) => item.key.startsWith("local/missing-"));
        expect(linked).toHaveLength(21);
        expect(linked.filter((item: { attachedAgentCount: number }) => item.attachedAgentCount === 1)).toHaveLength(20);
        expect(linked[20].attachedAgentCount).toBe(0);
        expect(res.headers["server-timing"]).toContain("paperclip_skills;dur=");
        expect(res.headers["server-timing"]).not.toContain("skills_refresh");
        expect(after.transactions - before.transactions).toBe(0);
        expect(after.statements - before.statements).toBeLessThanOrEqual(5);
        expect(after.waits - before.waits).toBe(1);
        expect(log.filter(entry => /cost_events|company_skill_versions|pg_advisory|^\s*(insert|update|delete)\b/i.test(entry.sql))).toEqual([]);
        expect(log.filter(entry => /from\s+"agents"/i.test(entry.sql))).toHaveLength(1);
      };

      await assertList();
      await request(app).get(`${base}/categories`).expect(200);
      await assertList("?view=list");
      await request(app).post(base).send({ name: "Another skill", slug: "another-skill", markdown: "# Another skill\n" }).expect(201);
      await assertList();
      for (const check of checks) {
        expect(check.mock.calls.filter(([file]) => String(file).startsWith(`/nonexistent-paperclip-workspace-${company.companyId}`))).toEqual([]);
      }
    } finally {
      for (const check of checks) check.mockRestore();
      statements.uninstall();
    }
  }, 60_000);

  it("combines skill list and unfiltered lastEditor queries into a single DB round-trip wave", async () => {
    const statements = meter();
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "Skills single wave");
      await companySkillService(ctx.db).syncBundledSkills(company.companyId);
      const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

      const created = await request(app)
        .post(`/api/companies/${company.companyId}/skills`)
        .send({
          name: "Overlap Check Skill",
          slug: "overlap-check-skill",
          markdown: "---\nname: Overlap Check Skill\n---\n\n# Overlap Check Skill\n",
        })
        .expect(201);
      expect(created.body.id).toBeTruthy();

      const warmBaseline = await request(app)
        .get(`/api/companies/${company.companyId}/skills`)
        .expect(200);
      const warmLastEditorBaseline = await request(app)
        .get(`/api/companies/${company.companyId}/skills`)
        .query({ include: "lastEditor" })
        .expect(200);
      expect(
        warmLastEditorBaseline.body.find((item: { id: string }) => item.id === created.body.id)?.lastEditor?.kind,
      ).toBe("user");

      const beforeDefault = statements.read();
      const warmDefault = await request(app)
        .get(`/api/companies/${company.companyId}/skills`)
        .expect(200);
      const afterDefault = statements.read();

      expect(warmDefault.body).toEqual(warmBaseline.body);
      expect(afterDefault.transactions - beforeDefault.transactions).toBe(0);
      expect(afterDefault.waits - beforeDefault.waits).toBe(1);

      const beforeLastEditor = statements.read();
      const warmLastEditor = await request(app)
        .get(`/api/companies/${company.companyId}/skills`)
        .query({ include: "lastEditor" })
        .expect(200);
      const afterLastEditor = statements.read();

      expect(warmLastEditor.body).toEqual(warmLastEditorBaseline.body);
      expect(afterLastEditor.transactions - beforeLastEditor.transactions).toBe(0);
      expect(afterLastEditor.waits - beforeLastEditor.waits).toBe(1);

      const coreSkill = warmBaseline.body.find((item: { key: string }) => item.key === "paperclipai/paperclip/paperclip");
      expect(coreSkill?.id).toBeTruthy();
      await ctx.db.delete(companySkills).where(eq(companySkills.id, coreSkill.id));

      const unchanged = await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      expect(unchanged.body.some((item: { id: string }) => item.id === coreSkill.id)).toBe(false);
      await companySkillService(ctx.db).syncBundledSkills(company.companyId);
      const recovered = await request(app)
        .get(`/api/companies/${company.companyId}/skills`)
        .expect(200);
      expect(recovered.body.some((item: { key: string }) => item.key === "paperclipai/paperclip/paperclip")).toBe(true);
    } finally {
      statements.uninstall();
    }
  }, 60_000);
});

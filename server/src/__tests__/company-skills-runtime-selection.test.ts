import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, companySkillSources, companySkills, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, projectAccessMembers, projects, projectSkillSources } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { PAPERCLIP_FEEDBACK_SKILL_KEYS, PAPERCLIP_OPERATIONAL_SKILL_KEY } from "@paperclipai/adapter-utils/server-utils";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getStorageService } from "../storage/index.js";
import { companySkillService } from "../services/company-skills.js";
import { authorizationService, type AuthorizationActor } from "../services/authorization.js";
import { skillAccessService, withSkillActor } from "../services/skill-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("selected runtime skill reconciliation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let cleanupHome: (() => void) | undefined;
  let home: string;
  const previousHome = process.env.PAPERCLIP_HOME;
  const previousPrivacy = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  const companyId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("runtime-skill-selection-");
    db = createDb(database.connectionString);
    ({ home, cleanup: cleanupHome } = createIsolatedTestHome());
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    await db.insert(companies).values({ id: companyId, name: "Runtime selection", issuePrefix: `RS${companyId.slice(0, 6)}` });
    await companySkillService(db).syncBundledSkills(companyId);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    if (previousPrivacy === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacy;
    await database?.cleanup();
    cleanupHome?.();
  });

  it("delivers the real legacy operational selection on cold and repeated reads", async () => {
    for (const phase of ["cold", "warm", "repeated"] as const) {
      const select = vi.spyOn(db, "select");
      const insert = vi.spyOn(db, "insert");
      const update = vi.spyOn(db, "update");
      const cpu = process.cpuUsage();
      const started = performance.now();
      try {
        const entries = await companySkillService(db).listRuntimeSkillEntries(companyId, {
          selectionConfig: { paperclipSkillSync: { desiredSkills: [] } },
          includeLegacy: true,
          snapshotLatest: true,
        });
        console.info(JSON.stringify({ phase, elapsedMs: performance.now() - started,
          cpuMicros: process.cpuUsage(cpu), selectBuilderCalls: select.mock.calls.length,
          insertBuilderCalls: insert.mock.calls.length, updateBuilderCalls: update.mock.calls.length,
          delivered: entries.map(entry => entry.key) }));
        expect(entries.map(entry => entry.key).sort()).toEqual([PAPERCLIP_OPERATIONAL_SKILL_KEY, ...PAPERCLIP_FEEDBACK_SKILL_KEYS].sort());
        expect(entries.every(entry => entry.sourceStatus === "available" && entry.versionId)).toBe(true);
      } finally {
        select.mockRestore();
        insert.mockRestore();
        update.mockRestore();
      }
    }
  }, 30_000);

  it("reuses installed explicit selections without importing the company inventory again", async () => {
    const service = companySkillService(db);
    const initial = await service.listRuntimeSkillEntries(companyId, { includeLegacy:true, snapshotLatest:true });
    expect(initial.length).toBeGreaterThan(0);
    const insert = vi.spyOn(db, "insert"), update = vi.spyOn(db, "update");
    try {
      const selected = await service.listRuntimeSkillEntries(companyId, {
        onlyKeys:new Set([initial[0]!.key]), snapshotLatest:true,
      });
      expect(selected.map(entry => entry.key)).toEqual([initial[0]!.key]);
      expect(selected[0]!.versionId).toBe(initial[0]!.versionId);
      const byName = await service.listRuntimeSkillEntries(companyId, {
        selectionConfig: { paperclipSkillSync: { desiredSkills: [initial[0]!.runtimeName] } },
        snapshotLatest: true,
      });
      expect(byName).toEqual(selected);
      expect(insert).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally { insert.mockRestore(); update.mockRestore(); }
  });

  it("uses the committed bundled version even when a legacy installation path contains different bytes", async () => {
    const service=companySkillService(db);
    const initial=await service.listRuntimeSkillEntries(companyId,{includeLegacy:true,snapshotLatest:true});
    const selected=initial[0]!;
    const old=path.join(home,"previous-installation","skill");
    await fs.mkdir(old,{recursive:true});
    await fs.writeFile(path.join(old,"SKILL.md"),"Old installation content");
    await db.update(companySkills).set({sourceLocator:old}).where(and(eq(companySkills.companyId,companyId),eq(companySkills.key,selected.key)));
    const current=await service.listRuntimeSkillEntries(companyId,{onlyKeys:new Set([selected.key]),snapshotLatest:true});
    expect(await fs.readFile(path.join(current[0]!.source,"SKILL.md"),"utf8")).toBe(await fs.readFile(path.join(selected.source,"SKILL.md"),"utf8"));
    const [row]=await db.select().from(companySkills).where(and(eq(companySkills.companyId,companyId),eq(companySkills.key,selected.key)));
    expect(row!.currentVersionId).toBe(selected.versionId);
    expect(await fs.readFile(path.join(old,"SKILL.md"),"utf8")).toBe("Old installation content");
  });

  it("does not re-authorize each delivered skill version after the selected rows were read", async () => {
    const [agent] = await db.insert(agents).values({ companyId, name: "Versioned runtime reader", adapterType: "codex_local" }).returning();
    await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: agent!.id, membershipRole: "member" });
    const actor: AuthorizationActor = { type: "agent", agentId: agent!.id, companyId, source: "agent_jwt" };
    const installed = await withSkillActor(actor, () => companySkillService(db).listRuntimeSkillEntries(companyId, {
      selectionConfig: { paperclipSkillSync: { desiredSkills: [] } }, includeLegacy: true, snapshotLatest: true,
    }));
    const keys = installed.map(entry => entry.key).reverse();
    const pins = new Map(installed.map(entry => [entry.key, entry.versionId!]));
    const meter = meterDatabaseStatements(db, database.connectionString);
    const probes = [
      vi.spyOn(getStorageService(), "getObject"), vi.spyOn(fs, "lstat"), vi.spyOn(fs, "stat"),
      vi.spyOn(fs, "readFile"), vi.spyOn(fs, "readdir"), vi.spyOn(fs, "mkdir"), vi.spyOn(fs, "writeFile"),
    ];
    try {
      expect(keys.length).toBeGreaterThan(2);
      for (const versionSelections of [undefined, pins, new Map([...pins].slice(0, 1))]) {
        meter.startLog();
        const entries = await withSkillActor(actor, () => companySkillService(db).listRuntimeSkillEntries(companyId, {
          onlyKeys: new Set(keys), versionSelections, admittedVersionsOnly: true,
          selectVersions: async selected => {
            expect(selected.map(entry => entry.key)).toEqual(keys);
            return new Set(keys);
          },
        }));
        const log = meter.stopLog();
        expect(log).toHaveLength(1);
        expect(log[0]!.sql).toMatch(/^select /i);
        expect(log[0]!.sql).not.toMatch(/company_skill_sources|markdown|file_inventory|pg_advisory|for update/i);
        expect(entries.map(entry => entry.versionId)).toEqual(keys.map(key => pins.get(key)));
        expect(entries.every(entry => entry.sourceStatus === "available")).toBe(true);
      }
      expect(meter.read()).toMatchObject({ transactions: 0, waits: 3, statements: 3 });
      for (const probe of probes) expect(probe).not.toHaveBeenCalled();
    } finally {
      meter.uninstall();
      for (const probe of probes) probe.mockRestore();
    }
  }, 30_000);

  it("keeps the pin with its original owner across key reuse and never substitutes the latest version", async () => {
    const tenant = randomUUID();
    await db.insert(companies).values({ id: tenant, name: "Rename", issuePrefix: `RN${tenant.slice(0, 6)}` });
    const service = companySkillService(db);
    const first = await service.createLocalSkill(tenant, { name: "First" });
    await db.update(companySkills).set({ key: first.key + "-renamed" }).where(eq(companySkills.id, first.id));
    const replacement = await service.createLocalSkill(tenant, { name: "Replacement" });
    await db.update(companySkills).set({ key: first.key }).where(eq(companySkills.id, replacement.id));
    const select = (company: string, versionId: string) => service.listRuntimeSkillEntries(company, {
      onlyKeys: new Set([first.key]), versionSelections: new Map([[first.key, versionId]]), admittedVersionsOnly: true,
    });
    expect(await select(tenant, first.currentVersionId!)).toMatchObject([{ key: first.key, versionId: first.currentVersionId }]);
    expect(await select(tenant, randomUUID())).toEqual([]);
    expect(await select(tenant, "not-a-version")).toEqual([]);
    expect(await select(companyId, first.currentVersionId!)).toEqual([]);
  });

  it("bounds project-source authorization work without caching changed permissions", async () => {
    const [agent] = await db.insert(agents).values({ companyId, name: "Selected runtime reader", adapterType: "codex_local" }).returning();
    await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: agent!.id, membershipRole: "member" });
    const actor: AuthorizationActor = { type: "agent", agentId: agent!.id, companyId, source: "agent_jwt" };
    const counts: number[] = [];
    let revoked: { sourceId: string; projectId: string } | undefined;
    for (const count of [5, 75]) {
      const rows = await db.insert(projects).values(Array.from({ length: count }, (_, index) => ({
        id: randomUUID(), companyId, name: `Runtime source ${count}/${index}`, visibility: "private",
      }))).returning();
      const sources = await db.insert(companySkillSources).values(rows.map(row => ({
        id: randomUUID(), companyId, repositoryUrl: `https://github.com/fixture/${row.id}`, fullName: `fixture/${row.id}`,
        trackingRef: "main", accessScope: "projects" as const,
      }))).returning();
      await db.insert(projectSkillSources).values(rows.map((row, index) => ({
        companyId, projectId: row.id, sourceId: sources[index]!.id, repositoryUrl: sources[index]!.repositoryUrl,
        trackingRef: "main", status: "ready" as const,
      })));
      await db.insert(projectAccessMembers).values(rows.filter((_, index) => index % 2 === 0).map(row => ({
        companyId, projectId: row.id, subjectType: "agent", subjectId: agent!.id,
      })));
      revoked = { sourceId: sources[0]!.id, projectId: rows[0]!.id };
      const bindings = await db.select().from(projectSkillSources).where(eq(projectSkillSources.companyId, companyId));
      const expected = new Set<string>();
      for (const binding of bindings) {
        const decision = await authorizationService(db).decide({ actor, action: "project:read",
          resource: { type: "project", companyId, projectId: binding.projectId } });
        if (decision.allowed) expected.add(binding.sourceId!);
      }
      const select = vi.spyOn(db, "select");
      const started = performance.now();
      try {
        const visible = await skillAccessService(db, actor).visibleSourceIds(companyId);
        counts.push(select.mock.calls.length);
        console.info(JSON.stringify({ phase: "actor-source-authorization", projects: bindings.length,
          elapsedMs: performance.now() - started, selectBuilderCalls: select.mock.calls.length }));
        expect(new Set(visible)).toEqual(expected);
      } finally { select.mockRestore(); }
    }
    await db.delete(projectAccessMembers).where(and(eq(projectAccessMembers.projectId, revoked!.projectId),
      eq(projectAccessMembers.subjectId, agent!.id)));
    expect(await skillAccessService(db, actor).visibleSourceIds(companyId)).not.toContain(revoked!.sourceId);
    const select = vi.spyOn(db, "select");
    const runtimeStarted = performance.now();
    try {
      const entries = await withSkillActor(actor, () => companySkillService(db).listRuntimeSkillEntries(companyId, {
        selectionConfig: { paperclipSkillSync: { desiredSkills: [] } }, includeLegacy: true, snapshotLatest: true,
      }));
      console.info(JSON.stringify({ phase: "actor-runtime", projects: 80, elapsedMs: performance.now() - runtimeStarted,
        selectBuilderCalls: select.mock.calls.length }));
      expect(entries.map(entry => entry.key).sort()).toEqual([PAPERCLIP_OPERATIONAL_SKILL_KEY, ...PAPERCLIP_FEEDBACK_SKILL_KEYS].sort());
    } finally { select.mockRestore(); }
    expect(counts[1]).toBeLessThanOrEqual(counts[0]! + 2);
  }, 30_000);
});

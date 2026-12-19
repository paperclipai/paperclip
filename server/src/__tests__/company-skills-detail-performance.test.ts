import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { agents, companySkills, companySkillStars, companySkillVersions } from "@paperclipai/db";
import { companySkillRoutes } from "../routes/company-skills.js";
import { folderService } from "../services/folders.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("skill detail, versions, and file read performance", () => {
  const ctx = useEmbeddedPostgres("company-skills-detail-perf-");
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    await Promise.all(Array.from(cleanupDirs, (dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  function meter() {
    const { host, port } = (ctx.db.$client as unknown as { options: { host: string[]; port: number[] } }).options;
    return meterDatabaseStatements(ctx.db, `postgres://${host[0]}:${port[0]}/skills`);
  }

  async function seedSkillFixture() {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skill Detail Perf");
    const folder = await folderService(ctx.db).create(company.companyId, {
      kind: "skill",
      name: "Writing",
    });

    const skillId = randomUUID();
    const skillKey = `company/${company.companyId}/simplified-english`;
    const versionIds = Array.from({ length: 8 }, () => randomUUID());
    const latestVersionId = versionIds[versionIds.length - 1]!;

    await ctx.db.insert(companySkills).values({
      id: skillId,
      companyId: company.companyId,
      folderId: folder.id,
      key: skillKey,
      slug: "simplified-english",
      name: "Simplified English",
      description: "Clear technical writing guide",
      markdown: "# Simplified English\n\nWrite clearly.\n",
      sourceType: "managed",
      sourceLocator: null,
      trustLevel: "markdown_only",
      compatibility: "compatible",
      currentVersionId: null,
      fileInventory: [
        { path: "SKILL.md", kind: "skill" },
        { path: "references/rules.md", kind: "reference" },
      ],
      metadata: { sourceKind: "managed_local" },
    });

    await ctx.db.insert(companySkillVersions).values(
      versionIds.map((id, index) => ({
        id,
        companyId: company.companyId,
        companySkillId: skillId,
        revisionNumber: index + 1,
        authorUserId: company.actor.userId,
        fileInventory: [
          {
            path: "SKILL.md",
            kind: "skill" as const,
            content: `# Simplified English v${index + 1}\n\nWrite clearly.\n`,
          },
          {
            path: `references/v${index + 1}.md`,
            kind: "reference" as const,
            content: `Reference ${index + 1}`,
          },
        ],
      })),
    );

    await ctx.db
      .update(companySkills)
      .set({ currentVersionId: latestVersionId })
      .where(eq(companySkills.id, skillId));

    // Seed 5 forks with varying version counts (0, 1, 2, 3, 1) to expose N+1 versionCount queries.
    const forkVersionCounts = [0, 1, 2, 3, 1];
    const forkIds = forkVersionCounts.map(() => randomUUID());
    await ctx.db.insert(companySkills).values(
      forkIds.map((forkId, index) => ({
        id: forkId,
        companyId: company.companyId,
        key: `company/${company.companyId}/simplified-english-fork-${index}`,
        slug: `simplified-english-fork-${index}`,
        name: `Simplified English Fork ${index}`,
        description: `Fork ${index}`,
        markdown: `# Fork ${index}\n`,
        sourceType: "managed" as const,
        trustLevel: "markdown_only" as const,
        compatibility: "compatible" as const,
        forkedFromSkillId: skillId,
        metadata: { sourceKind: "managed_local" },
      })),
    );
    const forkVersions = forkIds.flatMap((forkId, forkIndex) =>
      Array.from({ length: forkVersionCounts[forkIndex]! }, (_, versionIndex) => ({
        id: randomUUID(),
        companyId: company.companyId,
        companySkillId: forkId,
        revisionNumber: versionIndex + 1,
        authorUserId: company.actor.userId,
        fileInventory: [{ path: "SKILL.md", kind: "skill" as const, content: `# Fork ${forkIndex} v${versionIndex + 1}\n` }],
      })),
    );
    await ctx.db.insert(companySkillVersions).values(forkVersions);

    await ctx.db.insert(companySkillStars).values({
      companyId: company.companyId,
      companySkillId: skillId,
      userId: company.actor.userId,
    });

    await ctx.db.insert(agents).values({
      id: randomUUID(),
      companyId: company.companyId,
      name: "Technical Writer",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {
        paperclipSkillSync: {
          desiredSkills: [skillKey],
        },
      },
    });

    return {
      company,
      folder,
      skillId,
      skillKey,
      versionIds,
      latestVersionId,
      forkIds,
      forkVersionCounts,
    };
  }

  it("avoids redundant skill lookups and N+1 fork version counts on GET /skills/:skillId", async () => {
    const fixture = await seedSkillFixture();
    const app = routeApp(ctx.db, fixture.company.actor, (db) => companySkillRoutes(db));
    const statements = meter();
    try {
      const before = statements.read();
      statements.startLog();
      const res = await request(app)
        .get(`/api/companies/${fixture.company.companyId}/skills/simplified-english`)
        .expect(200);
      const log = statements.stopLog();
      const after = statements.read();

      expect(res.body.id).toBe(fixture.skillId);
      expect(res.body.folderPath).toBe("writing");
      expect(res.body.starredByCurrentActor).toBe(true);
      expect(res.body.usedByAgents).toEqual([
        expect.objectContaining({ name: "Technical Writer", desired: true, actualState: null }),
      ]);
      expect(res.body.currentVersion).toMatchObject({
        id: fixture.latestVersionId,
        revisionNumber: 8,
        fileInventory: [
          { path: "SKILL.md", kind: "skill" },
          { path: "references/v8.md", kind: "reference" },
        ],
      });
      expect("inlineFileInventory" in res.body.currentVersion).toBe(false);
      expect(res.body.existingForks).toHaveLength(5);
      const divergedByForkId = new Map(
        res.body.existingForks.map((fork: { id: string; diverged: boolean }) => [fork.id, fork.diverged]),
      );
      fixture.forkIds.forEach((forkId, index) => {
        expect(divergedByForkId.get(forkId)).toBe(fixture.forkVersionCounts[index]! > 1);
      });

      const visibilityQueries = log.filter((entry) => /from\s+"company_skill_sources"/i.test(entry.sql));
      const forkVersionCountQueries = log.filter((entry) => /count\(\*\).*from\s+"company_skill_versions"/i.test(entry.sql));
      const versionMetadataQueries = log.filter(
        (entry) => /from\s+"company_skill_versions"/i.test(entry.sql) && !/count\(\*\)/i.test(entry.sql),
      );
      const costEventQueries = log.filter((entry) => /cost_events/i.test(entry.sql));
      const agentQueries = log.filter((entry) => /from\s+"agents"/i.test(entry.sql));

      expect(visibilityQueries.length).toBeLessThanOrEqual(1);
      expect(forkVersionCountQueries.length).toBeLessThanOrEqual(1);
      expect(versionMetadataQueries.length).toBeLessThanOrEqual(1);
      expect(costEventQueries).toHaveLength(0);
      expect(agentQueries).toHaveLength(1);
      expect(agentQueries[0]!.sql).not.toMatch(/runtime_config|metadata|permissions/i);
      expect(after.statements - before.statements).toBeLessThanOrEqual(11);
    } finally {
      statements.uninstall();
    }
  }, 60_000);

  it("avoids redundant skill lookups and N+1 versionInventory queries on GET /skills/:skillId/versions", async () => {
    const fixture = await seedSkillFixture();
    const app = routeApp(ctx.db, fixture.company.actor, (db) => companySkillRoutes(db));
    const statements = meter();
    try {
      const before = statements.read();
      statements.startLog();
      const res = await request(app)
        .get(`/api/companies/${fixture.company.companyId}/skills/simplified-english/versions`)
        .expect(200);
      const log = statements.stopLog();
      const after = statements.read();

      expect(res.body).toHaveLength(8);
      expect(res.body.map((item: { revisionNumber: number }) => item.revisionNumber)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
      expect(res.body[0].fileInventory).toEqual([
        { path: "SKILL.md", kind: "skill" },
        { path: "references/v8.md", kind: "reference" },
      ]);
      expect("inlineFileInventory" in res.body[0]).toBe(false);
      expect(res.body[7].fileInventory).toEqual([
        { path: "SKILL.md", kind: "skill" },
        { path: "references/v1.md", kind: "reference" },
      ]);

      const versionQueries = log.filter((entry) => /from\s+"company_skill_versions"/i.test(entry.sql));
      const visibilityQueries = log.filter((entry) => /from\s+"company_skill_sources"/i.test(entry.sql));

      expect(versionQueries.length).toBe(1);
      expect(visibilityQueries.length).toBeLessThanOrEqual(1);
      expect(after.statements - before.statements).toBeLessThanOrEqual(5);
    } finally {
      statements.uninstall();
    }
  }, 60_000);

  it("avoids redundant skill lookup on GET /skills/:skillId/files", async () => {
    const fixture = await seedSkillFixture();
    const app = routeApp(ctx.db, fixture.company.actor, (db) => companySkillRoutes(db));
    const statements = meter();
    try {
      const before = statements.read();
      statements.startLog();
      const res = await request(app)
        .get(`/api/companies/${fixture.company.companyId}/skills/simplified-english/files`)
        .query({ path: "SKILL.md" })
        .expect(200);
      const log = statements.stopLog();
      const after = statements.read();

      expect(res.body).toMatchObject({
        skillId: fixture.skillId,
        versionId: fixture.latestVersionId,
        path: "SKILL.md",
        content: "# Simplified English v8\n\nWrite clearly.\n",
      });

      const skillLookupQueries = log.filter((entry) => /from\s+"company_skills"/i.test(entry.sql));
      const visibilityQueries = log.filter((entry) => /from\s+"company_skill_sources"/i.test(entry.sql));

      expect(skillLookupQueries.length).toBe(1);
      expect(visibilityQueries.length).toBeLessThanOrEqual(1);
      expect(after.statements - before.statements).toBeLessThanOrEqual(6);
    } finally {
      statements.uninstall();
    }
  }, 60_000);

  it("reconciles local_path disk changes on GET /skills/:skillId without serving stale cached rows", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skill Local Reconcile");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
    const skillId = randomUUID();
    const skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-local-reconcile-"));
    cleanupDirs.add(skillDir);
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "# Local Skill\n", "utf8");

    await ctx.db.insert(companySkills).values({
      id: skillId,
      companyId: company.companyId,
      key: `company/${company.companyId}/local-reconcile`,
      slug: "local-reconcile",
      name: "Local Reconcile",
      description: null,
      markdown: "# Local Skill\n",
      sourceType: "local_path",
      sourceLocator: skillDir,
      trustLevel: "markdown_only",
      compatibility: "compatible",
      fileInventory: [{ path: "SKILL.md", kind: "skill" }],
      metadata: { sourceKind: "local_path" },
    });

    await fs.writeFile(path.join(skillDir, "guide.md"), "# Guide\n", "utf8");
    const res = await request(app)
      .get(`/api/companies/${company.companyId}/skills/local-reconcile`)
      .expect(200);
    expect(res.body.fileInventory).toContainEqual({ path: "guide.md", kind: "markdown" });
  }, 60_000);

  it("invalidates request-cached skills when ensureSkillInventoryCurrent removes a missing local_path skill on fork-precheck", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skill Fork Precheck Reconcile");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
    const skillId = randomUUID();
    const skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-local-missing-"));
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "# Ephemeral Local Skill\n", "utf8");

    await ctx.db.insert(companySkills).values({
      id: skillId,
      companyId: company.companyId,
      key: `company/${company.companyId}/ephemeral-local`,
      slug: "ephemeral-local",
      name: "Ephemeral Local",
      description: null,
      markdown: "# Ephemeral Local Skill\n",
      sourceType: "local_path",
      sourceLocator: skillDir,
      trustLevel: "markdown_only",
      compatibility: "compatible",
      fileInventory: [{ path: "SKILL.md", kind: "skill" }],
      metadata: { sourceKind: "local_path" },
    });

    // Remove the external directory before the request so ensureSkillInventoryCurrent deletes the unused row
    // after router.param("skillId") has already resolved and cached it.
    await fs.rm(skillDir, { recursive: true, force: true });

    await request(app)
      .get(`/api/companies/${company.companyId}/skills/ephemeral-local/fork-precheck`)
      .expect(404);
  }, 60_000);

  it("projects skill usage without cost_events scans while preserving terminated/company filtering and pinned versions", async () => {
    const fixture = await seedSkillFixture();
    const otherCompany = await seedCompanyWithBoardAccess(ctx.db, "Other Company");
    const pinnedAgentId = randomUUID();
    const terminatedAgentId = randomUUID();
    const unconfiguredAgentId = randomUUID();

    await ctx.db.insert(agents).values([
      {
        id: pinnedAgentId,
        companyId: fixture.company.companyId,
        name: "Release Reviewer",
        role: "engineer",
        adapterType: "claude_local",
        adapterConfig: {
          paperclipSkillSync: {
            desiredSkills: [{ key: fixture.skillKey, versionId: fixture.latestVersionId }],
          },
        },
      },
      {
        id: terminatedAgentId,
        companyId: fixture.company.companyId,
        name: "Retired Writer",
        role: "engineer",
        status: "terminated",
        adapterType: "process",
        adapterConfig: {
          paperclipSkillSync: {
            desiredSkills: [fixture.skillKey],
          },
        },
      },
      {
        id: unconfiguredAgentId,
        companyId: fixture.company.companyId,
        name: "Plain Agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
      },
      {
        id: randomUUID(),
        companyId: otherCompany.companyId,
        name: "Foreign Agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {
          paperclipSkillSync: {
            desiredSkills: [fixture.skillKey],
          },
        },
      },
    ]);

    const app = routeApp(ctx.db, fixture.company.actor, (db) => companySkillRoutes(db));
    const statements = meter();
    try {
      statements.startLog();
      const res = await request(app)
        .get(`/api/companies/${fixture.company.companyId}/skills/${fixture.skillId}`)
        .expect(200);
      const log = statements.stopLog();

      expect(log.filter((entry) => /cost_events/i.test(entry.sql))).toHaveLength(0);
      expect(res.body.usedByAgents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "Technical Writer",
            urlKey: "technical-writer",
            adapterType: "process",
            desired: true,
            actualState: null,
            versionId: null,
          }),
          expect.objectContaining({
            id: pinnedAgentId,
            name: "Release Reviewer",
            urlKey: "release-reviewer",
            adapterType: "claude_local",
            desired: true,
            actualState: null,
            versionId: fixture.latestVersionId,
          }),
        ]),
      );
      expect(res.body.usedByAgents).toHaveLength(2);
      expect(res.body.attachedAgentCount).toBe(2);
    } finally {
      statements.uninstall();
    }
  }, 60_000);

  it("checks skill existence in listVersions without reading markdown or enriching folderPath", async () => {
    const fixture = await seedSkillFixture();
    const { companySkillService } = await import("../services/company-skills.js");
    const service = companySkillService(ctx.db, {
      actor: {
        type: "board",
        userId: fixture.company.actor.userId,
        companyIds: [fixture.company.companyId],
        isInstanceAdmin: true,
        source: "session",
      },
    });
    const statements = meter();
    try {
      statements.startLog();
      const versions = await service.listVersions(fixture.company.companyId, fixture.skillId);
      const log = statements.stopLog();

      expect(versions).toHaveLength(8);
      const skillQueries = log.filter((entry) => /from\s+"company_skills"/i.test(entry.sql));
      const folderQueries = log.filter((entry) => /from\s+"folders"/i.test(entry.sql));
      expect(skillQueries).toHaveLength(1);
      expect(skillQueries[0]!.sql).not.toMatch(/"markdown"/i);
      expect(folderQueries).toHaveLength(0);
    } finally {
      statements.uninstall();
    }
  }, 60_000);
});

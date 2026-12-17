import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import {
  companySkills,
  companySkillSources,
  projectAccessMembers,
  projects,
  projectSkillSources,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import {
  BUNDLED_AUTOCOMPLETE_REFRESH_COOLDOWN_MS,
  companySkillRoutes,
  findMissingVersionedBundledKeys,
  formatSkillAutocompleteDescription,
  isBundledRefreshCooledDown,
  recordBundledRefreshCooldown,
  SKILL_AUTOCOMPLETE_DESCRIPTION_MAX_CHARS,
  SKILL_AUTOCOMPLETE_DESCRIPTION_SQL_PREFIX_CHARS,
} from "../routes/company-skills.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

function actorRouteApp(db: Db, actor: express.Request["actor"]) {
  const app = express();
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", companySkillRoutes(db));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("GET /api/companies/:companyId/skills?view=autocomplete", () => {
  const ctx = useEmbeddedPostgres("company-skills-autocomplete-route-");

  it("enforces authentication and company access on view=autocomplete", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Authz");

    const unauthApp = actorRouteApp(ctx.db, { type: "none", source: "none" });
    await request(unauthApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(401);

    const otherCompanyBoardApp = routeApp(
      ctx.db,
      {
        type: "board",
        userId: "other-board-user",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [randomUUID()],
        memberships: [],
      },
      (db) => companySkillRoutes(db),
    );
    await request(otherCompanyBoardApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(403);

    const otherCompanyAgentApp = actorRouteApp(ctx.db, {
      type: "agent",
      agentId: randomUUID(),
      companyId: randomUUID(),
      source: "agent_key",
    });
    await request(otherCompanyAgentApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(403);
  }, 60_000);

  it("rejects unsupported view query values with 400", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Invalid View");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=unknown`)
      .expect(400);

    await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete&view=full`)
      .expect(400);
  }, 60_000);

  it("returns only lightweight { id, key, name, slug, description } fields sorted by name and key, supports ETag 304, and seeds unseeded companies", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Autocomplete Projection");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    // Brand-new unseeded company should seed bundled core skills and return lightweight items
    const seededRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);

    expect(Array.isArray(seededRes.body)).toBe(true);
    expect(seededRes.body.length).toBeGreaterThan(0);
    expect(seededRes.headers["cache-control"]).toBe("private, no-cache");
    expect(seededRes.headers.etag).toMatch(/^W\/"/);

    // Conditional revalidation returns 304 Not Modified
    await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .set("If-None-Match", seededRes.headers.etag!)
      .expect(304);

    // Insert custom skills with heavy fields and verify projection + deterministic sort order
    const zetaId = randomUUID();
    const alphaBId = randomUUID();
    const alphaAId = randomUUID();
    await ctx.db.insert(companySkills).values([
      {
        id: zetaId,
        companyId: company.companyId,
        key: `company/${company.companyId}/zeta-skill`,
        slug: "zeta-skill",
        name: "Zeta Skill",
        description: "Last alphabetically",
        markdown: "# Heavy markdown body\n".repeat(100),
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        categories: ["engineering"],
        fileInventory: [{ path: "SKILL.md", kind: "skill" }],
        metadata: { sourceKind: "managed_local", extraPayload: "x".repeat(500) },
      },
      {
        id: alphaBId,
        companyId: company.companyId,
        key: `company/${company.companyId}/aaa-b`,
        slug: "aaa-b",
        name: "AAA Shared Name",
        description: null,
        markdown: "# Heavy B",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
      {
        id: alphaAId,
        companyId: company.companyId,
        key: `company/${company.companyId}/aaa-a`,
        slug: "aaa-a",
        name: "AAA Shared Name",
        description: "First by key tiebreaker",
        markdown: "# Heavy A",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
    ]);

    const res = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);

    const items = res.body as Array<Record<string, unknown>>;
    expect(items.length).toBeGreaterThanOrEqual(3);

    // Every item must contain ONLY the 5 autocomplete fields
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(["description", "id", "key", "name", "slug"]);
      expect(item).not.toHaveProperty("markdown");
      expect(item).not.toHaveProperty("fileInventory");
      expect(item).not.toHaveProperty("metadata");
      expect(item).not.toHaveProperty("attachedAgentCount");
      expect(item).not.toHaveProperty("usedByAgents");
      expect(item).not.toHaveProperty("categories");
    }

    // Verify deterministic (name ASC, key ASC) order
    const idxAlphaA = items.findIndex((item) => item.id === alphaAId);
    const idxAlphaB = items.findIndex((item) => item.id === alphaBId);
    const idxZeta = items.findIndex((item) => item.id === zetaId);
    expect(idxAlphaA).toBeGreaterThanOrEqual(0);
    expect(idxAlphaB).toBe(idxAlphaA + 1);
    expect(idxZeta).toBeGreaterThan(idxAlphaB);
    expect(items[idxAlphaA]).toEqual({
      id: alphaAId,
      key: `company/${company.companyId}/aaa-a`,
      name: "AAA Shared Name",
      slug: "aaa-a",
      description: "First by key tiebreaker",
    });

    // Default GET /skills (without view=autocomplete) still returns full skill objects
    const fullRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills`)
      .expect(200);
    const fullZeta = (fullRes.body as Array<Record<string, unknown>>).find((item) => item.id === zetaId);
    expect(fullZeta).toBeDefined();
    expect(fullZeta).toHaveProperty("sourceType", "local_path");
    expect(fullZeta).toHaveProperty("attachedAgentCount");
  }, 60_000);

  it("collapses whitespace and truncates long descriptions to <= 120 chars on view=autocomplete while preserving full /skills descriptions", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Truncation");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    const longId = randomUUID();
    const whitespaceId = randomUUID();
    const emojiBoundaryId = randomUUID();
    const fullLongDescription =
      "  First paragraph with   irregular\tspacing.\n\nSecond paragraph explaining every single detail of how this skill works in production across multiple lines and repositories so that the full description exceeds two hundred characters easily.  ";
    const emojiDescription = `${"a".repeat(118)}🚀${"b".repeat(20)}`;

    await ctx.db.insert(companySkills).values([
      {
        id: longId,
        companyId: company.companyId,
        key: `company/${company.companyId}/long-desc`,
        slug: "long-desc",
        name: "Long Desc Skill",
        description: fullLongDescription,
        markdown: "# Long",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
      {
        id: whitespaceId,
        companyId: company.companyId,
        key: `company/${company.companyId}/whitespace-desc`,
        slug: "whitespace-desc",
        name: "Whitespace Desc Skill",
        description: "   \n\t  ",
        markdown: "# Whitespace",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
      {
        id: emojiBoundaryId,
        companyId: company.companyId,
        key: `company/${company.companyId}/emoji-desc`,
        slug: "emoji-desc",
        name: "Emoji Desc Skill",
        description: emojiDescription,
        markdown: "# Emoji",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
    ]);

    const autoRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    expect(autoRes.headers.etag).toMatch(/^W\/"/);

    const items = autoRes.body as Array<{ id: string; description: string | null }>;
    const longItem = items.find((item) => item.id === longId);
    const whitespaceItem = items.find((item) => item.id === whitespaceId);
    const emojiItem = items.find((item) => item.id === emojiBoundaryId);

    expect(longItem?.description).toBeTruthy();
    expect(longItem!.description!).not.toMatch(/[\r\n\t]/);
    expect(Array.from(longItem!.description!).length).toBeLessThanOrEqual(120);
    expect(longItem!.description!.endsWith("…")).toBe(true);
    expect(longItem!.description!.startsWith("First paragraph with irregular spacing. Second paragraph")).toBe(true);

    expect(whitespaceItem?.description).toBeNull();

    expect(emojiItem?.description).toBe(`${"a".repeat(118)}🚀…`);
    expect(Array.from(emojiItem!.description!).length).toBe(120);

    // Weak ETag matches the truncated autocomplete payload
    await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .set("If-None-Match", autoRes.headers.etag!)
      .expect(304);

    // Full /skills endpoint still returns the unmodified full description
    const fullRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills`)
      .expect(200);
    const fullLong = (fullRes.body as Array<{ id: string; description: string | null }>).find(
      (item) => item.id === longId,
    );
    expect(fullLong?.description).toBe(fullLongDescription);
  }, 60_000);

  it("handles leading/heavy whitespace past the SQL prefix cap and exact 120/121/360/361 codepoint boundaries", async () => {
    // Direct unit checks on formatSkillAutocompleteDescription boundaries
    const exact120 = "a".repeat(SKILL_AUTOCOMPLETE_DESCRIPTION_MAX_CHARS);
    expect(formatSkillAutocompleteDescription(exact120, { boundedPrefix: true })).toEqual({
      preview: exact120,
      needsFullFallback: false,
    });

    const exact121 = "a".repeat(SKILL_AUTOCOMPLETE_DESCRIPTION_MAX_CHARS + 1);
    expect(formatSkillAutocompleteDescription(exact121, { boundedPrefix: true })).toEqual({
      preview: `${"a".repeat(SKILL_AUTOCOMPLETE_DESCRIPTION_MAX_CHARS - 1)}…`,
      needsFullFallback: false,
    });

    const exact360Collapsible = `${" ".repeat(300)}${"b".repeat(60)}`;
    expect(exact360Collapsible.length).toBe(SKILL_AUTOCOMPLETE_DESCRIPTION_SQL_PREFIX_CHARS);
    expect(formatSkillAutocompleteDescription(exact360Collapsible, { boundedPrefix: true })).toEqual({
      preview: "b".repeat(60),
      needsFullFallback: false,
    });

    const over360WhitespaceOnlyPrefix = `${" ".repeat(361)}`;
    expect(formatSkillAutocompleteDescription(over360WhitespaceOnlyPrefix, { boundedPrefix: true })).toEqual({
      preview: null,
      needsFullFallback: true,
    });

    // End-to-end HTTP checks proving the fallback path recovers visible text after >360 spaces
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Whitespace Fallback");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    const leading400Id = randomUUID();
    const mixed111Id = randomUUID();
    const mixedOver120Id = randomUUID();
    const spacesOnly400Id = randomUUID();

    await ctx.db.insert(companySkills).values([
      {
        id: leading400Id,
        companyId: company.companyId,
        key: `company/${company.companyId}/leading-400`,
        slug: "leading-400",
        name: "Leading 400 Spaces",
        description: `${" ".repeat(400)}Visible text after leading spaces`,
        markdown: "# Leading",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
      {
        id: mixed111Id,
        companyId: company.companyId,
        key: `company/${company.companyId}/mixed-111`,
        slug: "mixed-111",
        name: "Mixed 111",
        description: `${" ".repeat(300)}${"X".repeat(60)} ${"Y".repeat(50)}`,
        markdown: "# Mixed 111",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
      {
        id: mixedOver120Id,
        companyId: company.companyId,
        key: `company/${company.companyId}/mixed-over-120`,
        slug: "mixed-over-120",
        name: "Mixed Over 120",
        description: `${" ".repeat(300)}${"X".repeat(60)} ${"Y".repeat(70)}`,
        markdown: "# Mixed Over 120",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
      {
        id: spacesOnly400Id,
        companyId: company.companyId,
        key: `company/${company.companyId}/spaces-only-400`,
        slug: "spaces-only-400",
        name: "Spaces Only 400",
        description: " ".repeat(400),
        markdown: "# Spaces Only",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
      },
    ]);

    const res = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    const items = res.body as Array<{ id: string; description: string | null }>;

    expect(items.find((item) => item.id === leading400Id)?.description).toBe("Visible text after leading spaces");
    expect(items.find((item) => item.id === mixed111Id)?.description).toBe(`${"X".repeat(60)} ${"Y".repeat(50)}`);
    expect(items.find((item) => item.id === mixedOver120Id)?.description).toBe(`${"X".repeat(60)} ${"Y".repeat(58)}…`);
    expect(items.find((item) => item.id === spacesOnly400Id)?.description).toBeNull();
  }, 60_000);

  it("enforces project-scoped skill source visibility on view=autocomplete", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Visibility");

    // Create a private project that a non-admin member user cannot read
    const [privateProject] = await ctx.db
      .insert(projects)
      .values({
        companyId: company.companyId,
        name: "Secret Project",
        status: "in_progress",
        visibility: "private",
      })
      .returning();

    const [restrictedSource] = await ctx.db
      .insert(companySkillSources)
      .values({
        companyId: company.companyId,
        repositoryUrl: "https://github.com/example/private-skills",
        fullName: "example/private-skills",
        trackingRef: "main",
        accessScope: "projects",
        enabled: true,
        automaticUpdates: false,
      })
      .returning();

    await ctx.db.insert(projectSkillSources).values({
      companyId: company.companyId,
      projectId: privateProject!.id,
      sourceId: restrictedSource!.id,
      repositoryUrl: restrictedSource!.repositoryUrl,
      trackingRef: restrictedSource!.trackingRef,
      active: true,
      status: "ready",
    });

    const publicSkillId = randomUUID();
    const secretSkillId = randomUUID();
    await ctx.db.insert(companySkills).values([
      {
        id: publicSkillId,
        companyId: company.companyId,
        key: `company/${company.companyId}/public-skill`,
        slug: "public-skill",
        name: "Public Skill",
        description: "Visible to all company members",
        markdown: "# Public",
        sourceType: "local_path",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        metadata: { sourceKind: "managed_local" },
        accessSourceId: null,
      },
      {
        id: secretSkillId,
        companyId: company.companyId,
        key: `company/${company.companyId}/secret-project-skill`,
        slug: "secret-project-skill",
        name: "Secret Project Skill",
        description: "Restricted to private project members",
        markdown: "# Secret",
        sourceType: "github",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        accessSourceId: restrictedSource!.id,
      },
    ]);

    // Non-admin company board member without access to privateProject
    const restrictedMemberActor = {
      type: "board" as const,
      userId: "member-without-project-access",
      source: "session" as const,
      isInstanceAdmin: false,
      companyIds: [company.companyId],
      memberships: [{ companyId: company.companyId, membershipRole: "member", status: "active" }],
    };
    const restrictedApp = routeApp(ctx.db, restrictedMemberActor, (db) => companySkillRoutes(db));

    const autoRes = await request(restrictedApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    const autoIds = (autoRes.body as Array<{ id: string }>).map((item) => item.id);
    expect(autoIds).toContain(publicSkillId);
    expect(autoIds).not.toContain(secretSkillId);

    // Matches full list visibility boundary
    const fullRes = await request(restrictedApp)
      .get(`/api/companies/${company.companyId}/skills`)
      .expect(200);
    const fullIds = (fullRes.body as Array<{ id: string }>).map((item) => item.id);
    expect(fullIds).toContain(publicSkillId);
    expect(fullIds).not.toContain(secretSkillId);

    // Project member with access to privateProject sees both skills
    await ctx.db.insert(projectAccessMembers).values({
      companyId: company.companyId,
      projectId: privateProject!.id,
      subjectType: "user",
      subjectId: company.actor.userId!,
    });
    const memberApp = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
    const memberRes = await request(memberApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    const memberIds = (memberRes.body as Array<{ id: string }>).map((item) => item.id);
    expect(memberIds).toContain(publicSkillId);
    expect(memberIds).toContain(secretSkillId);

    // Cleanup check: removing all skills from another actor's view doesn't leak
    await ctx.db.delete(companySkills).where(eq(companySkills.id, publicSkillId));
    const afterDeleteRes = await request(restrictedApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    const afterDeleteIds = (afterDeleteRes.body as Array<{ id: string }>).map((item) => item.id);
    expect(afterDeleteIds).not.toContain(secretSkillId);
  }, 60_000);

  it("repairs missing bundled skills for an existing company on view=autocomplete", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Bundled Repair");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    // Seed an existing company with a custom skill (non-empty company_skills table)
    // and without bundled skills, simulating an upgrade that introduces a bundled skill
    const customSkillId = randomUUID();
    await ctx.db.insert(companySkills).values({
      id: customSkillId,
      companyId: company.companyId,
      key: `company/${company.companyId}/existing-custom-skill`,
      slug: "existing-custom-skill",
      name: "Existing Custom Skill",
      description: "Already present before upgrade",
      markdown: "# Existing",
      sourceType: "local_path",
      trustLevel: "markdown_only",
      compatibility: "compatible",
      metadata: { sourceKind: "managed_local" },
    });

    const res = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);

    const keys = (res.body as Array<{ key: string }>).map((item) => item.key);
    expect(keys).toContain(`company/${company.companyId}/existing-custom-skill`);
    expect(keys).toContain("paperclipai/paperclip/paperclip");
    expect(keys).toContain("paperclipai/paperclip/first-task");

    // Also repairs when a single bundled skill is missing from an already-seeded company
    await ctx.db
      .delete(companySkills)
      .where(eq(companySkills.key, "paperclipai/paperclip/first-task"));

    const repairedRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    const repairedKeys = (repairedRes.body as Array<{ key: string }>).map((item) => item.key);
    expect(repairedKeys).toContain("paperclipai/paperclip/first-task");
  }, 60_000);

  it("does not trigger synchronous refreshInventory loop when bundled skills are hidden by visibilityCondition", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Restricted Bundled");
    const adminApp = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    // Seed bundled skills once via board admin
    const initialRes = await request(adminApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    const initialKeys = (initialRes.body as Array<{ key: string }>).map((item) => item.key);
    expect(initialKeys).toContain("paperclipai/paperclip/first-task");

    // Restrict a bundled skill to a private project so non-member actors cannot see it
    const [privateProject] = await ctx.db
      .insert(projects)
      .values({
        companyId: company.companyId,
        name: "Private Bundled Project",
        status: "in_progress",
        visibility: "private",
      })
      .returning();

    const [restrictedSource] = await ctx.db
      .insert(companySkillSources)
      .values({
        companyId: company.companyId,
        repositoryUrl: "https://github.com/example/private-bundled",
        fullName: "example/private-bundled",
        trackingRef: "main",
        accessScope: "projects",
        enabled: true,
        automaticUpdates: false,
      })
      .returning();

    await ctx.db.insert(projectSkillSources).values({
      companyId: company.companyId,
      projectId: privateProject!.id,
      sourceId: restrictedSource!.id,
      repositoryUrl: restrictedSource!.repositoryUrl,
      trackingRef: restrictedSource!.trackingRef,
      active: true,
      status: "ready",
    });

    await ctx.db
      .update(companySkills)
      .set({ accessSourceId: restrictedSource!.id })
      .where(
        and(
          eq(companySkills.companyId, company.companyId),
          eq(companySkills.key, "paperclipai/paperclip/first-task"),
        ),
      );

    const restrictedMemberActor = {
      type: "board" as const,
      userId: "member-without-bundled-access",
      source: "session" as const,
      isInstanceAdmin: false,
      companyIds: [company.companyId],
      memberships: [{ companyId: company.companyId, membershipRole: "member", status: "active" }],
    };
    const restrictedApp = routeApp(ctx.db, restrictedMemberActor, (db) => companySkillRoutes(db));

    const restrictedRes = await request(restrictedApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    const restrictedKeys = (restrictedRes.body as Array<{ key: string }>).map((item) => item.key);
    expect(restrictedKeys).not.toContain("paperclipai/paperclip/first-task");
    expect(restrictedRes.headers["server-timing"]).toContain("skills_refresh;dur=0.0");

    // Second request also skips refreshInventory cleanly
    const secondRes = await request(restrictedApp)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    expect(secondRes.headers["server-timing"]).toContain("skills_refresh;dur=0.0");
  }, 60_000);

  it("enforces per-Db bundled refresh cooldown, bypasses for a newly missing key, and retries after expiry", async () => {
    // Unit-level cooldown semantics
    const fakeDb = {};
    const t0 = 1_000_000;
    expect(
      findMissingVersionedBundledKeys(
        [{ key: "paperclipai/paperclip/first-task", currentVersionId: null }],
        ["paperclipai/paperclip/first-task"],
      ),
    ).toEqual(["paperclipai/paperclip/first-task"]);

    recordBundledRefreshCooldown(fakeDb, "company-a", ["paperclipai/paperclip/first-task"], t0);
    expect(isBundledRefreshCooledDown(fakeDb, "company-a", ["paperclipai/paperclip/first-task"], t0 + 1_000)).toBe(true);
    expect(
      isBundledRefreshCooledDown(
        fakeDb,
        "company-a",
        ["paperclipai/paperclip/first-task", "paperclipai/paperclip/paperclip"],
        t0 + 1_000,
      ),
    ).toBe(false);
    expect(
      isBundledRefreshCooledDown(
        fakeDb,
        "company-a",
        ["paperclipai/paperclip/first-task"],
        t0 + BUNDLED_AUTOCOMPLETE_REFRESH_COOLDOWN_MS,
      ),
    ).toBe(false);

    // End-to-end HTTP route verification
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Refresh Cooldown");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    // Seed company initially
    await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);

    // Remove first-task and record active cooldown (simulating a refresh that left it missing/unversioned)
    await ctx.db
      .delete(companySkills)
      .where(
        and(
          eq(companySkills.companyId, company.companyId),
          eq(companySkills.key, "paperclipai/paperclip/first-task"),
        ),
      );
    recordBundledRefreshCooldown(ctx.db, company.companyId, ["paperclipai/paperclip/first-task"], Date.now());

    // 1. Repeated request for the same cooled-down key skips refreshInventory
    const cooledRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    expect(cooledRes.headers["server-timing"]).toContain("skills_refresh;dur=0.0");
    expect((cooledRes.body as Array<{ key: string }>).map((s) => s.key)).not.toContain(
      "paperclipai/paperclip/first-task",
    );

    // 2. Deleting a DIFFERENT bundled key bypasses the cooldown and repairs immediately
    await ctx.db
      .delete(companySkills)
      .where(
        and(
          eq(companySkills.companyId, company.companyId),
          eq(companySkills.key, "paperclipai/paperclip/paperclip"),
        ),
      );
    const bypassedRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    const bypassedKeys = (bypassedRes.body as Array<{ key: string }>).map((s) => s.key);
    expect(bypassedKeys).toContain("paperclipai/paperclip/first-task");
    expect(bypassedKeys).toContain("paperclipai/paperclip/paperclip");

    // 3. Expired cooldown allows another refresh attempt and repairs the missing key
    await ctx.db
      .delete(companySkills)
      .where(
        and(
          eq(companySkills.companyId, company.companyId),
          eq(companySkills.key, "paperclipai/paperclip/first-task"),
        ),
      );
    recordBundledRefreshCooldown(
      ctx.db,
      company.companyId,
      ["paperclipai/paperclip/first-task"],
      Date.now() - BUNDLED_AUTOCOMPLETE_REFRESH_COOLDOWN_MS - 1,
    );
    const expiredRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=autocomplete`)
      .expect(200);
    expect((expiredRes.body as Array<{ key: string }>).map((s) => s.key)).toContain(
      "paperclipai/paperclip/first-task",
    );
  }, 60_000);
});

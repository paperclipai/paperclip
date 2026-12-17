import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  agents,
  companySkills,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { companySkillRoutes } from "../routes/company-skills.js";
import {
  formatSkillListDescription,
  SKILL_LIST_DESCRIPTION_MAX_CHARS,
  SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS,
} from "../services/company-skills-list-view.js";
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

describe("formatSkillListDescription", () => {
  it("returns null for null or whitespace-only descriptions", () => {
    expect(formatSkillListDescription(null)).toEqual({ preview: null, needsFullFallback: false });
    expect(formatSkillListDescription("   \n\t  ")).toEqual({ preview: null, needsFullFallback: false });
  });

  it("collapses whitespace and truncates long descriptions to <= 280 chars without splitting surrogate pairs", () => {
    const emojiInput = `${"a".repeat(SKILL_LIST_DESCRIPTION_MAX_CHARS - 2)}🚀${"b".repeat(40)}`;
    const result = formatSkillListDescription(emojiInput);
    expect(result.needsFullFallback).toBe(false);
    expect(result.preview).not.toBeNull();
    expect(Array.from(result.preview!).length).toBeLessThanOrEqual(SKILL_LIST_DESCRIPTION_MAX_CHARS);
    expect(result.preview!.endsWith("…")).toBe(true);
    expect(result.preview!).toContain("🚀");
  });

  it("requests full fallback when bounded SQL prefix is consumed by heavy leading whitespace", () => {
    const raw = `${" ".repeat(SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS + 20)}Actual summary text after whitespace`;
    const bounded = formatSkillListDescription(
      raw.slice(0, SKILL_LIST_DESCRIPTION_SQL_PREFIX_CHARS + 1),
      { boundedPrefix: true },
    );
    expect(bounded.needsFullFallback).toBe(true);

    const full = formatSkillListDescription(raw);
    expect(full).toEqual({
      preview: "Actual summary text after whitespace",
      needsFullFallback: false,
    });
  });
});

describeEmbeddedPostgres("GET /api/companies/:companyId/skills?view=list", () => {
  const ctx = useEmbeddedPostgres("company-skills-list-view-");

  it("enforces authentication, company access, and rejects unknown view values with 400", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills List Authz");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    const unauthApp = actorRouteApp(ctx.db, { type: "none", source: "none" });
    await request(unauthApp)
      .get(`/api/companies/${company.companyId}/skills?view=list`)
      .expect(401);

    const otherCompanyApp = routeApp(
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
    await request(otherCompanyApp)
      .get(`/api/companies/${company.companyId}/skills?view=list`)
      .expect(403);

    await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=invalid`)
      .expect(400);

    await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=list&view=autocomplete`)
      .expect(400);
  }, 60_000);

  it("omits fileInventory, truncates descriptions cleanly (including heavy leading whitespace), preserves card/source/catalog/agent-count fields, and leaves default GET /skills unchanged", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Slim List");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    const catalogSkillId = randomUUID();
    const githubSkillId = randomUUID();
    const whitespaceSkillId = randomUUID();
    const catalogKey = `company/${company.companyId}/catalog-heavy`;
    const githubKey = `company/${company.companyId}/github-heavy`;
    const whitespaceKey = `company/${company.companyId}/whitespace-heavy`;

    const heavyInventory = Array.from({ length: 40 }, (_, index) => ({
      path: index === 0 ? "SKILL.md" : `references/doc-${index}.md`,
      kind: index === 0 ? "skill" : "reference",
    }));
    const longDescription =
      "First sentence describing this skill clearly. " +
      "Additional operational context that stretches well beyond two hundred and eighty characters ".repeat(6);
    const leadingWhitespaceDescription = `${" \n\t".repeat(320)}Recovered summary after heavy leading whitespace`;

    await ctx.db.insert(companySkills).values([
      {
        id: catalogSkillId,
        companyId: company.companyId,
        key: catalogKey,
        slug: "catalog-heavy",
        name: "Catalog Heavy Skill",
        description: longDescription,
        tagline: "Fast catalog skill",
        authorName: "Paperclip Team",
        iconUrl: "https://example.com/icon.png",
        color: "#22aa88",
        categories: ["engineering", "ops"],
        markdown: "# Heavy\n".repeat(100),
        sourceType: "catalog",
        sourceLocator: "paperclip/catalog-heavy",
        sourceRef: "v1.2.3",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        fileInventory: heavyInventory,
        metadata: {
          catalogKind: "optional",
          originHash: "abc123def456",
          packageName: "@paperclipai/skills-catalog",
          packageVersion: "1.2.3",
          hugeUnusedBlob: "x".repeat(4000),
        },
      },
      {
        id: githubSkillId,
        companyId: company.companyId,
        key: githubKey,
        slug: "github-heavy",
        name: "GitHub Heavy Skill",
        description: "Concise GitHub skill description",
        markdown: "# GitHub\n".repeat(50),
        sourceType: "github",
        sourceLocator: "https://github.com/acme/widgets",
        sourceRef: "main",
        trustLevel: "assets",
        compatibility: "compatible",
        fileInventory: heavyInventory,
        metadata: {
          owner: "acme",
          repo: "widgets",
          unusedNested: { data: "y".repeat(2000) },
        },
      },
      {
        id: whitespaceSkillId,
        companyId: company.companyId,
        key: whitespaceKey,
        slug: "whitespace-heavy",
        name: "Whitespace Heavy Skill",
        description: leadingWhitespaceDescription,
        markdown: "# Whitespace",
        sourceType: "managed",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        fileInventory: [{ path: "SKILL.md", kind: "skill" }],
        metadata: { sourceKind: "managed_local" },
      },
    ]);

    await ctx.db.insert(agents).values({
      id: randomUUID(),
      companyId: company.companyId,
      name: "Skill Consumer Agent",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {
        paperclipSkillSync: {
          desiredSkills: [catalogKey, githubKey],
        },
      },
    });

    const slimRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=list`)
      .expect(200);

    expect(slimRes.headers["cache-control"]).toBe("private, no-cache");
    expect(slimRes.headers.etag).toMatch(/^W\/"/);

    const slimItems = slimRes.body as Array<Record<string, unknown>>;
    const slimCatalog = slimItems.find((item) => item.id === catalogSkillId);
    const slimGithub = slimItems.find((item) => item.id === githubSkillId);
    const slimWhitespace = slimItems.find((item) => item.id === whitespaceSkillId);

    expect(slimCatalog).toBeDefined();
    expect(slimCatalog!.fileInventory).toEqual([]);
    expect(typeof slimCatalog!.description).toBe("string");
    expect(Array.from(slimCatalog!.description as string).length).toBeLessThanOrEqual(SKILL_LIST_DESCRIPTION_MAX_CHARS);
    expect((slimCatalog!.description as string).endsWith("…")).toBe(true);
    expect(slimCatalog).toMatchObject({
      id: catalogSkillId,
      companyId: company.companyId,
      key: catalogKey,
      slug: "catalog-heavy",
      name: "Catalog Heavy Skill",
      tagline: "Fast catalog skill",
      authorName: "Paperclip Team",
      iconUrl: "https://example.com/icon.png",
      color: "#22aa88",
      categories: ["engineering", "ops"],
      sourceType: "catalog",
      sourceLocator: "paperclip/catalog-heavy",
      sourceRef: "v1.2.3",
      sourceBadge: "catalog",
      sourceLabel: "paperclip/catalog-heavy",
      catalogKind: "optional",
      originHash: "abc123def456",
      packageName: "@paperclipai/skills-catalog",
      packageVersion: "1.2.3",
      trustLevel: "markdown_only",
      compatibility: "compatible",
      editable: false,
      attachedAgentCount: 1,
    });

    expect(slimGithub).toBeDefined();
    expect(slimGithub!.fileInventory).toEqual([]);
    expect(slimGithub).toMatchObject({
      id: githubSkillId,
      sourceType: "github",
      sourceBadge: "github",
      sourceLabel: "acme/widgets",
      attachedAgentCount: 1,
      description: "Concise GitHub skill description",
    });

    expect(slimWhitespace).toBeDefined();
    expect(slimWhitespace!.fileInventory).toEqual([]);
    expect(slimWhitespace!.description).toBe("Recovered summary after heavy leading whitespace");

    // Default GET /skills (no view param) remains 100% unchanged: full fileInventory and full description
    const fullRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills`)
      .expect(200);
    const fullItems = fullRes.body as Array<Record<string, unknown>>;
    const fullCatalog = fullItems.find((item) => item.id === catalogSkillId);
    expect(fullCatalog).toBeDefined();
    expect((fullCatalog!.fileInventory as unknown[]).length).toBe(40);
    expect(fullCatalog!.description).toBe(longDescription);
    expect(fullCatalog!.attachedAgentCount).toBe(1);

    // Server search on view=list&q=... matches words beyond the 280-char display truncation
    // while still returning slim items (empty fileInventory + <= 280-char preview)
    const tailNeedle = "needle-beyond-truncation-boundary";
    const tailSkillId = randomUUID();
    await ctx.db.insert(companySkills).values({
      id: tailSkillId,
      companyId: company.companyId,
      key: `company/${company.companyId}/tail-search-skill`,
      slug: "tail-search-skill",
      name: "Tail Search Skill",
      description: `${"Summary padding text ".repeat(25)} ${tailNeedle}`,
      markdown: "# Tail",
      sourceType: "managed",
      trustLevel: "markdown_only",
      compatibility: "compatible",
      fileInventory: heavyInventory,
      metadata: { sourceKind: "managed_local" },
    });

    const searchRes = await request(app)
      .get(`/api/companies/${company.companyId}/skills?view=list&q=${encodeURIComponent(tailNeedle)}`)
      .expect(200);
    const searchItems = searchRes.body as Array<Record<string, unknown>>;
    expect(searchItems.map((item) => item.id)).toEqual([tailSkillId]);
    expect(searchItems[0]!.fileInventory).toEqual([]);
    expect(Array.from(searchItems[0]!.description as string).length).toBeLessThanOrEqual(
      SKILL_LIST_DESCRIPTION_MAX_CHARS,
    );
  }, 60_000);

  it("preserves full metadata and fileInventory during local_path reconciliation in view=list mode", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills Slim Local Reconcile");
    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));

    const tempSkillDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-slim-local-"));
    try {
      await writeFile(path.join(tempSkillDir, "SKILL.md"), "---\nname: Local Reconcile\n---\n# Local\n");
      await writeFile(path.join(tempSkillDir, "extra.md"), "# Extra\n");

      const localSkillId = randomUUID();
      await ctx.db.insert(companySkills).values({
        id: localSkillId,
        companyId: company.companyId,
        key: `company/${company.companyId}/local-reconcile`,
        slug: "local-reconcile",
        name: "Local Reconcile",
        description: "Local path skill",
        markdown: "# Local",
        sourceType: "local_path",
        sourceLocator: tempSkillDir,
        trustLevel: "markdown_only",
        compatibility: "compatible",
        fileInventory: [{ path: "SKILL.md", kind: "skill" }],
        metadata: {
          sourceKind: "project_scan",
          projectName: "Alpha",
          workspaceName: "main",
          preservedCustomFlag: "must-not-be-wiped",
        },
      });

      const res = await request(app)
        .get(`/api/companies/${company.companyId}/skills?view=list`)
        .expect(200);
      const slimLocal = (res.body as Array<Record<string, unknown>>).find((item) => item.id === localSkillId);
      expect(slimLocal).toBeDefined();
      expect(slimLocal!.fileInventory).toEqual([]);
      expect(slimLocal!.sourceLabel).toBe("Alpha / main");

      const [persisted] = await ctx.db
        .select({
          metadata: companySkills.metadata,
          fileInventory: companySkills.fileInventory,
        })
        .from(companySkills)
        .where(eq(companySkills.id, localSkillId));
      expect((persisted?.metadata as Record<string, unknown> | null)?.preservedCustomFlag).toBe(
        "must-not-be-wiped",
      );
      expect(Array.isArray(persisted?.fileInventory)).toBe(true);
      expect((persisted?.fileInventory as unknown[]).length).toBeGreaterThanOrEqual(1);
    } finally {
      await rm(tempSkillDir, { recursive: true, force: true });
    }
  }, 60_000);
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executePaperclipScript } from "./run-paperclip-script.js";
import { runInNewContext } from "node:vm";
import { createHash, randomUUID } from "node:crypto";
import {
  companies,
  companySkills,
  companySkillVersions,
  createDb,
} from "@paperclipai/db";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import type { AuthorizationActor } from "../authorization.js";
import {
  SKILL_LIBRARY_SCHEMAS,
  SKILL_LIBRARY_TOOL_DEFINITIONS,
  SkillLibraryReadCache,
  executeSkillLibraryTool,
} from "./native-skill-library-tools.js";

describe("native-skill-library-tools", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>> | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = "00000000-0000-4000-8000-000000000201";
  const actor: AuthorizationActor = {
    type: "board",
    userId: "user-1",
    isInstanceAdmin: true,
    companyIds: [companyId],
  };

  async function seedSkill(input: {
    id?: string;
    key: string;
    slug: string;
    name: string;
    tagline?: string | null;
    description?: string | null;
    categories?: string[];
    installCount?: number;
    markdown?: string;
    appendix?: string;
  }) {
    const skillId = input.id ?? randomUUID();
    const versionId = randomUUID();
    const markdown = input.markdown ?? `# ${input.name}\n\n${input.description ?? ""}`;
    await db.insert(companySkills).values({
      id: skillId,
      companyId,
      key: input.key,
      slug: input.slug,
      name: input.name,
      tagline: input.tagline ?? null,
      description: input.description ?? null,
      categories: input.categories ?? [],
      installCount: input.installCount ?? 0,
      markdown,
      sharingScope: "company",
    });
    await db.insert(companySkillVersions).values({
      id: versionId,
      companyId,
      companySkillId: skillId,
      revisionNumber: 1,
      fileInventory: [
        ...(input.appendix ? [{ path: "guide.md", kind: "markdown", content: input.appendix, encoding: "utf8" } as const] : []),
        {
          path: "SKILL.md",
          kind: "skill",
          content: markdown,
          encoding: "utf8",
        },
      ],
    });
    await db
      .update(companySkills)
      .set({ currentVersionId: versionId })
      .where(
        (await import("drizzle-orm")).eq(companySkills.id, skillId),
      );
    return { skillId, versionId };
  }

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("native-skill-library-tools-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Skill Library Test Co",
      issuePrefix: "SKL",
      issueCounter: 1,
    });

    // Seed a realistic set of skills with non-adjacent terms, taglines, categories,
    // install counts, and long descriptions to test multi-word search and ranking.
    await seedSkill({
      key: "company/fix-slow-queries",
      slug: "fix-slow-queries",
      name: "Fix Slow Queries",
      tagline: "Diagnose and tune PostgreSQL bottlenecks",
      description: "Investigate high-latency SQL query plans in Neon databases. " + "D".repeat(600),
      categories: ["database", "postgres", "performance"],
      installCount: 50,
    });
    await seedSkill({
      key: "company/postgres",
      slug: "postgres",
      name: "Postgres",
      tagline: "General PostgreSQL administration",
      description: "Run psql diagnostics, inspect locks, and analyze slow query logs.",
      categories: ["database"],
      installCount: 5,
    });
    await seedSkill({
      key: "company/postgres-backup",
      slug: "postgres-backup",
      name: "Postgres Backup",
      tagline: "Automated pg_dump and WAL archiving",
      description: "Back up and restore PostgreSQL clusters safely.",
      categories: ["database", "ops"],
      installCount: 100,
    });
    await seedSkill({
      key: "company/query-profiler",
      slug: "query-profiler",
      name: "Query Profiler",
      tagline: "Profile slow SQL statements across engines",
      description: "Supports MySQL and Postgres query plans with explain analyze.",
      categories: ["observability"],
      installCount: 120,
    });
    await seedSkill({
      key: "company/unrelated-design",
      slug: "unrelated-design",
      name: "UI Design System",
      tagline: "Tokens and component guidelines",
      description: "Visual design rules for frontend work.",
      categories: ["design"],
      installCount: 500,
    });
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  it("matches tokenized multi-word queries across name, slug, tagline, categories, and description", async () => {
    const cache = new SkillLibraryReadCache();
    const result = (await executeSkillLibraryTool({
      db,
      companyId,
      tool: "search_skills",
      arguments: { query: "postgres slow query" },
      cache,
      assignedSkillKeys: new Set(["company/fix-slow-queries"]),
      authorize: async () => actor,
    })) as {
      skills: Array<{
        key: string;
        slug: string;
        tagline: string | null;
        categories: string[];
        description: string | null;
        assigned: boolean;
      }>;
      nextCursor: string | null;
    };

    const keys = result.skills.map((skill) => skill.key);
    expect(keys).toContain("company/fix-slow-queries");
    expect(keys).toContain("company/postgres");
    expect(keys).toContain("company/query-profiler");
    expect(keys).not.toContain("company/postgres-backup");
    expect(keys).not.toContain("company/unrelated-design");

    const fixSlow = result.skills.find((skill) => skill.key === "company/fix-slow-queries")!;
    expect(fixSlow.assigned).toBe(true);
    expect(fixSlow.tagline).toBe("Diagnose and tune PostgreSQL bottlenecks");
    expect(fixSlow.categories).toEqual(["database", "postgres", "performance"]);
    expect(fixSlow.description!.length).toBeLessThanOrEqual(400);

    const profiler = result.skills.find((skill) => skill.key === "company/query-profiler")!;
    expect(profiler.assigned).toBe(false);
  });

  it("ranks exact slug/name matches above prefix matches above description matches", async () => {
    const cache = new SkillLibraryReadCache();
    const result = (await executeSkillLibraryTool({
      db,
      companyId,
      tool: "search_skills",
      arguments: { query: "postgres" },
      cache,
      authorize: async () => actor,
    })) as { skills: Array<{ slug: string }> };

    const slugs = result.skills.map((skill) => skill.slug);
    // Exact slug/name "postgres" must rank first despite lower installCount (5 vs 100 vs 120)
    expect(slugs[0]).toBe("postgres");
    // Prefix match "postgres-backup" must rank ahead of non-prefix matches
    expect(slugs[1]).toBe("postgres-backup");
    expect(slugs).toContain("fix-slow-queries");
    expect(slugs).toContain("query-profiler");
  });

  it("paginates ranked search results cleanly via nextCursor without duplicates or gaps", async () => {
    const cache = new SkillLibraryReadCache();
    const allKeys: string[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 5; page += 1) {
      const result = (await executeSkillLibraryTool({
        db,
        companyId,
        tool: "search_skills",
        arguments: { query: "postgres", limit: 2, ...(cursor ? { cursor } : {}) },
        cache,
        authorize: async () => actor,
      })) as { skills: Array<{ key: string }>; nextCursor: string | null };
      allKeys.push(...result.skills.map((skill) => skill.key));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }

    expect(allKeys).toEqual([
      "company/postgres",
      "company/postgres-backup",
      "company/fix-slow-queries",
      "company/query-profiler",
    ]);
  });

  it("lists accessible skills for omitted, empty, and whitespace-only queries and rejects out-of-range cursors", async () => {
    const cache = new SkillLibraryReadCache();
    for (const args of [{}, { query: "" }, { query: "   " }]) {
      const result = (await executeSkillLibraryTool({
        db,
        companyId,
        tool: "search_skills",
        arguments: args,
        cache,
        authorize: async () => actor,
      })) as { skills: Array<{ key: string }>; nextCursor: string | null };
      // Ordered by installCount DESC: unrelated-design (500), query-profiler (120), postgres-backup (100), fix-slow-queries (50), postgres (5)
      expect(result.skills.map((skill) => skill.key)).toEqual([
        "company/unrelated-design",
        "company/query-profiler",
        "company/postgres-backup",
        "company/fix-slow-queries",
        "company/postgres",
      ]);
      expect(result.nextCursor).toBeNull();
    }

    // Empty-query pagination via nextCursor
    const page1 = (await executeSkillLibraryTool({
      db,
      companyId,
      tool: "search_skills",
      arguments: { limit: 2 },
      cache,
      authorize: async () => actor,
    })) as { skills: Array<{ key: string }>; nextCursor: string | null };
    expect(page1.skills.map((skill) => skill.key)).toEqual([
      "company/unrelated-design",
      "company/query-profiler",
    ]);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = (await executeSkillLibraryTool({
      db,
      companyId,
      tool: "search_skills",
      arguments: { limit: 2, cursor: page1.nextCursor! },
      cache,
      authorize: async () => actor,
    })) as { skills: Array<{ key: string }>; nextCursor: string | null };
    expect(page2.skills.map((skill) => skill.key)).toEqual([
      "company/postgres-backup",
      "company/fix-slow-queries",
    ]);

    // Oversized numeric cursor (> PostgreSQL int4 max) must fail cleanly as invalid arguments
    const oversized = await executeSkillLibraryTool({
      db,
      companyId,
      tool: "search_skills",
      arguments: { query: "postgres", cursor: `9999999999:0:${randomUUID()}` },
      cache,
      authorize: async () => actor,
    });
    expect(oversized).toMatchObject({
      outcome: "failed",
      code: "runner_skill_invalid_arguments",
    });
  });

  it("advertises valid initial and pinned load requests", () => {
    const load = SKILL_LIBRARY_TOOL_DEFINITIONS.find(tool => tool.name === "load_skill")!;
    const examples = load.description.split("\n")[0]!.match(/\{[^{}]+\}/g) ?? [];
    expect(examples).toHaveLength(2);
    const [first, next] = examples.map(example => JSON.parse(example));
    for (const args of [first, next]) {
      expect(SKILL_LIBRARY_SCHEMAS.get("load_skill")!.parse(args)).toEqual(args);
    }
    expect(next).toMatchObject({ skill: first.skill, versionId: expect.any(String) });
  });

  it("runs the advertised script against serialized skill pages", async () => {
    const markdown = "A".repeat(23_999) + "🌱 across pages\nlast line";
    const { skillId } = await seedSkill({ key: "company/script", slug: "script", name: "Script", markdown });
    const load = SKILL_LIBRARY_TOOL_DEFINITIONS.find(tool => tool.name === "load_skill")!;
    const example = load.description.match(/```js\n([^]+?)\n```/)?.[1];
    expect(example).toBeDefined();
    const cache = new SkillLibraryReadCache();
    const calls: unknown[] = [];
    const tools = {
      async load_skill(args: unknown) {
        calls.push(args);
        return JSON.stringify(await executeSkillLibraryTool({
          db, companyId, tool: "load_skill", arguments: args, cache, authorize: async () => actor,
        }));
      },
    };
    const run = (skill: string) => runInNewContext(`(async () => { ${example} return lines; })()`, { tools, skill });
    expect(await run(skillId)).toEqual(markdown.split("\n"));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ skill: skillId, versionId: expect.any(String), offset: 23_999 });
    await expect(run(randomUUID())).rejects.toThrow();
  });

  it("runs the Code Mode example with decoded skill pages", async () => {
    const markdown = "A".repeat(24_001) + "\nlast line";
    const { skillId } = await seedSkill({ key: "company/code", slug: "code", name: "Code", markdown });
    const load = SKILL_LIBRARY_TOOL_DEFINITIONS.find(tool => tool.name === "load_skill")!;
    const code = load.description.match(/In run_paperclip_script[^\n]*\n```js\n([^]+?)\n```/)?.[1];
    if (!code) throw Error("Missing Code Mode example");
    const cache = new SkillLibraryReadCache();
    const envelope = await executePaperclipScript({
      tools: [{ name: load.name, description: load.description, readOnly: true }],
      input: { code, args: { skill: skillId }, readOnly: true, timeoutMs: 10000 },
      dispatchToolCall: ({ arguments: args }) => executeSkillLibraryTool({
        db, companyId, tool: "load_skill", arguments: args, cache, authorize: async () => actor,
      }),
    });
    expect(envelope.result).toEqual(markdown.split("\n"));
  }, 15000);

  it("keeps the skill and version when following a reference and paging its text", async () => {
    const appendix = "A".repeat(25_000);
    const { skillId } = await seedSkill({ key: "company/manual", slug: "manual", name: "Manual", appendix });
    const cache = new SkillLibraryReadCache();
    const read = (args: unknown) => executeSkillLibraryTool({
      db, companyId, tool: "load_skill", arguments: args, cache, authorize: async () => actor,
    });
    const file = { path: "guide.md", offset: 0, fileOffset: 0 };
    expect(await read(file)).toMatchObject({ code: "runner_skill_invalid_arguments" });
    type Page = { readArgs: typeof file & { skill: string; versionId: string }; text: string; nextOffset: number };
    const start = await read({ skill: "manual" }) as Page;
    expect(start.readArgs).toMatchObject({ skill: skillId, path: "SKILL.md", versionId: expect.any(String) });
    const page = await read({ ...start.readArgs, path: file.path }) as Page;
    expect(page.readArgs).toEqual({ ...start.readArgs, ...file });
    expect(page.nextOffset).toBe(24_000);
    const end = await read({ ...page.readArgs, offset: page.nextOffset }) as Page;
    expect(page.text + end.text).toBe(appendix);
    expect(await read({ ...page.readArgs, versionId: randomUUID() })).toMatchObject({
      code: "runner_skill_version_not_found",
    });
  });

  it("loads typical SKILL.md files up to 24,000 chars in a single load_skill round trip", async () => {
    const singlePageBody = `# Medium Skill\n\n${"A".repeat(15_000)}`;
    const multiPageBody = `# Large Skill\n\n${"B".repeat(30_000)}`;
    const medium = await seedSkill({
      key: "company/medium-skill",
      slug: "medium-skill",
      name: "Medium Skill",
      markdown: singlePageBody,
    });
    const large = await seedSkill({
      key: "company/large-skill",
      slug: "large-skill",
      name: "Large Skill",
      markdown: multiPageBody,
    });

    const cache = new SkillLibraryReadCache();
    const mediumPage = (await executeSkillLibraryTool({
      db,
      companyId,
      tool: "load_skill",
      arguments: { skill: medium.skillId },
      cache,
      authorize: async () => actor,
    })) as { text: string; nextOffset: number | null; versionId: string };

    expect(mediumPage.text).toBe(singlePageBody);
    expect(mediumPage.nextOffset).toBeNull();

    const largePage1 = (await executeSkillLibraryTool({
      db,
      companyId,
      tool: "load_skill",
      arguments: { skill: large.skillId },
      cache,
      authorize: async () => actor,
    })) as { text: string; nextOffset: number | null; versionId: string };

    expect(largePage1.text.length).toBe(24_000);
    expect(largePage1.nextOffset).toBe(24_000);

    const largePage2 = (await executeSkillLibraryTool({
      db,
      companyId,
      tool: "load_skill",
      arguments: {
        skill: large.skillId,
        versionId: largePage1.versionId,
        offset: largePage1.nextOffset!,
      },
      cache,
      authorize: async () => actor,
    })) as { text: string; nextOffset: number | null };

    expect(largePage1.text + largePage2.text).toBe(multiPageBody);
    expect(largePage2.nextOffset).toBeNull();
  });
});

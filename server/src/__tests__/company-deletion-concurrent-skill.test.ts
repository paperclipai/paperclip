import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { companies, companySkills, companySkillVersions, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const hook = vi.hoisted(() => ({ duringDelete: null as null | (() => Promise<void>) }));

vi.mock("../services/tool-connection-health-notifications.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/tool-connection-health-notifications.js")>();
  return {
    ...original,
    notifyToolConnectionHealth: async (...args: Parameters<typeof original.notifyToolConnectionHealth>) => {
      const run = hook.duringDelete;
      hook.duringDelete = null;
      await run?.();
      return original.notifyToolConnectionHealth(...args);
    },
  };
});

const { deleteCompany } = await import("../services/company-deletion.ts");

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres company deletion skill tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("company deletion with a concurrent managed skill writer", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-deletion-skill-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    hook.duringDelete = null;
    await db.delete(companySkillVersions);
    await db.delete(companySkills);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("deletes the company when a skill is created after the skill sweep", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Deleted",
      issuePrefix: `D${companyId.replaceAll("-", "").slice(0, 8)}`,
    });
    let lateSkillId = "";
    hook.duringDelete = async () => {
      const [skill] = await db.insert(companySkills).values({
        companyId,
        key: "late-skill",
        slug: "late-skill",
        name: "Late skill",
        markdown: "# Late",
      }).returning();
      const [version] = await db.insert(companySkillVersions).values({
        companyId,
        companySkillId: skill!.id,
        revisionNumber: 1,
      }).returning();
      await db.update(companySkills).set({ currentVersionId: version!.id })
        .where(eq(companySkills.id, skill!.id));
      lateSkillId = skill!.id;
    };

    expect(await deleteCompany(db, companyId)).toMatchObject({ id: companyId });
    expect(await db.select().from(companies).where(eq(companies.id, companyId))).toEqual([]);
    expect(await db.select().from(companySkills).where(eq(companySkills.id, lateSkillId))).toEqual([]);
    expect(await db.select().from(companySkillVersions).where(eq(companySkillVersions.companySkillId, lateSkillId))).toEqual([]);
  });
});

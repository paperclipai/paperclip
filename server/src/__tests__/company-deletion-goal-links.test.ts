import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, goals, issues, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const { deleteCompany } = await import("../services/company-deletion.ts");

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres company deletion goal-link tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("company deletion with goal-linked projects", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-deletion-goal-links-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany(name: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name, issuePrefix: `G${companyId.replaceAll("-", "").slice(0, 8)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "Lead", status: "terminated", lifecycleState: "terminated" }).returning();
    const [parentGoal] = await db.insert(goals).values({ companyId, title: "Grow", level: "company", ownerAgentId: agent!.id }).returning();
    const [goal] = await db.insert(goals).values({ companyId, title: "Ship", parentId: parentGoal!.id, ownerAgentId: agent!.id }).returning();
    const [project] = await db.insert(projects).values({ companyId, name: "Launch", goalId: goal!.id }).returning();
    await db.insert(issues).values({ companyId, title: "First task", projectId: project!.id, goalId: goal!.id });
    return { companyId, goalIds: [parentGoal!.id, goal!.id], projectId: project!.id };
  }

  it("deletes a company whose project points at one of its goals", async () => {
    const seeded = await seedCompany("Deleted");
    const kept = await seedCompany("Kept");

    expect(await deleteCompany(db, seeded.companyId)).toMatchObject({ id: seeded.companyId });

    expect(await db.select().from(companies).where(eq(companies.id, seeded.companyId))).toEqual([]);
    expect(await db.select().from(projects).where(eq(projects.companyId, seeded.companyId))).toEqual([]);
    expect(await db.select().from(goals).where(eq(goals.companyId, seeded.companyId))).toEqual([]);
    expect(await db.select().from(issues).where(eq(issues.companyId, seeded.companyId))).toEqual([]);
    // Another company's goal-linked project is not touched.
    expect(await db.select({ goalId: projects.goalId }).from(projects).where(eq(projects.id, kept.projectId)))
      .toEqual([{ goalId: kept.goalIds[1] }]);
    expect(await db.select().from(goals).where(eq(goals.companyId, kept.companyId))).toHaveLength(2);
  });
});

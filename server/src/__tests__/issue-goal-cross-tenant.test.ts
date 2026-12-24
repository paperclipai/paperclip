import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, type Db, goals, issues, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("cross-tenant issue.goalId isolation", () => {
  let db!: Db;
  let cleanupDb!: () => Promise<void>;
  let companyAId!: string;
  let companyBId!: string;
  let goalBId!: string;

  beforeAll(async () => {
    const pg = await startEmbeddedPostgresTestDatabase("paperclip-goal-tenant-");
    db = createDb(pg.connectionString);
    cleanupDb = pg.cleanup;

    const [companyA] = await db.insert(companies).values({ name: "Goal Tenant A", issuePrefix: "GA", status: "active" }).returning();
    const [companyB] = await db.insert(companies).values({ name: "Goal Tenant B", issuePrefix: "GB", status: "active" }).returning();
    companyAId = companyA!.id;
    companyBId = companyB!.id;

    const [goalB] = await db.insert(goals).values({
      companyId: companyBId,
      title: "Secret Tenant B Roadmap",
      level: "company",
      status: "active",
    }).returning();
    goalBId = goalB!.id;
  }, 60_000);

  afterAll(async () => {
    await cleanupDb();
  });

  it("rejects creating or updating an issue with another company's goalId", async () => {
    const svc = issueService(db);
    await expect(
      svc.create(companyAId, {
        title: "Cross-tenant goal probe",
        goalId: goalBId,
      }),
    ).rejects.toThrow(/goal/i);

    const created = await svc.create(companyAId, { title: "Legit task" });
    await expect(
      svc.update(created.id, { goalId: goalBId }),
    ).rejects.toThrow(/goal/i);
  });

  it("never returns another company's goal from getIssueProjectAndGoal with or without a project", async () => {
    const svc = issueService(db);
    const [legacyIssue] = await db.insert(issues).values({
      companyId: companyAId,
      title: "Legacy cross-tenant goal ref",
      goalId: goalBId,
      issueNumber: 999,
      identifier: "GA-999",
    }).returning();

    const resolvedNoProject = await svc.getIssueProjectAndGoal({
      companyId: companyAId,
      projectId: null,
      goalId: legacyIssue!.goalId,
    });
    expect(resolvedNoProject.goal?.id).not.toBe(goalBId);

    const [projectA] = await db.insert(projects).values({
      companyId: companyAId,
      name: "Tenant A Project",
      goalId: goalBId,
      status: "in_progress",
    }).returning();

    const resolvedWithProject = await svc.getIssueProjectAndGoal({
      companyId: companyAId,
      projectId: projectA!.id,
      goalId: goalBId,
    });
    expect(resolvedWithProject.project?.id).toBe(projectA!.id);
    expect(resolvedWithProject.goal).toBeNull();
  });

  it("never returns another company's goal on ancestor chain lookups", async () => {
    const svc = issueService(db);
    const [parentIssue] = await db.insert(issues).values({
      companyId: companyAId,
      title: "Parent with legacy foreign goal",
      goalId: goalBId,
      issueNumber: 998,
      identifier: "GA-998",
    }).returning();
    const [childIssue] = await db.insert(issues).values({
      companyId: companyAId,
      title: "Child issue",
      parentId: parentIssue!.id,
      issueNumber: 997,
      identifier: "GA-997",
    }).returning();

    const ancestors = await svc.getAncestors(childIssue!.id);
    expect(ancestors).toHaveLength(1);
    expect(ancestors[0]?.goal).toBeNull();
  });
});

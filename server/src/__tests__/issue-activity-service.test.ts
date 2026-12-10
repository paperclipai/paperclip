import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueActivityService } from "../services/issue-activity.js";

/** Stands in for `issueReadSqlCondition(db, actor)` in tests below. */
const READ_ALL = sql<boolean>`true`;

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue activity service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function utcDay(offsetDays: number): Date {
  const now = new Date();
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays, 12);
  return new Date(day);
}

function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// RAM-3348: Greptile's finding 1 — the dashboard and agent-detail "Last 14
// days" charts re-bucketed a capped, `updated`-sorted issue page by
// `createdAt`, so a day with more creations than the page cap (20 on the
// dashboard, 200 on an agent page) silently undercounted. This aggregate is
// grouped and bounded directly in SQL by `createdAt`, so these tests prove a
// day's true count survives regardless of row volume.
describeEmbeddedPostgres("issue activity service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-activity-service-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("counts every issue created today, well past any bounded list page's row cap", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Activity Co", issuePrefix: "ACT" });

    const today = utcDay(0);
    // 150 is comfortably past both the dashboard's old 20-row page and an
    // agent page's old 200-row page combined with any single status bucket.
    await db.insert(issues).values(
      Array.from({ length: 150 }, () => ({
        id: randomUUID(),
        companyId,
        title: "Task",
        status: "todo",
        priority: "high",
        createdAt: today,
      })),
    );

    const activity = await issueActivityService(db).last14Days(companyId, { readCondition: READ_ALL });
    const bucket = activity.find((row) => row.date === utcDateKey(today) && row.status === "todo" && row.priority === "high");
    expect(bucket?.count).toBe(150);
  });

  it("groups separately by status and priority within the same day instead of collapsing them", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Grouped Co", issuePrefix: "GRP" });
    const today = utcDay(0);

    await db.insert(issues).values([
      { id: randomUUID(), companyId, title: "A", status: "todo", priority: "high", createdAt: today },
      { id: randomUUID(), companyId, title: "B", status: "todo", priority: "high", createdAt: today },
      { id: randomUUID(), companyId, title: "C", status: "done", priority: "low", createdAt: today },
    ]);

    const activity = await issueActivityService(db).last14Days(companyId, { readCondition: READ_ALL });
    const dateKey = utcDateKey(today);
    expect(activity.find((r) => r.date === dateKey && r.status === "todo" && r.priority === "high")?.count).toBe(2);
    expect(activity.find((r) => r.date === dateKey && r.status === "done" && r.priority === "low")?.count).toBe(1);
  });

  it("excludes issues created outside the 14-day window", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Window Co", issuePrefix: "WIN" });
    const outsideWindow = utcDay(-20);

    await db.insert(issues).values({
      id: randomUUID(), companyId, title: "Old", status: "todo", priority: "high", createdAt: outsideWindow,
    });

    const activity = await issueActivityService(db).last14Days(companyId, { readCondition: READ_ALL });
    expect(activity.find((r) => r.date === utcDateKey(outsideWindow))).toBeUndefined();
  });

  // RAM-3348: a low-trust agent without company-scope read must only see
  // activity inside its containment boundary, the same way the sibling
  // company-wide list/count reads confine it. Returning the unconfined
  // aggregate leaked day/status/priority counts for tasks outside it.
  it("confines the aggregate to a low-trust agent's containment boundary", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Boundary Co", issuePrefix: "BND" });
    const today = utcDay(0);

    await db.insert(issues).values([
      { id: randomUUID(), companyId, title: "In boundary", status: "todo", priority: "high", createdAt: today, projectId: null },
      { id: randomUUID(), companyId, title: "Outside boundary", status: "todo", priority: "high", createdAt: today, projectId: null },
    ]);

    const activity = await issueActivityService(db).last14Days(companyId, {
      readCondition: READ_ALL,
      // A boundary with no ids/root matches nothing — the same "contained to
      // nothing" shape a low-trust policy with no open scope produces.
      lowTrustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId },
    });
    expect(activity).toEqual([]);
  });

  // RAM-3348 Greptile finding 1: without a read condition, this aggregate
  // leaked the creation dates, statuses, priorities, and counts of private
  // tasks the caller cannot open. `readCondition` is required precisely so
  // that can't regress — this proves a restrictive condition actually
  // excludes the issues it's meant to.
  it("excludes issues the caller's read condition does not permit", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Private Co", issuePrefix: "PRV" });
    const today = utcDay(0);

    await db.insert(issues).values([
      { id: randomUUID(), companyId, title: "Readable", status: "todo", priority: "high", createdAt: today },
      { id: randomUUID(), companyId, title: "Private", status: "todo", priority: "high", createdAt: today },
    ]);

    const restrictedToReadable = sql<boolean>`${issues.title} = 'Readable'`;
    const activity = await issueActivityService(db).last14Days(companyId, { readCondition: restrictedToReadable });
    const dateKey = utcDateKey(today);
    expect(activity.find((r) => r.date === dateKey && r.status === "todo" && r.priority === "high")?.count).toBe(1);
  });

  it("scopes to one participant agent without undercounting the other agent's issues", async () => {
    const companyId = randomUUID();
    const agentA = randomUUID();
    const agentB = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Participant Co", issuePrefix: "PRT" });
    await db.insert(agents).values([
      { id: agentA, companyId, name: "Agent A", role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: agentB, companyId, name: "Agent B", role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    const today = utcDay(0);

    await db.insert(issues).values([
      { id: randomUUID(), companyId, title: "A's task", status: "todo", priority: "medium", createdAt: today, assigneeAgentId: agentA },
      { id: randomUUID(), companyId, title: "A's other task", status: "todo", priority: "medium", createdAt: today, createdByAgentId: agentA },
      { id: randomUUID(), companyId, title: "B's task", status: "todo", priority: "medium", createdAt: today, assigneeAgentId: agentB },
    ]);

    const scopedToA = await issueActivityService(db).last14Days(companyId, { participantAgentId: agentA, readCondition: READ_ALL });
    const dateKey = utcDateKey(today);
    expect(scopedToA.find((r) => r.date === dateKey && r.status === "todo" && r.priority === "medium")?.count).toBe(2);

    const scopedToB = await issueActivityService(db).last14Days(companyId, { participantAgentId: agentB, readCondition: READ_ALL });
    expect(scopedToB.find((r) => r.date === dateKey && r.status === "todo" && r.priority === "medium")?.count).toBe(1);
  });

  it("does not leak another company's issues into the count", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Mine", issuePrefix: "MIN" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    const today = utcDay(0);
    await db.insert(issues).values([
      { id: randomUUID(), companyId, title: "Mine", status: "todo", priority: "medium", createdAt: today },
      { id: randomUUID(), companyId: otherCompanyId, title: "Theirs", status: "todo", priority: "medium", createdAt: today },
    ]);

    const activity = await issueActivityService(db).last14Days(companyId, { readCondition: READ_ALL });
    const dateKey = utcDateKey(today);
    expect(activity.find((r) => r.date === dateKey && r.status === "todo" && r.priority === "medium")?.count).toBe(1);
  });
});

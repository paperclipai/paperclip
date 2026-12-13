import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, approvals, companies, createDb, issueApprovals, issues } from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { CANCELLED_ISSUE_APPROVAL_NOTE } from "../services/issue-cancel-approvals.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("cancelling a task closes its pending approvals", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-issue-cancel-approvals-");
    db = createDb(temp.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Cancel test", issuePrefix: "CNL" });
  }, 120_000);
  afterAll(async () => { await temp?.cleanup(); });

  async function task(status = "todo") {
    const [row] = await db.insert(issues).values({ companyId, title: "Task", status }).returning();
    return row!.id;
  }
  async function approval(issueIds: string[], values: Partial<typeof approvals.$inferInsert> = {}) {
    const [row] = await db.insert(approvals).values({ companyId, type: "request_board_approval", status: "pending", payload: {}, ...values }).returning();
    for (const issueId of issueIds) await db.insert(issueApprovals).values({ companyId, issueId, approvalId: row!.id });
    return row!.id;
  }
  async function statusOf(id: string) {
    const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
    return row!;
  }

  it("withdraws an open approval that only the cancelled task needs", async () => {
    const id = await task();
    const pending = await approval([id]);
    const revision = await approval([id], { status: "revision_requested" });
    const hire = await approval([id], { type: "hire_agent" });
    const shared = await approval([id, await task()]);
    const alsoCancelled = await approval([id, await task("cancelled")]);

    await issueService(db).update(id, { status: "cancelled" });

    expect(await statusOf(pending)).toMatchObject({ status: "cancelled", decisionNote: CANCELLED_ISSUE_APPROVAL_NOTE });
    expect((await statusOf(revision)).status).toBe("cancelled");
    expect((await statusOf(alsoCancelled)).status).toBe("cancelled");
    expect((await statusOf(hire)).status).toBe("pending");
    expect((await statusOf(shared)).status).toBe("pending");
    const logged = await db.select().from(activityLog).where(eq(activityLog.entityId, pending));
    expect(logged.map(row => row.action)).toContain("approval.cancelled");
  });

  it("leaves approvals alone when the task is done", async () => {
    const id = await task();
    const pending = await approval([id]);
    await issueService(db).update(id, { status: "done" });
    expect((await statusOf(pending)).status).toBe("pending");
  });
});

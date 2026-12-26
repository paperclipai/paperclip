import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { legacyExecutionNeedsReconciliation, terminalizeLegacyExecution } from "./legacy-execution-recovery.js";

// heartbeat.ts cancels a disposition-repair run with this code when, at the
// final dispatch gate, the task already records a disposition. The gate runs
// before adapter bootstrap or any provider contact, so the run did no work.
const suppressedRepairRun = {
  runtimeMode: "legacy",
  status: "cancelled",
  errorCode: "legacy_disposition_repair_suppressed",
  error: "Disposition repair suppressed: recorded_disposition",
  resultJson: { cancellation: { reason: "Execution stopped without a recorded cancellation request: Disposition repair suppressed: recorded_disposition",
    source: "unknown", expected: false, initiator: { type: "system" } } },
} as const;

describe("suppressed disposition repair runs", () => {
  it("do not need action-outcome reconciliation", () => {
    expect(legacyExecutionNeedsReconciliation(suppressedRepairRun)).toBe(false);
  });

  it("still reconcile an ordinary cancelled legacy run", () => {
    expect(legacyExecutionNeedsReconciliation({ ...suppressedRepairRun, errorCode: "cancelled" })).toBe(true);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping suppressed disposition repair recovery test: ${support.reason}`);

describePostgres("suppressed disposition repair recovery", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("suppressed-repair-");
    db = createDb(database.connectionString);
  }, 20_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await database?.cleanup(); });

  it("leaves an in-review task waiting on its reviewer instead of blocking it", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Blog", issuePrefix: `B${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Scribe", adapterType: "claude_local" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Essay", status: "in_review", assigneeAgentId: agentId });
    const startedAt = new Date(Date.now() - 2_000);
    const [run] = await db.insert(heartbeatRuns).values({
      ...suppressedRepairRun, companyId, agentId, issueId, invocationSource: "automation", triggerDetail: "system",
      startedAt, finishedAt: new Date(startedAt.getTime() + 1_200),
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_disposition_repair", source: "issue.deliberate_wait_disposition_repair" },
    }).returning();

    await terminalizeLegacyExecution({ db, run, status: "cancelled", fromStatuses: ["cancelled"], reconcileIfNeeded: true });

    const [task] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
    expect(task.status).toBe("in_review");
    const holds = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId)));
    expect(holds).toEqual([]);
  });
});

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// An agent run can call checkout after its heartbeat_runs row is gone (for
// example, the row was deleted, or an agent key sent a run id this instance
// never recorded). Binding that id as the checkout and execution run violates
// the heartbeat_runs foreign keys. Checkout must answer an ordinary conflict
// and leave the task unchanged instead of leaking the raw violation as a 500.
describeEmbeddedPostgres("checkout with a run that no longer exists", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-checkout-missing-run-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function seed(issue: { status: "todo" | "in_progress"; assigned: boolean }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Worker", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Task", status: issue.status, priority: "medium",
      assigneeAgentId: issue.assigned ? agentId : null,
    });
    return { companyId, agentId, issueId };
  }

  async function readIssue(issueId: string) {
    const [row] = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId));
    return row;
  }

  async function checkoutResult(promise: Promise<unknown>) {
    return promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  }

  it("answers a 409 conflict when a todo checkout names a missing run", async () => {
    const { companyId, agentId, issueId } = await seed({ status: "todo", assigned: true });
    const missingRunId = randomUUID();

    const result = await checkoutResult(
      issueService(db).checkout(issueId, agentId, ["todo"], missingRunId, { companyId }),
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatchObject({
      status: 409,
      message: "Checkout run no longer exists",
      details: { code: "checkout_run_not_found", runId: missingRunId },
    });
    expect(await readIssue(issueId)).toEqual({
      status: "todo", assigneeAgentId: agentId, checkoutRunId: null, executionRunId: null,
    });
  });

  it("answers a 409 conflict when adopting an unowned in-progress checkout names a missing run", async () => {
    const { companyId, agentId, issueId } = await seed({ status: "in_progress", assigned: true });
    const missingRunId = randomUUID();

    const result = await checkoutResult(
      issueService(db).checkout(issueId, agentId, ["todo"], missingRunId, { companyId }),
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatchObject({
      status: 409,
      details: { code: "checkout_run_not_found", runId: missingRunId },
    });
    expect(await readIssue(issueId)).toEqual({
      status: "in_progress", assigneeAgentId: agentId, checkoutRunId: null, executionRunId: null,
    });
  });

  it("checks out normally when the run exists", async () => {
    const { companyId, agentId, issueId } = await seed({ status: "todo", assigned: true });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", invocationSource: "manual", startedAt: new Date(),
    });

    const checkedOut = await issueService(db).checkout(issueId, agentId, ["todo"], runId, {
      companyId, includeLabels: false,
    });

    expect(checkedOut).toMatchObject({ status: "in_progress", checkoutRunId: runId, executionRunId: runId });
  });
});

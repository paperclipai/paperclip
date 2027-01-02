import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  browserUseRuns,
  browserUseSessions,
  budgetPolicies,
  companies,
  companyMemberships,
  connectionGrants,
  costEvents,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { budgetServiceInTransaction, computeObservedSpends } from "../services/budgets.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(),
  persistActivity: vi.fn(async () => ({ activity: null, publication: null })),
}));

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("tool authorization and budget exposure performance", () => {
  let db!: ReturnType<typeof createDb>;
  let database!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-tool-authz-perf-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.update(issues).set({ executionRunId: null, checkoutRunId: null });
    await db.delete(browserUseRuns);
    await db.delete(browserUseSessions);
    await db.delete(connectionGrants);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(budgetPolicies);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  it("uses partial indexes for heartbeat_runs and browser_use_runs inside computeObservedSpends while preserving late-receipt exposure", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const appId = randomUUID();
    const connId = randomUUID();
    const grantId = randomUUID();
    const sessionId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Budget Index Co",
      issuePrefix: "BIC",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codie",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Budget index test task",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: "BIC-1",
    });

    const historicalRuns = Array.from({ length: 600 }, () => ({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      status: "succeeded",
      costAccountingPending: false,
      usageJson: { inputTokens: 10, outputTokens: 10 },
    }));
    await db.insert(heartbeatRuns).values(historicalRuns);

    const pendingRunId = randomUUID();
    const lateReceiptRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: pendingRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "running",
        costAccountingPending: true,
        usageJson: {
          budgetExposure: { costCents: "125", sourceId: "src-1", sequence: 1 },
        },
      },
      {
        id: lateReceiptRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "succeeded",
        costAccountingPending: false,
        usageJson: {
          accountingLateReceiptPending: true,
          budgetExposure: { costCents: "75", sourceId: "src-2", sequence: 1 },
        },
      },
    ]);

    await db.insert(toolApplications).values({
      id: appId,
      companyId,
      name: "Browser Use",
      type: "mcp_http",
    });
    await db.insert(toolConnections).values({
      id: connId,
      companyId,
      applicationId: appId,
      uid: randomUUID(),
      name: "Browser Conn",
      transport: "mcp_remote",
      status: "active",
    });
    await db.insert(connectionGrants).values({
      id: grantId,
      companyId,
      connectionId: connId,
      kind: "organization",
      isDefault: true,
      status: "active",
    });
    await db.insert(browserUseSessions).values({
      id: sessionId,
      companyId,
      issueId,
      agentId,
      connectionId: connId,
      grantId,
      status: "closed",
    });
    const historicalBrowserRuns = Array.from({ length: 200 }, () => ({
      id: randomUUID(),
      companyId,
      sessionId,
      heartbeatRunId: historicalRuns[0]!.id,
      invocationId: randomUUID(),
      status: "completed",
      eventsDrained: 1,
      result: {},
    }));
    await db.insert(browserUseRuns).values(historicalBrowserRuns);

    const [policy] = await db
      .insert(budgetPolicies)
      .values({
        companyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 50_000,
        hardStopEnabled: true,
        isActive: true,
      })
      .returning();

    await db.execute(sql`ANALYZE heartbeat_runs`);
    await db.execute(sql`ANALYZE browser_use_runs`);
    await db.execute(sql`ANALYZE cost_events`);

    const { result: observations, queries } = await captureClientQueries(db, () =>
      computeObservedSpends(db, [policy!], new Date()),
    );

    expect(observations).toHaveLength(1);
    expect(Number(observations[0]!.liveObservedCents)).toBe(200);
    expect(observations[0]!.pendingTerminalRunCount).toBe(1);

    const exposureQuery = queries.find((q) => q.query.includes("row_to_json(runs)"));
    expect(exposureQuery).toBeDefined();

    const planNodes = await explainGenericPlan(db, exposureQuery!);
    const heartbeatScans = planNodes.filter((n) => n.relation === "heartbeat_runs");
    const browserScans = planNodes.filter((n) => n.relation === "browser_use_runs");

    expect(heartbeatScans.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(
      planNodes.some(
        (n) =>
          n.index === "heartbeat_runs_company_cost_pending_idx" ||
          n.index === "heartbeat_runs_cost_accounting_pending_idx",
      ),
    ).toBe(true);
    expect(
      planNodes.some((n) => n.index === "heartbeat_runs_company_late_receipt_pending_idx"),
    ).toBe(true);

    expect(browserScans.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(
      planNodes.some((n) => n.index === "browser_use_runs_company_budget_unknown_idx"),
    ).toBe(true);
  });

  it("skips computeObservedSpends in getInvocationBlock when no active hard-stop policy exists, and still blocks when one is exceeded", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

    const [company] = await db
      .insert(companies)
      .values({
        id: companyId,
        name: "Soft Policy Co",
        issuePrefix: "SPC",
        status: "active",
      })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Codie",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();

    const [policy] = await db
      .insert(budgetPolicies)
      .values({
        companyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 100,
        hardStopEnabled: false,
        isActive: true,
      })
      .returning();

    const { result: softBlock, queries: softQueries } = await captureClientQueries(db, () =>
      budgetServiceInTransaction(db).getInvocationBlock(companyId, agentId, {
        retainedScopeRows: {
          company: { ...company!, companyId: company!.id },
          agent: agent!,
        },
      }),
    );

    expect(softBlock).toBeNull();
    expect(softQueries.some((q) => q.query.includes("row_to_json(runs)"))).toBe(false);
    expect(softQueries.some((q) => q.query.includes("cost_events"))).toBe(false);

    await db.insert(costEvents).values({
      companyId,
      agentId,
      provider: "openai",
      biller: "openai",
      billingType: "metered_api",
      model: "gpt-5",
      inputTokens: 1000,
      outputTokens: 500,
      costCents: 250,
      costStatus: "priced",
      occurredAt: new Date(),
    });
    await db
      .update(budgetPolicies)
      .set({ hardStopEnabled: true })
      .where(eq(budgetPolicies.id, policy!.id));

    const hardBlock = await budgetServiceInTransaction(db).getInvocationBlock(companyId, agentId, {
      retainedScopeRows: {
        company: { ...company!, companyId: company!.id },
        agent: agent!,
      },
    });
    expect(hardBlock).not.toBeNull();
    expect(hardBlock?.cause).toBe("budget_exhausted");
  });

  it("retains responsible-user membership and omits result_json on read tool binds while failing closed on membership revocation", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const userId = `user-${randomUUID()}`;

    await db.insert(authUsers).values({
      id: userId,
      name: "Dotta",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Retained Auth Co",
      issuePrefix: "RAC",
      status: "active",
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codie",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Tool authz test",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: userId,
      issueNumber: 1,
      identifier: "RAC-1",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      runtimeMode: "native",
      status: "running",
      invocationSource: "on_demand",
      responsibleUserId: userId,
      resultJson: {
        semanticToolReceipts: { huge: "x".repeat(4096) },
      },
    });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });

    await authority.execute({ tool: "list_documents", callId: "call-1", arguments: {} });

    const { queries } = await captureClientQueries(db, () =>
      authority.execute({ tool: "list_documents", callId: "call-2", arguments: {} }),
    );

    const separateMembershipQueries = queries.filter(
      (q) =>
        q.query.includes('from "company_memberships"') &&
        !q.query.includes('from "heartbeat_runs"'),
    );
    const separateAuthUserQueries = queries.filter(
      (q) => q.query.includes('from "user"') && !q.query.includes('from "heartbeat_runs"'),
    );
    const bindQuery = queries.find((q) => q.query.includes('from "heartbeat_runs"'));

    expect(bindQuery).toBeDefined();
    expect(bindQuery!.query).not.toContain('"heartbeat_runs"."result_json"');
    expect(separateMembershipQueries).toHaveLength(0);
    expect(separateAuthUserQueries).toHaveLength(0);

    await db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(eq(companyMemberships.principalId, userId));

    await expect(
      authority.execute({ tool: "list_documents", callId: "call-3", arguments: {} }),
    ).rejects.toThrow(/paperclip_runner_task_unavailable|no longer available/i);
  });
});

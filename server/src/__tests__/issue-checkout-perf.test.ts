import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueLabels,
  issueRelations,
  issues,
  labels,
} from "@paperclipai/db";
import { subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { eq, inArray } from "drizzle-orm";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { issueService } from "../services/issues.js";
import { buildIssueGraphLivenessIncidentKey, RECOVERY_ORIGIN_KINDS } from "../services/recovery/origins.js";
import { ATTENTION_RETENTION_MAX_ISSUE_IDS, notifyIssueAttentionRetentionWork } from "../services/retention-work-notifications.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("issue checkout stale-lock consolidation and includeLabels option", () => {
  let db!: ReturnType<typeof createDb>;
  let database!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const createdCompanyIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-issue-checkout-perf-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (createdCompanyIds.length > 0 && db) {
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(issueLabels).where(inArray(issueLabels.companyId, createdCompanyIds));
      await db.delete(labels).where(inArray(labels.companyId, createdCompanyIds));
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, createdCompanyIds));
      await db.delete(issues).where(inArray(issues.companyId, createdCompanyIds));
      await db.delete(agents).where(inArray(agents.companyId, createdCompanyIds));
      await db.delete(companyMemberships).where(inArray(companyMemberships.companyId, createdCompanyIds));
      await db.delete(companies).where(inArray(companies.id, createdCompanyIds));
    }
    if (createdUserIds.length > 0 && db) {
      await db.delete(authUsers).where(inArray(authUsers.id, createdUserIds));
    }
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seedIssueFixture(opts: {
    staleExecutionStatus?: "succeeded" | "running";
    staleCheckoutStatus?: "succeeded" | "running";
    withLabel?: boolean;
    provider?: "codex" | "muse";
  } = {}) {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const nextRunId = randomUUID();
    const userId = `user-${randomUUID()}`;
    createdUserIds.push(userId);

    await db.insert(authUsers).values({
      id: userId,
      name: "Checkout Perf User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Checkout Perf Co",
      issuePrefix: `CKP${companyId.slice(0, 4).toUpperCase()}`,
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
      name: "Checkout Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: opts.provider ?? "codex" },
    });

    let staleExecutionRunId: string | null = null;
    let staleCheckoutRunId: string | null = null;
    if (opts.staleExecutionStatus) {
      staleExecutionRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: staleExecutionRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: opts.staleExecutionStatus,
        runtimeMode: "native",
      });
    }
    if (opts.staleCheckoutStatus) {
      staleCheckoutRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: staleCheckoutRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: opts.staleCheckoutStatus,
        runtimeMode: "native",
      });
    }
    await db.insert(heartbeatRuns).values({
      id: nextRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      runtimeMode: "native",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Checkout Perf Issue",
      status: "todo",
      assigneeAgentId: agentId,
      executionRunId: staleExecutionRunId,
      checkoutRunId: staleCheckoutRunId,
      createdByUserId: userId,
      responsibleUserId: userId,
    });

    let labelId: string | null = null;
    if (opts.withLabel) {
      labelId = randomUUID();
      await db.insert(labels).values({
        id: labelId,
        companyId,
        name: "priority",
        color: "#ff0000",
      });
      await db.insert(issueLabels).values({
        companyId,
        issueId,
        labelId,
      });
    }

    return { companyId, agentId, issueId, nextRunId, labelId };
  }

  it("clears terminal execution and checkout locks in a single cleanup transaction and skips label reads when includeLabels is false", async () => {
    const f = await seedIssueFixture({
      staleExecutionStatus: "succeeded",
      staleCheckoutStatus: "succeeded",
      withLabel: true,
    });
    const svc = issueService(db);

    const txSelectCounts: number[] = [];
    const txExecuteCounts: number[] = [];
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((fn: unknown, ...rest: unknown[]) =>
      (origTransaction as unknown as (cb: (tx: typeof db) => Promise<unknown>, ...args: unknown[]) => Promise<unknown>)(
        async (tx) => {
          let selects = 0;
          let executes = 0;
          const origSelect = tx.select.bind(tx);
          tx.select = ((...args: unknown[]) => {
            selects += 1;
            return (origSelect as unknown as (...a: unknown[]) => unknown)(...args);
          }) as typeof tx.select;
          const origExecute = tx.execute.bind(tx);
          tx.execute = ((...args: unknown[]) => {
            executes += 1;
            return (origExecute as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
          }) as typeof tx.execute;
          try {
            return await (fn as (t: typeof db) => Promise<unknown>)(tx);
          } finally {
            txSelectCounts.push(selects);
            txExecuteCounts.push(executes);
          }
        },
        ...rest,
      )) as typeof db.transaction);

    let result: Awaited<ReturnType<typeof svc.checkout>>;
    let queries: Array<{ query: string }>;
    try {
      const captured = await captureClientQueries(db, () =>
        svc.checkout(f.issueId, f.agentId, ["todo"], f.nextRunId, {
          companyId: f.companyId,
          includeLabels: false,
        }),
      );
      result = captured.result;
      queries = captured.queries;
    } finally {
      txSpy.mockRestore();
    }

    expect(result.status).toBe("in_progress");
    expect(result.checkoutRunId).toBe(f.nextRunId);
    expect(result.executionRunId).toBe(f.nextRunId);
    expect(result.labelIds).toEqual([]);

    const labelReads = queries.filter((q) => q.query.includes('"issue_labels"'));
    expect(txSelectCounts).toHaveLength(2);
    expect(txSelectCounts[0]).toBe(4);
    expect(txExecuteCounts[0]).toBeLessThanOrEqual(3);
    expect(labelReads).toHaveLength(0);
  });

  it("preserves non-terminal execution lock and rejects checkout when another run is still running", async () => {
    const f = await seedIssueFixture({
      staleExecutionStatus: "running",
      staleCheckoutStatus: "succeeded",
    });
    const svc = issueService(db);

    await expect(
      svc.checkout(f.issueId, f.agentId, ["todo"], f.nextRunId, {
        companyId: f.companyId,
        includeLabels: false,
      }),
    ).rejects.toThrow();

    const [row] = await db
      .select({ executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
      .from(issues)
      .where(eq(issues.id, f.issueId));
    expect(row?.executionRunId).not.toBeNull();
    expect(row?.checkoutRunId).not.toBeNull();
  });

  it("publishes the scoped attention-retention hint in one read during checkout", async () => {
    const f = await seedIssueFixture({ provider: "muse" });
    const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Other task" }).returning({ id: issues.id });
    const [parent] = await db.insert(issues).values({
      companyId: f.companyId,
      title: "Parent",
      originKind: RECOVERY_ORIGIN_KINDS.strandedIssueRecovery,
      originId: other!.id,
    }).returning({ id: issues.id });
    await db.update(issues).set({ parentId: parent!.id }).where(eq(issues.id, f.issueId));

    const meter = meterDatabaseStatements(db, database.connectionString);
    const settledHints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.attentionRetention, (event, hints) => {
      if (event === "settled") settledHints.push(...hints ?? []);
    });
    try {
      meter.startLog();
      const result = await issueService(db).checkout(f.issueId, f.agentId, ["todo"], f.nextRunId, {
        companyId: f.companyId,
        includeLabels: false,
      });
      const statements = meter.stopLog();

      expect(result.executionRunId).toBe(f.nextRunId);
      expect(settledHints.map((hint) => JSON.parse(hint))).toEqual([{
        companyId: f.companyId,
        issueIds: [f.issueId, parent!.id].sort(),
      }]);
      const retentionReads = statements.filter(({ sql }) =>
        sql.includes('origin_kind as "originKind"') || sql.includes("affected(id) as"),
      );
      expect(retentionReads).toHaveLength(1);
    } finally {
      unsubscribe();
      meter.uninstall();
    }
  });

  it("includes recovery references and their ancestors only in the checkout company", async () => {
    const f = await seedIssueFixture();
    const foreign = await seedIssueFixture();
    const [parent] = await db.insert(issues).values({ companyId: f.companyId, title: "Recovery parent" }).returning({ id: issues.id });
    const [referenced] = await db.insert(issues).values({
      companyId: f.companyId,
      title: "Recovery source",
      parentId: parent!.id,
    }).returning({ id: issues.id });
    await db.update(issues).set({
      originKind: RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation,
      originId: buildIssueGraphLivenessIncidentKey({
        companyId: f.companyId,
        issueId: referenced!.id,
        state: "blocked",
        blockerIssueId: foreign.issueId,
      }),
    }).where(eq(issues.id, f.issueId));

    const settledHints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.attentionRetention, (event, hints) => {
      if (event === "settled") settledHints.push(...hints ?? []);
    });
    try {
      await issueService(db).checkout(f.issueId, f.agentId, ["todo"], f.nextRunId, { companyId: f.companyId });
      expect(settledHints.map((hint) => JSON.parse(hint))).toEqual([{
        companyId: f.companyId,
        issueIds: [f.issueId, parent!.id, referenced!.id].sort(),
      }]);
    } finally {
      unsubscribe();
    }
  });

  it.each(["root", "child"] as const)("publishes a scoped retention hint when creating a %s task", async (kind) => {
    const f = await seedIssueFixture();
    const settledHints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.attentionRetention, (event, hints) => {
      if (event === "settled") settledHints.push(...hints ?? []);
    });
    try {
      const task = await issueService(db).create(f.companyId, {
        title: "New task",
        parentId: kind === "child" ? f.issueId : undefined,
      });
      expect(settledHints.map((hint) => JSON.parse(hint))).toEqual([
        kind === "child"
          ? { companyId: f.companyId, issueIds: [task.id, f.issueId].sort() }
          : { companyId: f.companyId, issueId: task.id },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it.each(["foreign", "deleted"] as const)("publishes a company-wide retention hint for a %s original issue", async (kind) => {
    const f = await seedIssueFixture();
    const original = await seedIssueFixture();
    if (kind === "deleted") {
      await db.delete(issues).where(eq(issues.id, original.issueId));
    }

    const settledHints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.attentionRetention, (event, hints) => {
      if (event === "settled") settledHints.push(...hints ?? []);
    });
    try {
      await db.transaction(tx => notifyIssueAttentionRetentionWork(tx, {
        companyId: kind === "foreign" ? f.companyId : original.companyId,
        issueId: original.issueId,
        parentId: kind === "foreign" ? f.issueId : undefined,
      }));
      expect(settledHints.map((hint) => JSON.parse(hint))).toEqual([{
        companyId: kind === "foreign" ? f.companyId : original.companyId,
      }]);
    } finally {
      unsubscribe();
    }
  });

  it.each(["checkout", "recovery"] as const)("publishes a company-wide retention hint when the %s graph exceeds its issue limit", async (graph) => {
    const f = await seedIssueFixture();
    let sourceIssueId: string = f.issueId;
    if (graph === "recovery") {
      const [referenced] = await db.insert(issues).values({
        companyId: f.companyId,
        title: "Recovery source",
      }).returning({ id: issues.id });
      sourceIssueId = referenced!.id;
      await db.update(issues).set({
        originKind: RECOVERY_ORIGIN_KINDS.strandedIssueRecovery,
        originId: sourceIssueId,
      }).where(eq(issues.id, f.issueId));
    }
    const dependentCount = ATTENTION_RETENTION_MAX_ISSUE_IDS - (graph === "recovery" ? 1 : 0);
    const dependents = await db.insert(issues).values(Array.from({ length: dependentCount }, (_, i) => ({
      companyId: f.companyId,
      title: `Dependent ${i}`,
    }))).returning({ id: issues.id });
    await db.insert(issueRelations).values(dependents.map(({ id }) => ({
      companyId: f.companyId,
      issueId: sourceIssueId,
      relatedIssueId: id,
      type: "blocks" as const,
    })));

    const settledHints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.attentionRetention, (event, hints) => {
      if (event === "settled") settledHints.push(...hints ?? []);
    });
    try {
      await issueService(db).checkout(f.issueId, f.agentId, ["todo"], f.nextRunId, { companyId: f.companyId });
      expect(settledHints.map((hint) => JSON.parse(hint))).toEqual([{ companyId: f.companyId }]);
    } finally {
      unsubscribe();
    }
  });

  it("still loads labels by default when includeLabels is omitted", async () => {
    const f = await seedIssueFixture({ withLabel: true });
    const svc = issueService(db);

    const checkedOut = await svc.checkout(f.issueId, f.agentId, ["todo"], f.nextRunId, {
      companyId: f.companyId,
    });
    expect(checkedOut.labelIds).toEqual([f.labelId]);
    expect(checkedOut.labels).toHaveLength(1);
  });

  it("skips label reads on already-owned checkout when includeLabels is false", async () => {
    const f = await seedIssueFixture({ withLabel: true });
    const svc = issueService(db);

    await svc.checkout(f.issueId, f.agentId, ["todo"], f.nextRunId, {
      companyId: f.companyId,
      includeLabels: false,
    });

    const { result, queries } = await captureClientQueries(db, () =>
      svc.checkout(f.issueId, f.agentId, ["todo"], f.nextRunId, {
        companyId: f.companyId,
        includeLabels: false,
      }),
    );

    expect(result.status).toBe("in_progress");
    expect(result.checkoutRunId).toBe(f.nextRunId);
    expect(result.labelIds).toEqual([]);
    const labelReads = queries.filter((q) => q.query.includes('"issue_labels"'));
    expect(labelReads).toHaveLength(0);
  });
});

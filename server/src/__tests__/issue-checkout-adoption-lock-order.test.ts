import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// Pause the first transaction right before updating the issue row. In the
// unowned-checkout adoption, that happens between the run lock and the issue
// update, which is the window where a concurrent issue -> run locker can join.
const pauseGate = { armed: false, reached: () => {}, release: Promise.resolve() };

const { issueService } = await import("../services/issues.js");

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("checkout adoption lock order", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-checkout-adoption-lock-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  const newService = () => {
    const wrappedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (cb: (tx: unknown) => Promise<unknown>, config?: unknown) =>
            target.transaction(async (tx) => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === "update") {
                    return (...args: unknown[]) => {
                      const builder = (txTarget.update as unknown as (...a: unknown[]) => Record<string, unknown>)(...args);
                      if (!pauseGate.armed) return builder;
                      const origSet = builder.set as (...a: unknown[]) => Record<string, unknown>;
                      builder.set = (...setArgs: unknown[]) => {
                        const setBuilder = origSet.apply(builder, setArgs);
                        const origWhere = setBuilder.where as (...a: unknown[]) => Record<string, unknown>;
                        setBuilder.where = (...whereArgs: unknown[]) => {
                          const whereBuilder = origWhere.apply(setBuilder, whereArgs);
                          const origReturning = whereBuilder.returning as (...a: unknown[]) => Promise<unknown>;
                          whereBuilder.returning = async (...retArgs: unknown[]) => {
                            if (pauseGate.armed) {
                              pauseGate.armed = false;
                              pauseGate.reached();
                              await pauseGate.release;
                            }
                            return origReturning.apply(whereBuilder, retArgs);
                          };
                          return whereBuilder;
                        };
                        return setBuilder;
                      };
                      return builder;
                    };
                  }
                  return Reflect.get(txTarget, txProp, txReceiver);
                },
              });
              return cb(wrappedTx);
            }, config as never);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return issueService(wrappedDb);
  };

  const lockWaiters = async () => (await db.execute<{ count: number }>(sql`select count(*)::int as count
    from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`))[0]?.count ?? 0;

  it("adopting an unowned checkout does not deadlock with a concurrent ownership check", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const executionRunId = randomUUID();
    const otherRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Assignee", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values([executionRunId, otherRunId].map((id) => ({
      id, companyId, agentId, status: "running", invocationSource: "manual" as const, startedAt: new Date(),
    })));
    // The execution run holds the issue but has not claimed checkout yet, so
    // its first mutation adopts the checkout.
    await db.insert(issues).values({
      id: issueId, companyId, title: "Adoption race", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, checkoutRunId: null, executionRunId, executionLockedAt: new Date(),
    });

    const svc = newService();
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { pauseGate.reached = resolve; });
    pauseGate.release = new Promise<void>((resolve) => { release = resolve; });
    pauseGate.armed = true;

    const adoption = svc.assertCheckoutOwner(issueId, agentId, executionRunId);
    void adoption.catch(() => undefined);
    // Surface an early failure of the adoption instead of waiting for a pause it never reaches.
    await Promise.race([reached, adoption.then(() => {
      throw new Error("adoption finished before it reached the paused notification");
    })]);

    // Another request for the same task clears terminal locks first: it locks
    // the issue and then the execution run.
    const concurrent = svc.assertCheckoutOwner(issueId, agentId, otherRunId);
    void concurrent.catch(() => undefined);
    await vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThan(0), { timeout: 10_000, interval: 25 });
    release();

    const [adopted, other] = await Promise.allSettled([adoption, concurrent]);
    expect(adopted).toMatchObject({ status: "fulfilled", value: { checkoutRunId: executionRunId, executionRunId } });
    // The live owner stays protected; the other run gets an ordinary conflict, not a deadlock.
    expect(other).toMatchObject({ status: "rejected", reason: { status: 409 } });

    const [row] = await db.select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues).where(eq(issues.id, issueId));
    expect(row).toEqual({ checkoutRunId: executionRunId, executionRunId });
  }, 30_000);

  it("ownership checks do not deadlock with a write that references the run and then the task", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `K${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Assignee", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", invocationSource: "manual", startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Foreign-key race", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, checkoutRunId: runId, executionRunId: runId, executionLockedAt: new Date(),
    });

    // A concurrent write by the same run first inserts a row that references
    // the run (its foreign-key check key-share locks the run), then a row that
    // references the task (key-share locks the issue).
    let referencedRun!: () => void;
    let continueWrite!: () => void;
    const runReferenced = new Promise<void>((resolve) => { referencedRun = resolve; });
    const writeMayContinue = new Promise<void>((resolve) => { continueWrite = resolve; });
    const write = db.transaction(async (tx) => {
      await tx.insert(activityLog).values({
        companyId, actorType: "agent", actorId: agentId, agentId, runId,
        action: "issue.comment_added", entityType: "issue", entityId: issueId,
      });
      referencedRun();
      await writeMayContinue;
      await tx.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId, createdByRunId: runId, body: "progress" });
    });
    void write.catch(() => undefined);
    await Promise.race([runReferenced, write]);

    // The run's next mutation checks ownership. Its terminal-lock clears lock
    // the issue and then the run while the write still holds the run.
    const ownership = newService().assertCheckoutOwner(issueId, agentId, runId);
    void ownership.catch(() => undefined);
    let ownershipSettled = false;
    void ownership.finally(() => { ownershipSettled = true; }).catch(() => undefined);
    await vi.waitFor(async () => {
      if (!ownershipSettled) expect(await lockWaiters()).toBeGreaterThan(0);
    }, { timeout: 10_000, interval: 25 });
    continueWrite();

    const [owned, written] = await Promise.allSettled([ownership, write]);
    expect(written).toMatchObject({ status: "fulfilled" });
    expect(owned).toMatchObject({ status: "fulfilled", value: { checkoutRunId: runId, executionRunId: runId } });
  }, 30_000);
});

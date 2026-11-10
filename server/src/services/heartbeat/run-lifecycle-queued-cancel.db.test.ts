import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, type Db } from "@paperclipai/db";
import { eq, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import type { CurrentUserRedactionOptions } from "../../log-redaction.js";
import { createHeartbeatRunState } from "./run-state.js";
import { createHeartbeatRunPreparation } from "./run-preparation.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "./run-lifecycle.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));

function callbacks(db: Db) {
  const state = createHeartbeatRunState(db);
  return {
    ...state,
    ...createHeartbeatRunPreparation(db),
    getRunStatus: vi.fn(state.getRunStatus),
    issuesSvc: {
      addComment: vi.fn<HeartbeatLifecycleDependencies["issuesSvc"]["addComment"]>(),
      listReviewAttention: vi.fn<HeartbeatLifecycleDependencies["issuesSvc"]["listReviewAttention"]>(),
    },
    recovery: { escalateStrandedAssignedIssue: vi.fn<HeartbeatLifecycleDependencies["recovery"]["escalateStrandedAssignedIssue"]>() },
    companySkills: { completeTestRunForIssue: vi.fn<HeartbeatLifecycleDependencies["companySkills"]["completeTestRunForIssue"]>() },
    budgets: { getInvocationBlock: vi.fn(async () => null) },
    treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
    enqueueWakeup: vi.fn<HeartbeatLifecycleDependencies["enqueueWakeup"]>(),
    getCurrentUserRedactionOptions: vi.fn(async (): Promise<CurrentUserRedactionOptions> => ({})),
    getAgentInvokability: vi.fn<HeartbeatLifecycleDependencies["getAgentInvokability"]>(async () => ({ invokable: true })),
    emitTerminalAgentTaskRun: vi.fn<HeartbeatLifecycleDependencies["emitTerminalAgentTaskRun"]>(),
    budgetHooks: {},
  } satisfies HeartbeatLifecycleDependencies;
}

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("queued cancellation database wiring", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-queued-cancellation");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function fixture(patch: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [company] = await db.insert(companies).values({ name: "Lifecycle module", issuePrefix: "LM" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Lifecycle agent" }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: agent.id, source: "assignment", status: "claimed" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, wakeupRequestId: wake.id, status: "running", runtimeMode: "native", ...patch }).returning();
    return { company, agent, wake, run };
  }

  it("stamps an unclaimed queued legacy run that Stop cancels as never started", async () => {
    const { run } = await fixture({ status: "queued", runtimeMode: "legacy" });
    const write = await createHeartbeatLifecycle(db, callbacks(db)).setRunStatusFromLive(
      run.id, "cancelled", ["queued", "running", "scheduled_retry"],
      { finishedAt: new Date(), error: "Stopped", errorCode: "cancelled" },
    );
    expect(write.updated).toBe(true);
    expect(write.run).toMatchObject({ status: "cancelled" });
    expect(write.run?.resultJson?.executionRecovery).toEqual({ kind: "bootstrap", providerWorkStarted: false });
  });

  it("does not cancel or stamp a queued run that a claim moves to running after the Stop read", async () => {
    const { run } = await fixture({ status: "queued", runtimeMode: "legacy" });
    let claimed = false;
    const racing = new Proxy(db, {
      get(target, key) {
        if (key === "select" && !claimed) {
          return (fields?: Parameters<Db["select"]>[0]) => ({
            from: (table: typeof heartbeatRuns) => ({
              where: (condition: SQL | undefined) => ({
                then: (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) =>
                  (fields ? target.select(fields) : target.select()).from(table).where(condition).then(async rows => {
                    claimed = true;
                    await target.update(heartbeatRuns).set({ status: "running", startedAt: new Date() })
                      .where(eq(heartbeatRuns.id, run.id));
                    return rows;
                  }).then(resolve, reject),
              }),
            }),
          });
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const write = await createHeartbeatLifecycle(racing, callbacks(db)).setRunStatusFromLive(
      run.id, "cancelled", ["queued", "running", "scheduled_retry"],
      { finishedAt: new Date(), error: "Stopped", errorCode: "cancelled" },
    );
    expect(claimed).toBe(true);
    expect(write.updated).toBe(false);
    const [current] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(current.status).toBe("running");
    expect(current.resultJson?.executionRecovery).toBeUndefined();
  });
});

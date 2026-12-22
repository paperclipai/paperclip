import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// A routine runs one execution at a time (issues_open_routine_execution_uq).
// When a run tries to take ownership of a second open task of the same routine
// while a sibling holds the slot, the ownership check must answer an ordinary
// conflict instead of leaking the raw unique violation as a 500.
describeEmbeddedPostgres("checkout ownership with a taken routine execution slot", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-checkout-owner-routine-slot-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function seed(options: { orphanCheckoutRunStatus: "none" | "failed" | "running" }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const slotRunId = randomUUID();
    const actorRunId = randomUUID();
    const deadRunId = randomUUID();
    const routineId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Routine agent", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      { id: slotRunId, status: "running" },
      { id: actorRunId, status: "running" },
      { id: deadRunId, status: options.orphanCheckoutRunStatus === "running" ? "running" : "failed" },
    ].map((run) => ({
      ...run, companyId, agentId, invocationSource: "manual" as const, startedAt: new Date(),
    })));
    const routineOrigin = {
      originKind: "routine_execution",
      originId: routineId,
      originFingerprint: "default",
    };
    const slotIssueId = randomUUID();
    await db.insert(issues).values({
      id: slotIssueId, companyId, title: "Routine execution holding the slot", status: "in_progress",
      priority: "medium", assigneeAgentId: agentId, checkoutRunId: slotRunId, executionRunId: slotRunId,
      executionLockedAt: new Date(), ...routineOrigin,
    });
    const orphanIssueId = randomUUID();
    await db.insert(issues).values({
      id: orphanIssueId, companyId, title: "Second open routine execution", status: "in_progress",
      priority: "medium", assigneeAgentId: agentId,
      checkoutRunId: options.orphanCheckoutRunStatus === "none" ? null : deadRunId,
      executionRunId: null, ...routineOrigin,
    });
    return { agentId, actorRunId, slotRunId, slotIssueId, orphanIssueId, deadRunId };
  }

  async function readLocks(issueId: string) {
    const [row] = await db
      .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId));
    return row;
  }

  it("answers a 409 conflict when adopting an unowned checkout would take the routine slot", async () => {
    const { agentId, actorRunId, slotRunId, slotIssueId, orphanIssueId } = await seed({
      orphanCheckoutRunStatus: "none",
    });

    const result = await issueService(db)
      .assertCheckoutOwner(orphanIssueId, agentId, actorRunId)
      .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatchObject({
      status: 409,
      message: "Another execution for this routine is already in progress",
    });
    expect(await readLocks(orphanIssueId)).toEqual({ checkoutRunId: null, executionRunId: null });
    expect(await readLocks(slotIssueId)).toEqual({ checkoutRunId: slotRunId, executionRunId: slotRunId });
  });

  it("answers a 409 conflict after a terminal checkout lock is cleared and adoption would take the routine slot", async () => {
    const { agentId, actorRunId, slotRunId, slotIssueId, orphanIssueId, deadRunId } = await seed({
      orphanCheckoutRunStatus: "failed",
    });

    const result = await issueService(db)
      .assertCheckoutOwner(orphanIssueId, agentId, actorRunId)
      .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatchObject({
      status: 409,
      message: "Another execution for this routine is already in progress",
    });
    // The terminal checkout lock may be cleared by the ownership pre-check, but
    // the run must not take the routine execution slot.
    const locks = await readLocks(orphanIssueId);
    expect(locks.executionRunId).toBeNull();
    expect([null, deadRunId]).toContain(locks.checkoutRunId);
    expect(await readLocks(slotIssueId)).toEqual({ checkoutRunId: slotRunId, executionRunId: slotRunId });
  });

  it("answers a 409 conflict when stale adoption would take the routine slot after the old run finishes", async () => {
    const { agentId, actorRunId, slotRunId, slotIssueId, orphanIssueId, deadRunId } = await seed({
      orphanCheckoutRunStatus: "running",
    });
    // The old checkout run is still live during the terminal-lock pre-check, so
    // the lock survives it. The run then finishes before the stale-adoption
    // transaction opens. The only top-level read in assertCheckoutOwner is the
    // ownership load that precedes the adoption, so the next transaction after
    // it is the stale adoption.
    let ownershipLoaded = false;
    let runFinished = false;
    const racingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "select") {
          return (...args: Parameters<typeof target.select>) => {
            ownershipLoaded = true;
            return target.select(...args);
          };
        }
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            if (ownershipLoaded && !runFinished) {
              runFinished = true;
              await target.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, deadRunId));
            }
            return target.transaction(...args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const result = await issueService(racingDb)
      .assertCheckoutOwner(orphanIssueId, agentId, actorRunId)
      .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

    expect(runFinished).toBe(true);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatchObject({
      status: 409,
      message: "Another execution for this routine is already in progress",
    });
    expect(await readLocks(orphanIssueId)).toEqual({ checkoutRunId: deadRunId, executionRunId: null });
    expect(await readLocks(slotIssueId)).toEqual({ checkoutRunId: slotRunId, executionRunId: slotRunId });
  });

  it("still adopts the unowned checkout when no sibling holds the routine slot", async () => {
    const { agentId, actorRunId, slotIssueId, orphanIssueId } = await seed({ orphanCheckoutRunStatus: "none" });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, slotIssueId));

    const owner = await issueService(db).assertCheckoutOwner(orphanIssueId, agentId, actorRunId);

    expect(owner).toMatchObject({ checkoutRunId: actorRunId, executionRunId: actorRunId });
    expect(await readLocks(orphanIssueId)).toEqual({ checkoutRunId: actorRunId, executionRunId: actorRunId });
  });
});

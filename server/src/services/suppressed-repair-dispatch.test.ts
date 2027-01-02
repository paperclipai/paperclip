import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { suppressedRepairDispatchExclusionSql } from "./suppressed-repair-dispatch.js";
import { executionBlockerPredicate } from "./execution-blocker.js";

describe("suppressed disposition-repair dispatch", () => {
  let postgres: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    postgres = await startEmbeddedPostgresTestDatabase("suppressed-repair-");
    db = createDb(postgres.connectionString);
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await postgres?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), issueId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Repair company", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Designer", adapterType: "claude_local", status: "idle" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Revise the design", status: "todo", assigneeAgentId: agentId });
    const startedAt = new Date("2026-01-01T10:00:00Z");
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, status: "cancelled", runtimeMode: "legacy", errorCode: "legacy_disposition_repair_suppressed",
      error: "Disposition repair suppressed: recorded_disposition", contextSnapshot: { issueId },
      startedAt, runtimeModeResolvedAt: startedAt, finishedAt: new Date("2026-01-01T10:00:02Z"),
      controllerBootId: randomUUID(), executionStage: "settled",
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    }).returning();
    await db.insert(environmentLeases).values({ companyId, heartbeatRunId: run.id, issueId, provider: "local",
      status: "expired", releasedAt: new Date("2026-01-01T10:00:02Z") });
    await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId: run.id, seq: 1, eventType: "lifecycle",
      stream: "system", level: "info", message: "run started" });
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status: "resolved", ownerType: "board",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${run.id}`,
      evidence: { runId: run.id, automaticRecovery: { runId: run.id, replay: "blocked" } }, nextAction: "Automatic recovery stopped.", outcome: "blocked",
    }).returning();
    return { companyId, issueId, agentId, run, action };
  }
  const excluded = async (f: Awaited<ReturnType<typeof fixture>>) => (await db.select({ id: issueRecoveryActions.id })
    .from(issueRecoveryActions).where(and(eq(issueRecoveryActions.id, f.action.id), suppressedRepairDispatchExclusionSql()))).length === 1;
  const blocking = async (f: Awaited<ReturnType<typeof fixture>>) => (await db.select({ id: issueRecoveryActions.id })
    .from(issueRecoveryActions).where(and(eq(issueRecoveryActions.id, f.action.id), executionBlockerPredicate()))).length === 1;

  it("releases a hold recorded for a repair the gate cancelled before the adapter ran", async () => {
    const f = await fixture();
    expect(await excluded(f)).toBe(true);
    expect(await blocking(f)).toBe(false);
  });

  it.each([
    ["a recorded process", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.update(heartbeatRuns).set({ processPid: 4242 }).where(eq(heartbeatRuns.id, f.run.id));
    }],
    ["a provider event", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId: f.run.id, seq: 2,
        eventType: "adapter.invoke", stream: "system", level: "info", message: "invoke" });
    }],
    ["an unreleased lease", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.update(environmentLeases).set({ releasedAt: null, status: "active" }).where(eq(environmentLeases.heartbeatRunId, f.run.id));
    }],
    ["a remote lease", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.update(environmentLeases).set({ provider: "daytona", providerLeaseId: "remote" }).where(eq(environmentLeases.heartbeatRunId, f.run.id));
    }],
    ["failed cleanup", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.update(environmentLeases).set({ cleanupStatus: "failed" }).where(eq(environmentLeases.heartbeatRunId, f.run.id));
    }],
    ["a native session", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.update(heartbeatRuns).set({ nativeSessionId: randomUUID() }).where(eq(heartbeatRuns.id, f.run.id));
    }],
    ["another error code", async (f: Awaited<ReturnType<typeof fixture>>) => {
      await db.update(heartbeatRuns).set({ errorCode: "adapter_failed" }).where(eq(heartbeatRuns.id, f.run.id));
    }],
  ])("keeps the hold with %s", async (_label, mutate) => {
    const f = await fixture();
    await mutate(f);
    expect(await excluded(f)).toBe(false);
    expect(await blocking(f)).toBe(true);
  });
});

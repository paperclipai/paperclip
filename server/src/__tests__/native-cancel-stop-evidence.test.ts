import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import os from "node:os";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  workAssessments,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { commitNativeStatusDecision } from "../services/native-runtime/status-decision-committer.js";
import { hasNativeLocalProcessStop } from "../services/native-local-process-stop.js";
import { agentExecutionsHaveStopped } from "../services/agent-execution-stop.js";
import { resolveNativeCancellationStatus } from "../services/native-runtime/native-session-executor.js";
import { currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { readProcessStartedAt } from "../services/hot-restart.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

function startDetached() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  child.unref();
  return child;
}

async function exitedPid() {
  const child = startDetached();
  const pid = child.pid!;
  await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });
  return pid;
}

suite("native cancellation stop evidence", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let companyId: string;
  let agentId: string;
  const liveChildren: ReturnType<typeof spawn>[] = [];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-cancel-stop-");
    db = createDb(temporary.connectionString, { maxConnections: 6 });
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cancel stop evidence", issuePrefix: "CSE", defaultResponsibleUserId: "owner" });
    await db.insert(authUsers).values({ id: "owner", name: "Fixture user", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "owner", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: {}, permissions: {}, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 20 } } });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    for (const child of liveChildren) child.kill("SIGKILL");
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seedCancelledRun(pid: number, options: {
    processStartedAt?: Date;
    processHostHash?: string;
    hostname?: string;
  } = {}) {
    const issueId = randomUUID();
    const runId = randomUUID();
    const contractId = randomUUID();
    const resultId = randomUUID();
    const assessmentId = randomUUID();
    const now = new Date();
    const processStartedAt = options.processStartedAt ?? now;
    const hostname = options.hostname ?? os.hostname();

    await db.insert(issues).values({ id: issueId, companyId, title: "Stop and pause race", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1, schemaVersion: "1",
      policyVersion: "test", risk: "low", completionAuthority: "agent_claim_policy", incompleteCriteriaPolicy: "block",
      contractJson: {}, canonicalSha256: "contract-sha", createdByActorType: "system", createdByActorId: "test" });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "cancelled", runtimeMode: "native", nativeIssueId: issueId,
      invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId },
      completionContractId: contractId, startedAt: now, finishedAt: now, errorCode: "cancelled",
      processPid: pid, processGroupId: pid, processStartedAt,
      processHostHash: options.processHostHash ?? currentProcessSpaceHash(), nextEventSeq: 600,
      resultJson: { executionCancellation: { state: "requested" }, cancelledByActorType: "user", cancelledByUserId: "operator" },
    });
    await db.insert(heartbeatRunEvents).values([
      { companyId, runId, agentId, seq: 14, eventType: "native.process_start_requested", stream: "system", level: "info",
        message: "Launch requested", payload: { targetKind: "local", hostname } },
      { companyId, runId, agentId, seq: 18, eventType: "native.process_identity_recorded", stream: "system", level: "info",
        message: "Process identity recorded", payload: { targetKind: "local", hostname, processPid: pid, processGroupId: pid, processStartedAt: processStartedAt.toISOString() } },
      { companyId, runId, agentId, seq: 542, eventType: "turn.cancelled", stream: "system", level: "info", message: "Cancelled" },
    ]);
    await db.insert(nativeRunResults).values({ id: resultId, companyId, issueId, runId, completionContractId: contractId,
      serverFingerprint: "test", schemaStatus: "accepted", resultJson: { result: {} }, canonicalSha256: "result-sha" });
    const [issueRow] = await db.select().from(issues).where(eq(issues.id, issueId));
    const statusVersion = Number(issueRow!.statusVersion);
    await db.insert(workAssessments).values({ id: assessmentId, companyId, issueId, runId, contractId, resultId,
      triggerKind: "run_finished", triggerActorCompanyId: companyId, priorIssueStatus: "in_progress",
      priorStatusVersion: statusVersion, policyVersion: "phase6-v14", assessmentJson: {}, inputDigest: "assessment-sha" });
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "observed", attempt: 1, assessmentId, resultId });
    const decision = resolveNativeCancellationStatus({ scope: "run", priorIssueStatus: "in_progress", agentId });
    expect(decision.effects).toEqual([{ kind: "release_run_resources" }]);
    return { runId, issueId, assessmentId, statusVersion, decision };
  }

  it("records native.local_process_stopped when a cancelled native run's process identity is released", async () => {
    const pid = await exitedPid();
    const { runId, issueId, assessmentId, statusVersion, decision } = await seedCancelledRun(pid);

    await commitNativeStatusDecision({
      db, companyId, issueId, runId, assessmentId,
      priorStatus: "in_progress", priorStatusVersion: statusVersion, priorDecisionId: null, decision,
    });

    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(after?.processPid ?? after?.processGroupId ?? after?.processStartedAt ?? null).toBeNull();
    expect(after?.nativePhase).toBe("committed");
    expect(await hasNativeLocalProcessStop(db, companyId, runId)).toBe(true);
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
    const stopEvents = await db.select().from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, companyId), eq(heartbeatRunEvents.runId, runId),
      eq(heartbeatRunEvents.eventType, "native.local_process_stopped")));
    expect(stopEvents).toHaveLength(1);
    expect(stopEvents[0]?.payload).toMatchObject({ processPid: pid, processGroupId: pid });
  });

  it("keeps process identity when the cancelled run's process is still alive", async () => {
    const child = startDetached();
    liveChildren.push(child);
    const pid = child.pid!;
    const liveStartedAt = await readProcessStartedAt(pid);
    const { runId, issueId, assessmentId, statusVersion, decision } = await seedCancelledRun(pid, {
      processStartedAt: liveStartedAt ? new Date(liveStartedAt) : undefined,
    });

    await commitNativeStatusDecision({
      db, companyId, issueId, runId, assessmentId,
      priorStatus: "in_progress", priorStatusVersion: statusVersion, priorDecisionId: null, decision,
    });

    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(after?.processPid).toBe(pid);
    expect(after?.nativePhase).toBe("committed");
    expect(await hasNativeLocalProcessStop(db, companyId, runId)).toBe(false);
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);
  });

  it("does not prove a foreign host's local process from this host's process table", async () => {
    const pid = await exitedPid();
    const { runId, issueId, assessmentId, statusVersion, decision } = await seedCancelledRun(pid, {
      processHostHash: "other-host-process-space",
      hostname: "other-runner-host",
    });

    await commitNativeStatusDecision({
      db, companyId, issueId, runId, assessmentId,
      priorStatus: "in_progress", priorStatusVersion: statusVersion, priorDecisionId: null, decision,
    });

    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(after?.processPid).toBe(pid);
    expect(after?.nativePhase).toBe("committed");
    expect(await hasNativeLocalProcessStop(db, companyId, runId)).toBe(false);
  });
});

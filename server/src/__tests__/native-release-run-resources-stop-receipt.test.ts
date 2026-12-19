import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { hostname } from "node:os";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  completionContracts,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  issueThreadInteractions,
  issueWorkProducts,
  nativeRunFinalizations,
  nativeRunResults,
  workAssessments,
} from "@paperclipai/db";
import { and, eq } from "drizzle-orm";

import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
import { currentProcessSpaceHash, currentProcessStartedAtMs } from "../services/controller-process-identity.js";
import { appendHeartbeatRunEvent } from "../services/heartbeat-run-events.js";
import { PROCESS_IDENTITY_RECORDED } from "../services/native-local-process-stop.js";
import { NATIVE_STATUS_ARBITER_POLICY_VERSION } from "../services/native-runtime/status-arbiter.js";
import { commitNativeStatusDecision } from "../services/native-runtime/status-decision-committer.js";

describeEmbeddedPostgres("release_run_resources stop receipt", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-release-resources-receipt-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Release receipt", issuePrefix: "RRR" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Release receipt agent",
      adapterType: "codex_local",
      status: "running",
    });
  }, 30_000);

  afterAll(async () => temporary?.cleanup());

  async function seedRunCancellation(processPid: number, processStartedAt: Date, processHostHash: string) {
    const issueId = randomUUID();
    const runId = randomUUID();
    const contractId = randomUUID();
    const resultId = randomUUID();
    const assessmentId = randomUUID();
    const workProductId = randomUUID();
    const label = `release-receipt-${runId}`;

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: label,
      status: "in_progress",
      assigneeAgentId: agentId,
      workMode: "standard",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      runtimeModeResolvedAt: new Date(),
      processPid,
      processGroupId: processPid,
      processStartedAt,
      processHostHash,
      nativeIssueId: issueId,
      contextSnapshot: { issueId },
      completionContractId: contractId,
      completionContractSha256: `contract:${label}`,
      resultJson: {
        preservedMarker: `preserved:${runId}`,
        bridgeToolReceipts: {
          "preserved-receipt-key": {
            digest: `digest:${runId}`,
            tool: "workspace_write",
            state: "completed",
            result: { outcome: "completed" },
          },
        },
      },
    });
    await appendHeartbeatRunEvent(db, { companyId, runId, agentId, eventType: PROCESS_IDENTITY_RECORDED,
      payload: { targetKind: "local", hostname: hostname(), processPid, processGroupId: processPid,
        processStartedAt: processStartedAt.toISOString() } });
    await db.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "phase6-v1",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "corpus-v1", criteria: [{ id: "objective", requirement: label }] },
      canonicalSha256: `contract:${label}`,
      createdByActorType: "system",
      createdByActorId: "release-receipt-test",
    });
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId,
      issueId,
      runId,
      completionContractId: contractId,
      serverFingerprint: `fingerprint:${label}`,
      schemaStatus: "accepted",
      resultJson: {
        result: {
          reportedWorkDisposition: "completed",
          summary: label,
          attentionRequests: [],
          completionClaim: {
            contractRevision: "corpus-v1",
            objectiveSatisfied: true,
            criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [`work_product:${workProductId}`] }],
            remainingWork: [],
          },
          verification: [{ commandOrCheck: "fixture", status: "passed", artifactRef: `work_product:${workProductId}` }],
        },
        terminal: { runTerminalState: "succeeded" },
      },
      canonicalSha256: `result:${label}`,
    });
    await db.insert(issueWorkProducts).values({
      id: workProductId,
      companyId,
      issueId,
      type: "artifact",
      provider: "paperclip",
      title: `${label} evidence`,
      status: "ready_for_review",
      reviewState: "approved",
    });
    await db.insert(workAssessments).values({
      id: assessmentId,
      companyId,
      issueId,
      runId,
      contractId,
      resultId,
      triggerKind: "native_result",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 0,
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      assessmentJson: {},
      inputDigest: `assessment:${label}`,
    });
    await db.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase: "assessing",
      resultId,
      assessmentId,
    });
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_status_changed",
      status: "queued",
      payload: { issueId },
      requestedByActorType: "system",
      requestedByActorId: "release-receipt-test",
      idempotencyKey: `release-receipt:${runId}`,
    }).returning({ id: agentWakeupRequests.id });
    const [interaction] = await db.insert(issueThreadInteractions).values({
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      payload: { version: 1, prompt: label },
    }).returning({ id: issueThreadInteractions.id });
    return { issueId, runId, assessmentId, wakeId: wake!.id, interactionId: interaction!.id };
  }

  async function exitedPid() {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { detached: true, stdio: "ignore" });
    await once(child, "exit");
    return child.pid!;
  }

  it.each(["exited", "alive", "elsewhere"] as const)("records a stop receipt only before releasing a local process that this host proves stopped (%s)", async (state) => {
    const pid = state === "alive" ? process.pid : await exitedPid();
    const startedAt = state === "alive" ? new Date((await currentProcessStartedAtMs())!) : new Date(Date.now() - 60_000);
    const seeded = await seedRunCancellation(pid, startedAt, state === "elsewhere" ? "another-pid-space" : currentProcessSpaceHash());

    await commitNativeStatusDecision({
      db,
      companyId,
      issueId: seeded.issueId,
      runId: seeded.runId,
      assessmentId: seeded.assessmentId,
      priorStatus: "in_progress",
      priorStatusVersion: 0,
      priorDecisionId: null,
      decision: {
        policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
        statusAction: "cancelled",
        toStatus: "cancelled",
        reasonCode: "cancellation_issue_authorized",
        unblockDescriptor: null,
        effects: [{ kind: "release_checkout" }, { kind: "release_run_resources" }],
      },
    });

    const [run] = await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, seeded.runId), eq(heartbeatRuns.companyId, companyId)));
    const receipts = await db.select().from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.runId, seeded.runId), eq(heartbeatRunEvents.eventType, "native.local_process_stopped")));
    expect(run?.nativePhase).toBe("committed");
    if (state === "exited") {
      expect(run).toMatchObject({ processPid: null, processGroupId: null, processStartedAt: null });
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.payload).toMatchObject({ processPid: pid, processGroupId: pid });
    } else {
      expect(run).toMatchObject({ processPid: pid, processGroupId: pid });
      expect(receipts).toHaveLength(0);
    }
  }, 30_000);
});

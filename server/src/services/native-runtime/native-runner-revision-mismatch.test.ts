import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import {
  environmentTaskErrorCodeData,
  JsonRpcCallError,
  PluginEnvironmentTaskError,
} from "@paperclipai/plugin-sdk";
import type { NativeExecutionInputV1 } from "@paperclipai/paperclip-runner";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { hasPendingRunCleanup } from "../execution-blocker.js";
import { heartbeatService } from "../heartbeat.js";
import { RUNNER_REVISION_MISMATCH_CODE, RUNNER_REVISION_MISMATCH_RETRY } from "../runner-revision-mismatch.js";
import { buildNativeCompletionContract } from "./completion-contracts.js";
import { prepareNativeHeartbeatRun } from "./prepare-native-run.js";

const provider = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../../vendor/paperclip-runner/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>()),
  executeNativeSession: provider.execute,
}));

import { executePaperclipNativeSession, nativeSessionFailureSourceCode } from "./native-session-executor.js";

function executeEnvironmentTaskMismatch() {
  return Object.assign(
    new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
    {
      data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
      pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
    },
  );
}

describe("native runner_revision_mismatch failure classification", () => {
  it("classifies a typed executeEnvironmentTask runner_revision_mismatch error instead of native_session_interrupted", () => {
    expect(nativeSessionFailureSourceCode(executeEnvironmentTaskMismatch())).toBe(RUNNER_REVISION_MISMATCH_CODE);
  });

  it("classifies a wrapped JsonRpcCallError runner_revision_mismatch cause", () => {
    const rpc = new JsonRpcCallError({
      code: -32002,
      message: "The installed Runner does not match the expected revision",
      data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
    });
    expect(nativeSessionFailureSourceCode(new Error("Plugin Runner task failed", { cause: rpc }))).toBe(
      RUNNER_REVISION_MISMATCH_CODE,
    );
  });

  it("does not trust plain text without typed environment task error metadata", () => {
    expect(
      nativeSessionFailureSourceCode(
        new Error("Plugin-provided Runner execution operation unavailable: runner_revision_mismatch"),
      ),
    ).toBe("native_session_interrupted");
  });
});

describe("pre-turn native runner_revision_mismatch coordinator cleanup and retry admission", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-runner-mismatch-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Runner mismatch", issuePrefix: "NRM" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex agent",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex", model: "test-model" },
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "board-user",
      status: "active",
      membershipRole: "member",
    });
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  }, 60_000);

  it("settles the pre-turn coordinator claim so the scheduled runner_revision_wait retry is runnable", async () => {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Wait for runner update",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
      createdByUserId: "board-user",
      responsibleUserId: "board-user",
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const runId = randomUUID();
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: issueId,
        responsibleUserId: "board-user",
        invocationSource: "automation",
        triggerDetail: "system",
        contextSnapshot: { issueId },
      })
      .returning();
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));

    const native = await prepareNativeHeartbeatRun({ db, run: run!, issue: issue!, environmentLeaseId: randomUUID() });
    const [contract] = await db.select().from(completionContracts).where(eq(completionContracts.issueId, issueId));
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "observed" });

    const execution: NativeExecutionInputV1 = {
      schema: "paperclip.native-execution-input.v1",
      binding: { companyId, runId, issueId, agentId, executionWorkspaceId: runId },
      provider: { kind: "codex", model: "test-model" },
      task: { identifier: issueId, title: issue!.title, description: null, prompt: "Wait for runner update.", workMode: "standard" },
      workspace: { cwd: "/tmp", repoUrl: null, repoRef: null, branchName: null },
      session: {
        normalizedSessionId: native.normalizedSessionId,
        driverKind: "codex_app_server",
        protocolVersion: 1,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      },
      completionContract: {
        id: contract!.id,
        sha256: contract!.canonicalSha256,
        schemaVersion: "paperclip.completion-contract.v1",
        contract: buildNativeCompletionContract(issue!, { revision: contract!.revision }),
      },
      interactionResponses: [],
      credentialBindings: [],
    };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: execution } }).where(eq(heartbeatRuns.id, runId));

    const mismatch = executeEnvironmentTaskMismatch();
    provider.execute.mockReset().mockRejectedValue(mismatch);

    await expect(
      executePaperclipNativeSession({
        db,
        execution,
        runnerInstanceId: native.runnerInstanceId,
        backend: {
          descriptor: async () => {
            throw new Error("Unexpected descriptor call");
          },
          openSession: async () => {
            throw new Error("Unexpected openSession call");
          },
        },
      }),
    ).rejects.toBe(mismatch);

    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
    expect(coordinator).toMatchObject({
      phase: "terminal_failure",
      failureCode: RUNNER_REVISION_MISMATCH_CODE,
      leaseOwner: null,
      nextAttemptAt: null,
      resultId: null,
    });
    expect(await hasPendingRunCleanup(db, companyId, runId)).toBe(false);

    // Mark the failed run as failRun does and schedule the real runner_revision_wait retry via heartbeatService.
    await db
      .update(heartbeatRuns)
      .set({
        status: "failed",
        errorCode: RUNNER_REVISION_MISMATCH_CODE,
        error: mismatch.message,
        finishedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));

    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    const scheduled = await heartbeat.scheduleBoundedRetry(runId, {
      ...RUNNER_REVISION_MISMATCH_RETRY,
      now: new Date(),
      random: () => 0,
    });
    expect(scheduled.outcome).toBe("scheduled");

    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId)));
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: RUNNER_REVISION_MISMATCH_RETRY.retryReason,
      scheduledRetryAttempt: 1,
    });
    expect(await heartbeat.promoteDueScheduledRetries(retries[0]!.scheduledRetryAt!)).toMatchObject({
      promoted: 1,
      runIds: [retries[0]!.id],
    });
  }, 60_000);
});

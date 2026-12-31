import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns, issues, nativeRunFinalizations,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { claimNativeSessionResumptions } from "./native-finalization-reconciler.js";

describe("native same-run recovery while a sibling routine execution holds the lane", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-native-routine-busy-");
    db = createDb(temporary.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => temporary?.cleanup());

  it("waits without a failed claim, then claims when the sibling ends", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const routineId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Routine busy", issuePrefix: `RB${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Resume agent", adapterType: "codex_local", status: "running" });

    const issueId = randomUUID();
    const runId = randomUUID();
    const routine = { originKind: "routine_execution", originId: routineId, originFingerprint: "daily" };
    await db.insert(issues).values({ id: issueId, companyId, title: "Waiting execution", status: "in_progress",
      assigneeAgentId: agentId, workMode: "standard", ...routine });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, nativeIssueId: issueId, status: "failed", runtimeMode: "native",
      runtimeModeResolvedAt: new Date(), contextSnapshot: { issueId },
      startedAt: new Date(), finishedAt: new Date(), errorCode: "native_session_interrupted",
      runnerProfileJson: {
        mode: "native",
        nativeExecutionInput: { schema: "paperclip.native-execution-input.v1", binding: { runId } },
        sessionCheckpoint: { backendKind: "codex_app_server", sessionId: "persisted-session", identity: { runId },
          providerSessionId: "provider-session", activeTurnId: "active-turn" },
      },
    });
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId,
      phase: "retryable_failure", attempt: 1, nextAttemptAt: new Date(0) });

    // A later execution of the same routine already holds the lane.
    const siblingIssueId = randomUUID();
    const siblingRunId = randomUUID();
    await db.insert(issues).values({ id: siblingIssueId, companyId, title: "Running execution", status: "in_progress",
      assigneeAgentId: agentId, workMode: "standard", ...routine });
    await db.insert(heartbeatRuns).values({ id: siblingRunId, companyId, agentId, status: "running",
      contextSnapshot: { issueId: siblingIssueId } });
    await db.update(issues).set({ executionRunId: siblingRunId }).where(eq(issues.id, siblingIssueId));

    const now = new Date();
    const onError = vi.fn();
    const claims = await claimNativeSessionResumptions({ db, runnerInstanceId: "default", runIds: [runId], now, onError });
    expect(claims).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    const [coordinator] = await db.select().from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, runId));
    expect(coordinator).toMatchObject({ phase: "retryable_failure", leaseOwner: null });
    expect(coordinator!.nextAttemptAt).toEqual(new Date(now.getTime() + 30_000));

    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, siblingIssueId));
    const later = new Date(now.getTime() + 31_000);
    const recovered = await claimNativeSessionResumptions({ db, runnerInstanceId: "default", runIds: [runId], now: later, onError });
    expect(recovered).toEqual([{ runId, leaseOwner: expect.stringContaining("default:resume:"), attempt: 1 }]);
    expect(onError).not.toHaveBeenCalled();
  });
});

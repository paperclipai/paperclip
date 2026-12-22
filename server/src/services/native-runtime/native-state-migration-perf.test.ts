import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { antigravityExecution } from "./antigravity.test-fixture.js";
import {
  assertRetainedNativeSourceArchiveSettled,
  migrateRunnerdStateRootForExecution,
  scopedRunnerdStateRoot,
} from "./native-session-executor.js";

const support = await getEmbeddedPostgresTestSupport();
const pgSuite = support.supported ? describe : describe.skip;

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createWarmFollowupExecution(cwd: string, suffix: string, runId: string): NativeExecutionInput {
  const base = antigravityExecution({
    runId,
    issueId: `issue-${suffix}`,
    workspaceId: `workspace-${suffix}`,
    sessionId: `session-${suffix}`,
  });
  if (!("runtimeContext" in base)) {
    throw new Error("Expected antigravityExecution fixture to include runtimeContext");
  }
  return {
    ...base,
    workspace: { ...base.workspace, cwd },
    session: {
      ...base.session,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    },
  } as NativeExecutionInput;
}

async function seedPriorControlPlaneState(execution: NativeExecutionInput, runnerInstanceId: string) {
  const scoped = scopedRunnerdStateRoot(execution);
  await mkdir(join(scoped, "control-plane"), { recursive: true });
  const identity = {
    companyId: execution.binding.companyId,
    agentId: execution.binding.agentId,
    issueId: execution.binding.issueId,
    runId: execution.binding.runId,
    sessionId: execution.session.normalizedSessionId,
    normalizedSessionId: execution.session.normalizedSessionId,
    executionWorkspaceId: execution.binding.executionWorkspaceId,
    runnerInstanceId,
    environmentLeaseId: "lease-prior-1",
  };
  await writeFile(
    join(scoped, "control-plane", "control-plane-state.json"),
    JSON.stringify({
      schema: "paperclip.runner.durable.control-plane-state.v1",
      identity,
      commands: [{ status: "completed" }],
      committedEvents: [{ eventType: "run.terminal", envelope: identity }],
    }),
    "utf8",
  );
}

describe("migrateRunnerdStateRootForExecution warm follow-up overlap and deduplication", () => {
  it("overlaps archive-settled check with prior-run lookup and queries heartbeat_runs exactly once", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-state-migration-overlap-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));

    const suffix = `overlap-${randomUUID().slice(0, 8)}`;
    const priorExecution = createWarmFollowupExecution(root, suffix, `run-${suffix}-1`);
    const currentExecution = createWarmFollowupExecution(root, suffix, `run-${suffix}-2`);
    await seedPriorControlPlaneState(priorExecution, `runner-${suffix}`);

    let arrived = 0;
    let releaseBarrier!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const waitAtBarrier = async () => {
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await Promise.race([
        bothArrived,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("expected archive-settled and prior-run queries to overlap")), 500),
        ),
      ]);
    };

    let archiveQueryCount = 0;
    let heartbeatRunQueryCount = 0;

    const makeChain = (loader: () => Promise<unknown[]>) => {
      const chain: Record<string, unknown> = {
        where: () => chain,
        limit: () => chain,
        then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
          loader().then(resolve, reject),
      };
      return chain;
    };

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === nativeRunFinalizations) {
            return makeChain(async () => {
              archiveQueryCount += 1;
              await waitAtBarrier();
              return [];
            });
          }
          if (table === heartbeatRuns) {
            return makeChain(async () => {
              heartbeatRunQueryCount += 1;
              await waitAtBarrier();
              return [
                {
                  status: "succeeded",
                  runnerProfileJson: { nativeExecutionInput: priorExecution },
                },
              ];
            });
          }
          return makeChain(async () => []);
        },
      }),
    } as unknown as Db;

    await migrateRunnerdStateRootForExecution({
      db,
      execution: currentExecution,
      allowVerifiedBackup: true,
      retainedWarmOwnerRunId: priorExecution.binding.runId,
      allowLocalRecovery: false,
      skipWarmRestore: true,
    });

    expect(archiveQueryCount).toBe(1);
    expect(heartbeatRunQueryCount).toBe(1);
  });

  it("stays fail-closed when archive-settled rejects or prior run is still active", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-state-migration-failclosed-"));
    tempDirs.push(root);
    await mkdir(join(root, "state"), { recursive: true });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "state"));

    const suffix = `failclosed-${randomUUID().slice(0, 8)}`;
    const priorExecution = createWarmFollowupExecution(root, suffix, `run-${suffix}-1`);
    const currentExecution = createWarmFollowupExecution(root, suffix, `run-${suffix}-2`);
    await seedPriorControlPlaneState(priorExecution, `runner-${suffix}`);

    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        where: () => chain,
        limit: () => chain,
        then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };

    const activePriorDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === nativeRunFinalizations) return makeChain([]);
          if (table === heartbeatRuns) {
            return makeChain([
              {
                status: "running",
                runnerProfileJson: { nativeExecutionInput: priorExecution },
              },
            ]);
          }
          return makeChain([]);
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => [],
        }),
      }),
    } as unknown as Db;

    await expect(
      migrateRunnerdStateRootForExecution({
        db: activePriorDb,
        execution: currentExecution,
        allowVerifiedBackup: true,
        retainedWarmOwnerRunId: priorExecution.binding.runId,
        allowLocalRecovery: false,
        skipWarmRestore: true,
      }),
    ).rejects.toThrow("prior_owner_active");
  });
});

pgSuite("assertRetainedNativeSourceArchiveSettled and company_issue index (embedded postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";
  let issueId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-state-migration-pg-");
    db = createDb(temporary.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "SMP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Mayer",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "State migration index test",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: "SMP-1",
    });
  }, 120_000);

  afterAll(async () => {
    if (temporary) await temporary.cleanup();
  }, 60_000);

  it("creates native_run_finalizations_company_issue_idx and enforces unsettled vs settled archive intents", async () => {
    const indexes = await db.execute(
      sql`select indexname, indexdef from pg_indexes where tablename = 'native_run_finalizations' and indexname = 'native_run_finalizations_company_issue_idx'`,
    );
    expect(indexes).toHaveLength(1);

    const stateKey = "a".repeat(64);
    const fingerprint = "b".repeat(64);

    await expect(
      assertRetainedNativeSourceArchiveSettled(db, { companyId, issueId, stateKey }),
    ).resolves.toBeUndefined();

    const settledRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: settledRunId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      invocationSource: "assignment",
      status: "succeeded",
    });
    await db.insert(nativeRunFinalizations).values({
      runId: settledRunId,
      companyId,
      issueId,
      phase: "committed",
      recoveryHistory: [
        {
          kind: "native_cleanup_source_archive",
          phase: "prepared",
          version: 1,
          requestId: "native-cleanup:req-settled",
          stateKey,
          sourceFingerprint: fingerprint,
        },
        {
          kind: "native_cleanup_maintenance",
          phase: "settled",
          sourceArchiveRequestId: "native-cleanup:req-settled",
          sourceFingerprint: fingerprint,
        },
      ],
    });

    await expect(
      assertRetainedNativeSourceArchiveSettled(db, { companyId, issueId, stateKey }),
    ).resolves.toBeUndefined();

    const unsettledRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: unsettledRunId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      invocationSource: "assignment",
      status: "succeeded",
    });
    await db.insert(nativeRunFinalizations).values({
      runId: unsettledRunId,
      companyId,
      issueId,
      phase: "observed",
      recoveryHistory: [
        {
          kind: "native_cleanup_source_archive",
          phase: "prepared",
          version: 1,
          requestId: "native-cleanup:req-unsettled",
          stateKey,
          sourceFingerprint: fingerprint,
        },
      ],
    });

    await expect(
      assertRetainedNativeSourceArchiveSettled(db, { companyId, issueId, stateKey }),
    ).rejects.toThrow("native_session_cleanup_quarantined");
  });
});

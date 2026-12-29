import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { currentProcessSpaceHash, currentProcessStartedAtMs } from "./controller-process-identity.js";
import { appendHeartbeatRunEvent } from "./heartbeat-run-events.js";
import { inheritedLocalExecutionsStopped, PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED, recordedLocalExecutionStopped } from "./native-local-process-stop.js";
import { provenStoppedOwnNativeSession, scopedRunnerdStateRoot } from "./native-runtime/native-session-executor.js";

const support = await getEmbeddedPostgresTestSupport();

// Phase 2: a bound local execution is judged by the shared prover
// (proveOwnerGone), in the PID space the row recorded.
(support.supported ? describe : describe.skip)("recordedLocalExecutionStopped", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("native-local-stop-");
    db = createDb(database.connectionString, { maxConnections: 2 });
    companyId = randomUUID(); agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Local stop", issuePrefix: `L${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "general", adapterType: "codex_local",
      status: "idle" });
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  /** A failed run with its process identity bound by the launch event. */
  async function execution(input: { pid: number; startedAt: Date; processHostHash: string | null }) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed", runtimeMode: "native",
      processPid: input.pid, processGroupId: input.pid, processStartedAt: input.startedAt,
      processHostHash: input.processHostHash }).returning();
    await appendHeartbeatRunEvent(db, { companyId, runId: run!.id, agentId, eventType: PROCESS_IDENTITY_RECORDED,
      payload: { targetKind: "local", hostname: hostname(), processPid: input.pid, processGroupId: input.pid,
        processStartedAt: input.startedAt.toISOString() } });
    return run!;
  }
  const deadPid = 2_000_000_001;
  const minuteAgo = () => new Date(Date.now() - 60_000);
  const ownStart = async () => new Date((await currentProcessStartedAtMs())!);

  it("is stopped when its dead PID was recorded in this PID space", async () => {
    expect(await recordedLocalExecutionStopped(db, await execution({ pid: deadPid, startedAt: minuteAgo(),
      processHostHash: currentProcessSpaceHash() }))).toBe(true);
  });

  it("is never stopped by a dead PID recorded in another PID space", async () => {
    expect(await recordedLocalExecutionStopped(db, await execution({ pid: deadPid, startedAt: minuteAgo(),
      processHostHash: "another-pid-space" }))).toBe(false);
  });

  it("keeps the host-bound proof for a row saved before its PID space", async () => {
    expect(await recordedLocalExecutionStopped(db, await execution({ pid: deadPid, startedAt: minuteAgo(),
      processHostHash: null }))).toBe(true);
  });

  it("is not stopped while the same process is alive", async () => {
    expect(await recordedLocalExecutionStopped(db, await execution({ pid: process.pid, startedAt: await ownStart(),
      processHostHash: currentProcessSpaceHash() }))).toBe(false);
  });

  it("is stopped when a later process reused its PID and leads the group", async () => {
    // This test process started definitely after the recorded execution.
    const recorded = new Date((await ownStart()).getTime() - 5_000);
    // A group with this id is either empty or led by this later process, so
    // it cannot hold the recorded execution's children.
    expect(await recordedLocalExecutionStopped(db, await execution({ pid: process.pid, startedAt: recorded,
      processHostHash: currentProcessSpaceHash() }))).toBe(true);
  });

  async function reusedRunner(input: { pid?: number; startedAt?: Date; successorPid?: number; sessionId?: string; launched?: boolean }) {
    const nativeSessionId = randomUUID(), runnerInstanceId = randomUUID();
    const pid = input.pid ?? deadPid, startedAt = input.startedAt ?? minuteAgo();
    const owner = await execution({ pid, startedAt, processHostHash: currentProcessSpaceHash() });
    await db.update(heartbeatRuns).set({ nativeSessionId, runnerInstanceId, createdAt: minuteAgo() })
      .where(eq(heartbeatRuns.id, owner.id));
    const successorPid = input.successorPid ?? pid;
    const [successor] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", runtimeMode: "native",
      nativeSessionId: input.sessionId ?? nativeSessionId, runnerInstanceId, processPid: successorPid,
      processGroupId: successorPid, processStartedAt: startedAt, processHostHash: currentProcessSpaceHash() }).returning();
    if (input.launched !== false) await appendHeartbeatRunEvent(db, { companyId, runId: successor!.id, agentId,
      eventType: PROCESS_START_REQUESTED, payload: { hostname: hostname() } });
    expect(await recordedLocalExecutionStopped(db, successor!)).toBe(false);
    return successor!;
  }

  it("proves the stop of a reused runner from the run that launched it", async () => {
    const runs = [await reusedRunner({}), await reusedRunner({ launched: false }), await reusedRunner({})];
    expect(await inheritedLocalExecutionsStopped(db, runs)).toEqual(new Set([runs[0]!.id, runs[2]!.id]));
  });

  it.each([
    ["the reused runner is alive", async () => ({ pid: process.pid, startedAt: await ownStart() })],
    ["the run recorded another process", async () => ({ successorPid: deadPid + 1 })],
    ["the runner belongs to another session", async () => ({ sessionId: randomUUID() })],
    ["the run never asked for a runner", async () => ({ launched: false })],
  ])("proves no inherited stop when %s", async (_label, input) => {
    expect(await inheritedLocalExecutionsStopped(db, [await reusedRunner(await input())])).toEqual(new Set());
  });

  it.each([
    ["the close already proved the lineage stopped", { receipt: { pid: deadPid, ageMs: 0 }, verified: false }, true],
    ["the lineage is proven stopped now", { receipt: null, verified: true }, true],
    ["a tool is still alive or the runner lost its journal", { receipt: null, verified: false }, false],
    ["another runner's lineage was proven stopped", { receipt: { pid: deadPid + 1, ageMs: 0 }, verified: false }, false],
    ["an earlier runner with the same PID was proven stopped", { receipt: { pid: deadPid, ageMs: 600_000 }, verified: false }, false],
  ] as const)("needs proof that a reused runner's tools stopped: %s", async (_label, input, expected) => {
    const base = await mkdtemp(join(tmpdir(), "reused-runner-lineage-"));
    try {
      const binary = join(base, "runnerd"), calls = join(base, "calls");
      await writeFile(binary, `#!/bin/sh\necho call >> '${calls}'\necho '${JSON.stringify({
        schema: "paperclip.runner.process-lineage-reap.v1", verified: input.verified,
        reason: input.verified ? null : "unattributed_orphan", journals: 1, signalled: 0, remaining: input.verified ? [] : [4242],
      })}'\n`);
      await chmod(binary, 0o755);
      vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", base);
      vi.stubEnv("PAPERCLIP_RUNNER_BINARY", binary);
      const run = await reusedRunner({});
      const execution = {
        schema: "paperclip.native-execution-input.v1", provider: { kind: "codex", model: null },
        binding: { companyId, issueId: randomUUID(), agentId, runId: run.id, executionWorkspaceId: "workspace" },
        task: { identifier: "TEST", title: "Continue", description: null, prompt: "Continue", workMode: "standard" },
        workspace: { cwd: base, repoUrl: null, repoRef: null, branchName: null },
        session: { normalizedSessionId: run.nativeSessionId!, driverKind: "codex_app_server", protocolVersion: 1,
          lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
        completionContract: { id: "contract", sha256: "sha", schemaVersion: "paperclip.completion-contract.v1",
          contract: { revision: "1", objective: "Continue", criteria: [{ id: "objective", requirement: "Continue" }] } },
        interactionResponses: [], credentialBindings: [],
      };
      const root = scopedRunnerdStateRoot(execution as never), runner = join(root, "runner");
      await mkdir(join(runner, "process-lineage"), { recursive: true });
      await mkdir(join(root, "control-plane"));
      for (const file of ["control-plane/control-plane-state.json", "runner/runner-state.json", "runner/codex-provider-state.json"])
        await writeFile(join(root, file), "{}");
      const receipt = join(runner, "process-lineage", "reaped.json");
      if (input.receipt) await writeFile(receipt, JSON.stringify({ schema: "paperclip.runner.process-lineage-reap.v1",
        runnerPid: input.receipt.pid, reapedAt: new Date(Date.now() - input.receipt.ageMs).toISOString() }));
      const stopped = await provenStoppedOwnNativeSession(db, { ...run, runnerProfileJson: { nativeExecutionInput: execution } });
      expect(stopped).toEqual(expected ? { processPid: deadPid, processGroupId: deadPid, providerPids: [] } : null);
      expect(existsSync(receipt)).toBe(expected || input.receipt !== null);
      if (!expected) {
        const again = await provenStoppedOwnNativeSession(db, { ...run, runnerProfileJson: { nativeExecutionInput: execution } });
        expect(again).toBeNull();
        expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(base, { recursive: true, force: true });
    }
  });
});

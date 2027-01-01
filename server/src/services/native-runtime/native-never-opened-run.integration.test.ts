import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { agents, companies, completionContracts, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issues,
  nativeRunFinalizations, nativeRunnerCheckpoints, nativeRunResults } from "@paperclipai/db";
import { describeEmbeddedPostgres } from "../../__tests__/helpers/native-restart.js";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { captureLegacyDurablePrpCheckpoint, DurablePrpControlPlane, parseNativeExecutionInput,
  type NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "../native-process-start-events.js";
import { ensureNativeCompletionContract } from "./completion-contracts.js";
import * as nativeControllerRecovery from "./native-controller-recovery.js";
import * as harnessStorage from "./native-harness-backup-storage.js";
import { insertMigratedNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import { findNativeSessionResumeRun, nativeToolContractFingerprintForTarget, rebindNativeSessionCheckpoint } from "./native-session-resume.js";
import { buildNativeHarnessBackupManifest, migrateRunnerdStateRootForExecution, priorLeaseReleaseWait,
  resolveNativeHarnessPersistenceProfile, restoreRemoteSuspendedRunnerCheckpoint,
  scopedRunnerdStateRoot } from "./native-session-executor.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

type Opened = "connected" | "command delivered" | "ticket used" | "session opened" | "third command" | "replayed";

describeEmbeddedPostgres("follow-ups after a run that never opened its session", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: ReturnType<typeof createDb>;
  const roots: string[] = [];
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("native-never-opened-"); db = createDb(database.connectionString); }, 90_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  async function controllerState(identity: Record<string, string>, stage: "settled" | "never opened", opened?: Opened) {
    const directory = await mkdtemp(join(tmpdir(), "native-never-opened-controller-"));
    roots.push(directory);
    const artifact = { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` };
    const control = new DurablePrpControlPlane({ stateDirectory: directory, identity: identity as never,
      expectedRunnerVersion: artifact.version, expectedRunnerDigest: artifact.digest });
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    control.persistRunAttachTemplate(template);
    control.queueCommand("run.prepare", template);
    control.queueCommand("session.open", { reuse: "same_session" });
    control.issueBootstrapTicket(60_000);
    if (stage === "settled") {
      control.queueCommand("turn.start");
      control.queueCommand("runner.suspend");
      for (const command of control.store.state.commands) Object.assign(command, { status: "completed", result: { status: "completed" } });
    }
    const state = JSON.parse(JSON.stringify(control.store.state));
    await control.stop();
    if (opened === "connected") state.connectionCount = 1;
    if (opened === "command delivered") state.commandDeliveryCounts = { [state.commands[0].commandId]: 1 };
    if (opened === "replayed") state.replayDeliveries = 1;
    if (opened === "ticket used") (Object.values(state.tickets)[0] as { usedAt: unknown }).usedAt = Date.now();
    if (opened === "session opened") Object.assign(state.commands[1], { status: "completed", result: { status: "completed" } });
    if (opened === "third command") state.commands.push({ ...state.commands[1], commandId: randomUUID(), type: "turn.start",
      controllerSeq: state.commands[1].controllerSeq + 1 });
    const bytes = JSON.stringify(state);
    return { bytes, checkpoint: captureLegacyDurablePrpCheckpoint(bytes, identity as never, artifact) };
  }

  async function history(failures: 0 | 1 | 2 | 3, opened?: Opened, own?: Opened | "never opened") {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "61".repeat(32));
    const base = await realpath(await mkdtemp(join(tmpdir(), "native-never-opened-")));
    roots.push(base);
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(base, "state"));
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), sessionId = randomUUID();
    const [sourceId, cutId, currentId] = [randomUUID(), randomUUID(), randomUUID()];
    const runnerInstanceId = randomUUID(), executionWorkspaceId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Interrupted start", issuePrefix: `N${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Continue after a restart" });
    const completion = await ensureNativeCompletionContract({ db, companyId,
      issue: { id: issueId, title: "Continue after a restart", description: null }, actorId: agentId });
    const execution = (runId: string): NativeExecutionInput => parseNativeExecutionInput({
      schema: "paperclip.native-execution-input.v3", executionMode: "default", planningContext: null,
      binding: { companyId, agentId, issueId, runId, executionWorkspaceId }, provider: { kind: "codex", model: null },
      task: { identifier: "N-1", title: "Continue", description: null, prompt: "Continue", workMode: "standard" },
      workspace: { cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
      session: { normalizedSessionId: sessionId, driverKind: "codex_app_server", protocolVersion: 1, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
      completionContract: { id: completion.row.id, sha256: completion.row.canonicalSha256, schemaVersion: completion.row.schemaVersion, contract: completion.contract },
      runtimeContext: { ...nativeRuntimeContextFixture() }, interactionResponses: [], credentialBindings: [] });
    const snapshot = (runId: string, cursor: string | null) => ({ backendKind: "runner", driverKind: "codex_app_server",
      sessionId: "provider-thread", providerSessionId: "provider-thread", cursor, activeTurnId: null, terminal: null,
      pendingRuntimeRequests: [], goal: null, identity: { companyId, agentId, issueId, runId, sessionId } });
    const identity = (runId: string) => ({ runId, normalizedSessionId: sessionId, runnerInstanceId,
      environmentLeaseId: `lease-${runId}`, turnId: `turn-${runId}`, itemId: `item-${runId}` });
    const at = (minute: number) => new Date(Date.now() - (60 - minute) * 60_000);
    const lease = (runId: string) => ({ companyId, issueId, heartbeatRunId: runId, provider: "daytona", providerLeaseId: `sandbox-${runId}`,
      status: "released", cleanupStatus: "success", releasedAt: new Date() });

    const settled = await controllerState(identity(sourceId), "settled");
    await db.insert(heartbeatRuns).values({ id: sourceId, companyId, agentId, nativeIssueId: issueId, nativeSessionId: sessionId, runnerInstanceId,
      runtimeMode: "native", status: "succeeded", createdAt: at(0), finishedAt: at(5), completionContractId: completion.row.id,
      completionContractSha256: completion.row.canonicalSha256, runnerProfileJson: { nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("local", "codex"), nativeExecutionInput: execution(sourceId),
        sessionCheckpoint: snapshot(sourceId, "2"), nativeControllerRecovery: nativeControllerRecovery.createNativeControllerRecovery(snapshot(sourceId, "2") as never,
          { configDigest: `sha256:${"b".repeat(64)}`, processConfigDigest: null }, { runId: sourceId, runnerInstanceId, normalizedSessionId: sessionId }) } });
    const [result] = await db.insert(nativeRunResults).values({ companyId, issueId, runId: sourceId, completionContractId: completion.row.id,
      serverFingerprint: "fixture", schemaStatus: "accepted", resultJson: {}, canonicalSha256: "a".repeat(64) }).returning();
    await db.insert(nativeRunFinalizations).values({ companyId, issueId, runId: sourceId, phase: "committed", resultId: result!.id });
    await db.insert(environmentLeases).values(lease(sourceId));
    await db.transaction(tx => insertMigratedNativeRunnerCheckpoint(tx, { companyId, issueId, runId: sourceId }, settled.checkpoint));

    const refused = async (runId: string, minute: number, failureCode: string) => {
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, nativeSessionId: sessionId,
        runnerInstanceId, runtimeMode: "native", status: "failed", errorCode: failureCode, createdAt: at(minute), finishedAt: at(minute + 5),
        completionContractId: completion.row.id, completionContractSha256: completion.row.canonicalSha256,
        runnerProfileJson: { nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("local", "codex"), nativeExecutionInput: execution(runId), sessionCheckpoint: snapshot(runId, null) } });
      await db.insert(nativeRunFinalizations).values({ companyId, issueId, runId, phase: "terminal_failure", recoveryState: "blocked", failureCode });
      await db.insert(environmentLeases).values(lease(runId));
      return runId;
    };
    const cut = await controllerState(identity(cutId), "never opened", opened);
    if (failures > 0) {
      await refused(cutId, 10, "runner_harness_state_mismatch");
      await db.insert(heartbeatRunEvents).values({ companyId, runId: cutId, agentId, seq: 0, eventType: PROCESS_START_REQUESTED, stream: "system", level: "info" });
      await db.transaction(tx => insertMigratedNativeRunnerCheckpoint(tx, { companyId, issueId, runId: cutId }, cut.checkpoint));
    }
    let lastRefusedId: string = cutId;
    for (let index = 1; index < failures; index++) lastRefusedId = await refused(randomUUID(), 10 + index * 10, "native_continuation_requires_reconciliation");
    await db.insert(heartbeatRuns).values({ id: currentId, companyId, agentId, nativeIssueId: issueId, nativeSessionId: sessionId,
      runtimeMode: "native", status: "running", createdAt: at(50), runnerProfileJson: {}, runnerInstanceId });
    const ownState = own ? await controllerState(identity(currentId), "never opened", own === "never opened" ? undefined : own) : null;
    if (ownState) await db.transaction(tx => insertMigratedNativeRunnerCheckpoint(tx, { companyId, issueId, runId: currentId }, ownState.checkpoint));

    const current = execution(currentId), root = scopedRunnerdStateRoot(current);
    const writeBackup = async (backupsRoot: string) => {
      const backupRoot = join(backupsRoot, "current");
      for (const directory of resolveNativeHarnessPersistenceProfile(current).directories) await mkdir(join(backupRoot, directory.name), { recursive: true, mode: 0o700 });
      await writeFile(join(backupRoot, "runner/runner-state.json"), JSON.stringify({ schema: "paperclip.runner.durable.state.v1",
        ...identity(sourceId), lifecycle: "suspended" }), { mode: 0o600 });
      await writeFile(join(backupRoot, "runner/codex-provider-state.json"), JSON.stringify({ schema: "paperclip.runner.codex-provider-state.v1",
        lifecycle: "prepared", threadId: "provider-thread", providerSessionId: null, activeProviderTurnId: null,
        config: { provider: "codex", driver: "codex_app_server" } }), { mode: 0o600 });
      await writeFile(join(backupRoot, "manifest.json"), JSON.stringify(buildNativeHarnessBackupManifest({ backupRoot, execution: current,
        runnerInstanceId, sourceProviderLeaseId: `sandbox-${sourceId}`,
        providerSessionIdentity: { providerSessionId: "provider-thread", providerBackendSessionId: null, providerSessionIdentity: null } })), { mode: 0o600 });
    };
    if (failures === 1) {
      await mkdir(join(root, "control-plane"), { recursive: true, mode: 0o700 });
      await writeFile(join(root, "control-plane/control-plane-state.json"), cut.bytes, { mode: 0o600 });
      await writeBackup(join(root, "failover-backups"));
    }
    vi.spyOn(harnessStorage, "durableNativeHarnessStorage").mockReturnValue({ provider: "s3" } as never);
    const download = vi.spyOn(harnessStorage, "restoreDurableNativeHarnessBackup").mockImplementation(async request => {
      if (!existsSync(join(request.backupRoot, "current"))) await writeBackup(request.backupRoot);
      return true;
    });
    const writeOwnState = async () => {
      await mkdir(join(root, "control-plane"), { recursive: true, mode: 0o700 });
      await writeFile(join(root, "control-plane/control-plane-state.json"), ownState!.bytes, { mode: 0o600 });
    };
    const claim = { kind: "bootstrap_incomplete" as const, runId: currentId, leaseOwner: "controller", controllerGeneration: 2,
      providerAttempt: 1, restartKind: "hard" as const, recoveryRequestId: null };
    const follow = (restarted = false) => migrateRunnerdStateRootForExecution({ db, ...(restarted ? { restartRecovery: claim } : {}), execution: current, allowVerifiedBackup: true, allowLocalRecovery: false,
      runnerExecutionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace", environmentId: "environment", leaseId: `lease-${currentId}`,
        providerKey: "daytona", reusableLeaseConfigured: false, runner: { execute: vi.fn(async () => ({ exitCode: 1, timedOut: false, stdout: "", stderr: "" })) },
        sandboxLeaseAcquisition: { outcome: restarted ? "resumed" : "created", providerLeaseId: `sandbox-${currentId}` } } as never });
    const selected = () => findNativeSessionResumeRun(db, { companyId, agentId, issueId, normalizedSessionId: sessionId, currentRunId: currentId,
      beforeCreatedAt: at(50) });
    const connectedCheckpoint = async (runId: string) => (await controllerState(identity(runId), "never opened", "connected")).checkpoint;
    const owner = async () => JSON.parse(await readFile(join(root, "control-plane/control-plane-state.json"), "utf8")).identity.runId;
    return { companyId, agentId, issueId, sessionId, sourceId, cutId, currentId, root, follow, selected, owner, download, at, writeOwnState, lastRefusedId, connectedCheckpoint, current, settled };
  }

  const archives = async (root: string) => existsSync(join(root, "continuity-breaks")) ? readdir(join(root, "continuity-breaks")) : [];

  it.each([1, 2, 3] as const)("continues the saved session after %i refused runs", async failures => {
    const f = await history(failures);
    expect((await f.selected())?.id).toBe(f.sourceId);
    await expect(f.follow()).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(await f.owner()).toBe(f.sourceId);
    expect(existsSync(join(f.root, "failover-backups/current/manifest.json"))).toBe(true);
    const kept = await archives(f.root);
    expect(kept).toHaveLength(failures === 1 ? 1 : 0);
    if (kept[0]) expect(JSON.parse(await readFile(join(f.root, "continuity-breaks", kept[0], "control-plane/control-plane-state.json"), "utf8")).identity.runId)
      .toBe(f.cutId);
  });

  it("continues the saved session when the server stops right after the refused state moved aside", async () => {
    const f = await history(1);
    vi.spyOn(nativeControllerRecovery, "resolveNativeControllerRecovery").mockRejectedValueOnce(new Error("server stopped"));
    await expect(f.follow()).rejects.toThrow("server stopped");
    expect(await archives(f.root)).toHaveLength(1);
    expect(existsSync(join(f.root, "control-plane/control-plane-state.json"))).toBe(false);
    await f.follow(true);
    expect(await f.owner()).toBe(f.sourceId);
  });

  it.each([
    { failures: 0, own: undefined, local: false },
    { failures: 2, own: undefined, local: false },
    { failures: 0, own: "never opened", local: false },
    { failures: 0, own: "never opened", local: true },
    { failures: 2, own: "never opened", local: false },
  ] as const)("continues the saved session when the same run starts again ($failures refused runs, own start record: $own, on the same disk: $local)",
    async ({ failures, own, local }) => {
      const f = await history(failures, undefined, own);
      if (local) await f.writeOwnState();
      await f.follow(true);
      expect(await f.owner()).toBe(f.sourceId);
    });

  it.each(["refused", "own"] as const)("keeps the only copy of the backup when the server stops after the %s state moved aside", async moved => {
    const f = await history(1, undefined, "never opened");
    vi.spyOn(harnessStorage, "durableNativeHarnessStorage").mockReturnValue(null);
    if (moved === "own") await f.writeOwnState();
    vi.spyOn(nativeControllerRecovery, "resolveNativeControllerRecovery").mockRejectedValueOnce(new Error("server stopped"));
    await expect(f.follow(true)).rejects.toThrow("server stopped");
    expect(existsSync(join(f.root, "failover-backups/current/manifest.json"))).toBe(true);
    await f.follow(true);
    expect(await f.owner()).toBe(f.sourceId);
    expect(existsSync(join(f.root, "failover-backups/current/manifest.json"))).toBe(true);
    expect(f.download).not.toHaveBeenCalled();
  });

  it.each([
    { failures: 1, replaced: true }, { failures: 2, replaced: true }, { failures: 3, replaced: true },
    { failures: 1, replaced: false }, { failures: 2, replaced: false },
  ] as const)("chooses the session after a successful run in a new session ($failures refused runs, first one replaced: $replaced)",
    async ({ failures, replaced }) => {
      const f = await history(failures);
      await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: f.companyId, agentId: f.agentId, nativeIssueId: f.issueId,
        nativeSessionId: randomUUID(), runtimeMode: "native", status: "succeeded", createdAt: f.at(45), finishedAt: f.at(48), runnerProfileJson: {} });
      if (replaced) await db.update(heartbeatRuns).set({ resultJson: { freshContinuationSupersededAt: f.at(45).toISOString() } }).where(eq(heartbeatRuns.id, f.cutId));
      const selected = await f.selected();
      const continued = rebindNativeSessionCheckpoint({ previousRun: selected!, currentExecution: f.current });
      expect(selected?.id).toBe(replaced ? f.cutId : f.sourceId);
      if (replaced) return expect(continued).toBeNull();
      expect(continued).toMatchObject({ providerSessionId: "provider-thread" });
      await f.follow();
      expect(await f.owner()).toBe(f.sourceId);
    });

  it("does not skip an interrupted start that holds an open request", async () => {
    const f = await history(1);
    await db.update(heartbeatRuns).set({ runnerProfileJson:
      sql`jsonb_set(${heartbeatRuns.runnerProfileJson}, '{sessionCheckpoint,pendingRuntimeRequests}', '[{"requestId":"request"}]')` }).where(eq(heartbeatRuns.id, f.cutId));
    expect((await f.selected())?.id).toBe(f.cutId);
  });

  it("moves the refused state aside once when two starts run at the same time", async () => {
    const f = await history(1);
    await Promise.allSettled([f.follow(), f.follow()]);
    expect(await archives(f.root)).toHaveLength(1);
    expect(await f.owner()).toBe(f.sourceId);
  });

  it.each(["connected", "command delivered", "ticket used", "session opened", "third command", "replayed"] as const)(
    "keeps the refusal when the Runner may have received work: %s", async opened => {
      const f = await history(1, opened);
      expect((await f.selected())?.id).toBe(f.cutId);
      await expect(f.follow()).rejects.toThrow();
      expect(await archives(f.root)).toEqual([]);
    });

  it.each(["runner event", "process identity", "active sandbox", "no sandbox record", "result", "live owner", "process id",
    "saved session id", "no controller record", "unreadable controller record"] as const)(
    "keeps the refusal when the proof has a gap: %s", async gap => {
      const f = await history(1);
      const run = eq(heartbeatRuns.id, f.cutId), finalization = eq(nativeRunFinalizations.runId, f.cutId);
      const event = { companyId: f.companyId, runId: f.cutId, agentId: f.agentId, seq: 1, stream: "system", level: "info" };
      if (gap === "runner event") await db.insert(heartbeatRunEvents).values({ ...event, eventType: "session.started", sourceEventId: randomUUID() });
      if (gap === "process identity") await db.insert(heartbeatRunEvents).values({ ...event, eventType: PROCESS_IDENTITY_RECORDED });
      if (gap === "active sandbox") await db.update(environmentLeases).set({ status: "active", releasedAt: null }).where(eq(environmentLeases.heartbeatRunId, f.cutId));
      if (gap === "no sandbox record") await db.delete(environmentLeases).where(eq(environmentLeases.heartbeatRunId, f.cutId));
      if (gap === "result") {
        const [contract] = await db.select({ id: completionContracts.id }).from(completionContracts).where(eq(completionContracts.companyId, f.companyId));
        await db.insert(nativeRunResults).values({ companyId: f.companyId, issueId: f.issueId, runId: f.cutId, completionContractId: contract!.id,
          serverFingerprint: "fixture", schemaStatus: "accepted", resultJson: {}, canonicalSha256: "c".repeat(64) });
      }
      if (gap === "live owner") await db.update(nativeRunFinalizations).set({ leaseOwner: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000) }).where(finalization);
      if (gap === "process id") await db.update(heartbeatRuns).set({ processPid: 4242 }).where(run);
      if (gap === "saved session id") await db.update(heartbeatRuns).set({ sessionIdAfter: "provider-thread" }).where(run);
      if (gap === "no controller record") await db.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, f.cutId));
      if (gap === "unreadable controller record") await db.update(nativeRunnerCheckpoints).set({ material: { scheme: "unknown" } })
        .where(and(eq(nativeRunnerCheckpoints.runId, f.cutId), eq(nativeRunnerCheckpoints.part, "header")));
      const wait = { ...priorLeaseReleaseWait };
      Object.assign(priorLeaseReleaseWait, { timeoutMs: 50, pollMs: 10 });
      try {
        expect((await f.selected())?.id).toBe(f.cutId);
        await expect(f.follow()).rejects.toThrow();
        expect(await archives(f.root)).toEqual([]);
      } finally { Object.assign(priorLeaseReleaseWait, wait); }
    });

  it.each(["turn", "process start requested", "process id", "controller record", "open turn", "result", "owner"] as const)(
    "never skips a refused run that may have started a turn: %s", async evidence => {
      const f = await history(2);
      expect((await f.selected())?.id).toBe(f.sourceId);
      const runId = f.lastRefusedId, run = eq(heartbeatRuns.id, runId);
      const event = { companyId: f.companyId, runId, agentId: f.agentId, seq: 1, stream: "system", level: "info" };
      if (evidence === "turn") await db.insert(heartbeatRunEvents).values({ ...event, eventType: "turn.started", sourceEventId: randomUUID() });
      if (evidence === "process start requested") await db.insert(heartbeatRunEvents).values({ ...event, eventType: PROCESS_START_REQUESTED });
      if (evidence === "process id") await db.update(heartbeatRuns).set({ processPid: 4242 }).where(run);
      if (evidence === "controller record") await db.transaction(async tx => insertMigratedNativeRunnerCheckpoint(tx,
        { companyId: f.companyId, issueId: f.issueId, runId }, await f.connectedCheckpoint(runId)));
      if (evidence === "open turn") await db.update(heartbeatRuns).set({ runnerProfileJson:
        sql`jsonb_set(${heartbeatRuns.runnerProfileJson}, '{sessionCheckpoint,activeTurnId}', '"turn"')` }).where(run);
      if (evidence === "result") {
        const [contract] = await db.select({ id: completionContracts.id }).from(completionContracts).where(eq(completionContracts.companyId, f.companyId));
        await db.insert(nativeRunResults).values({ companyId: f.companyId, issueId: f.issueId, runId, completionContractId: contract!.id,
          serverFingerprint: "fixture", schemaStatus: "accepted", resultJson: {}, canonicalSha256: "d".repeat(64) });
      }
      if (evidence === "owner") await db.update(nativeRunFinalizations).set({ leaseOwner: randomUUID() }).where(eq(nativeRunFinalizations.runId, runId));
      expect((await f.selected())?.id).toBe(runId);
    });

  it.each(["connected", "command delivered", "ticket used", "session opened", "third command", "replayed"] as const)(
    "starts no second copy of the saved session when the run's own start may have reached its Runner: %s", async opened => {
      const f = await history(0, undefined, opened);
      await f.follow(true);
      expect(existsSync(join(f.root, "control-plane/control-plane-state.json"))).toBe(false);
    });

  it("ends the restarted run when the saved session cannot be loaded in time", async () => {
    const f = await history(2);
    f.download.mockRejectedValue(new Error("native_harness_storage_download_stalled"));
    await expect(f.follow(true)).rejects.toThrow("runner_harness_state_mismatch: resumed_unavailable");
    expect(f.download).toHaveBeenCalledWith(expect.objectContaining({ downloadIdleTimeoutMs: 60_000, restoreMaxMs: 13 * 60_000 }));
  });

  it.each(["connected", "session opened"] as const)(
    "loads no backup before the sandbox check when the run's own Runner may hold a session: %s", async opened => {
      const f = await history(0, undefined, opened);
      f.download.mockRejectedValue(new Error("native_harness_storage_download_stalled"));
      await f.follow(true);
      expect(f.download).not.toHaveBeenCalled();
    });

  it("ends the restarted run when the controller record of the saved session is gone", async () => {
    const f = await history(2);
    await db.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, f.sourceId));
    await expect(f.follow(true)).rejects.toThrow("runner_harness_state_mismatch: resumed_unavailable");
  });

  it("starts a task's first run again when the restart cut its start", async () => {
    const f = await history(0);
    await db.update(heartbeatRuns).set({ nativeSessionId: randomUUID() }).where(eq(heartbeatRuns.id, f.sourceId));
    await db.update(heartbeatRuns).set({ runnerProfileJson: { sessionCheckpoint: { providerSessionId: null } } }).where(eq(heartbeatRuns.id, f.currentId));
    f.download.mockResolvedValue(false);
    await expect(f.follow(true)).resolves.toMatchObject({ priorOwnerRetired: false });
  });

  it.each(["task", "agent"] as const)("never continues the same session of another %s in the company", async other => {
    const f = await history(1);
    const agentId = other === "agent" ? randomUUID() : f.agentId, issueId = other === "task" ? randomUUID() : f.issueId;
    if (other === "agent") await db.insert(agents).values({ id: agentId, companyId: f.companyId, name: "Other agent" });
    else await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Other task" });
    const [source] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.sourceId));
    await db.insert(heartbeatRuns).values({ ...source!, id: randomUUID(), agentId, nativeIssueId: issueId, createdAt: f.at(45), finishedAt: f.at(48) });
    expect((await f.selected())?.id).toBe(f.sourceId);
    await f.follow();
    expect(await f.owner()).toBe(f.sourceId);
  });

  it("never continues the session of another company", async () => {
    const f = await history(1);
    const other = await history(1);
    await db.update(heartbeatRuns).set({ nativeSessionId: f.sessionId }).where(eq(heartbeatRuns.id, other.sourceId));
    expect((await f.selected())?.id).toBe(f.sourceId);
    await db.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, f.sourceId));
    await expect(f.follow()).rejects.toThrow("native_controller_recovery_missing_evidence");
  });

  it("does not attempt interrupted-start backup download when the run has no prior execution", async () => {
    const f = await history(0);
    await db.update(heartbeatRuns).set({ nativeSessionId: randomUUID() }).where(eq(heartbeatRuns.id, f.sourceId));
    await db.update(heartbeatRuns).set({ runnerProfileJson: { sessionCheckpoint: { providerSessionId: null } } }).where(eq(heartbeatRuns.id, f.currentId));
    f.download.mockRejectedValue(new Error("native_harness_storage_download_stalled"));
    await expect(f.follow(true)).resolves.toMatchObject({ priorOwnerRetired: false });
    expect(f.download).not.toHaveBeenCalled();
  });

  it.each([
    { status: "retained", cleanupStatus: null },
    { status: "pending_cleanup", cleanupStatus: null },
    { status: "failed", cleanupStatus: "failed" },
  ] as const)(
    "skips retained-sandbox checkpoint restore when resuming a separate sandbox after a $status prior lease",
    async ({ status, cleanupStatus }) => {
      const f = await history(0);
      await mkdir(join(f.root, "control-plane"), { recursive: true, mode: 0o700 });
      await writeFile(join(f.root, "control-plane/control-plane-state.json"), f.settled.bytes, { mode: 0o600 });
      await db.update(environmentLeases).set({
        status,
        releasedAt: null,
        cleanupStatus,
      }).where(eq(environmentLeases.heartbeatRunId, f.sourceId));
      const execute = vi.fn();

      await expect(restoreRemoteSuspendedRunnerCheckpoint({
        db,
        execution: f.current,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: "/workspace",
          environmentId: randomUUID(),
          leaseId: `lease-${f.currentId}`,
          providerKey: "daytona",
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: `sandbox-${f.currentId}` },
          runner: { execute },
        } as never,
      }, f.root)).resolves.toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it("keeps failing closed in retained-sandbox checkpoint restore when prior lease evidence is missing or matches the resumed sandbox", async () => {
    const f = await history(0);
    await mkdir(join(f.root, "control-plane"), { recursive: true, mode: 0o700 });
    await writeFile(join(f.root, "control-plane/control-plane-state.json"), f.settled.bytes, { mode: 0o600 });
    const currentProviderLeaseId = `sandbox-${f.currentId}`;
    const target = {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      environmentId: randomUUID(),
      leaseId: `lease-${f.currentId}`,
      providerKey: "daytona",
      sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: currentProviderLeaseId },
      runner: { execute: vi.fn() },
    } as never;

    await db.update(environmentLeases).set({
      providerLeaseId: currentProviderLeaseId,
      status: "retained",
      releasedAt: null,
      cleanupStatus: null,
    }).where(eq(environmentLeases.heartbeatRunId, f.sourceId));
    await expect(restoreRemoteSuspendedRunnerCheckpoint({
      db,
      execution: f.current,
      runnerExecutionTarget: target,
    }, f.root)).rejects.toThrow("native_controller_recovery_missing_evidence:retained_sandbox_binding");

    await db.delete(environmentLeases).where(eq(environmentLeases.heartbeatRunId, f.sourceId));
    await expect(restoreRemoteSuspendedRunnerCheckpoint({
      db,
      execution: f.current,
      runnerExecutionTarget: target,
    }, f.root)).rejects.toThrow("native_controller_recovery_missing_evidence:retained_sandbox_binding");
  });
});

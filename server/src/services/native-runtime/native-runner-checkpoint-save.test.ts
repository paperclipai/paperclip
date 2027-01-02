import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, checkpointDb, closeCheckpointDb, companies, completionContracts, createDb, environmentLeases, environments, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults, nativeRunnerCheckpoints,
  subscribeDatabaseWork } from "@paperclipai/db";
import { DATABASE_WORK_CHANNEL, enableDatabaseWorkNotifications } from "@paperclipai/db/work-signals";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import {
  insertMigratedNativeRunnerCheckpoint,
  loadNativeRunnerCheckpoint,
  loadNativeRunnerCheckpointHeader,
  loadNativeUnclaimedBootstrapCheckpoint,
  nativeRunnerCheckpointRemoteBootstrapProof,
  nativeRunnerCheckpointWriter,
  nativeRunnerNeverAuthenticated,
  registerNativeRunnerCheckpoint,
  restoreNativeRunnerCheckpoint,
} from "./native-runner-checkpoint.js";
import { compactSettledNativeRunnerCheckpoints } from "./native-runner-checkpoint-compaction.js";
import { nativeCheckpointRetirement } from "./native-runner-checkpoint-retirement.js";
import { createLocalEncryptedCipher } from "../../secrets/local-encrypted-provider.js";
import { DurablePrpControlPlane, inspectUnclaimedBootstrapCheckpoint, safeErrorCauseCode } from "../../vendor/paperclip-runner/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { uniqueIssuePrefix } from "../../__tests__/helpers/issue-prefix.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("native runner checkpoint save", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let otherDb: ReturnType<typeof createDb>;
  beforeAll(async () => {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY ??= randomBytes(32).toString("base64");
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-checkpoint-save-");
    db = createDb(temporary.connectionString);
    otherDb = createDb(temporary.connectionString);
  }, 60_000);
  afterAll(async () => {
    if (db) await closeCheckpointDb(db, 1);
    await otherDb?.$client.end({ timeout: 1 });
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  const fixture = async (leaseExpiresAt: Date, writerDb = db) => {
    const [company] = await db.insert(companies).values({ name: "Checkpoint save", issuePrefix: uniqueIssuePrefix("CS") }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "Checkpoint agent", adapterType: "process" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company!.id, title: "Checkpoint task" }).returning();
    const runId = randomUUID(), leaseOwner = randomUUID(), bootId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: company!.id, agentId: agent!.id, status: "running",
      runtimeMode: "native", nativeIssueId: issue!.id, issueId: issue!.id });
    await db.insert(nativeRunFinalizations).values({ runId, companyId: company!.id, issueId: issue!.id, phase: "observed", attempt: 0,
      controllerBootId: bootId, controllerPid: process.pid, controllerProcessStartedAt: new Date(), controllerGeneration: 1,
      leaseOwner, leaseExpiresAt });
    const write = nativeRunnerCheckpointWriter(writerDb, { companyId: company!.id, issueId: issue!.id, runId, authorityRunId: runId,
      bootId, generation: 1, leaseOwner });
    const checkpoint = (changed: Map<string, string>, reset: boolean, workCommandIds: string[] = []) => ({
      runId, records: new Map(changed), changedRecords: changed, removedRecords: [], reset, workCommandIds, predecessor: null,
      runnerVersion: "test", runnerDigest: `sha256:${"a".repeat(64)}`,
      recoveryEvidence: { runnerInstanceId: "test", normalizedSessionId: "test", authenticatedConnectionCount: 1, highestRecordedSourceSeq: 0 },
      restoreSessionDirectory() {},
    }) as unknown as Parameters<typeof write>[0];
    return { runId, companyId: company!.id, issueId: issue!.id, agentId: agent!.id, bootId, write, checkpoint };
  };

  const sentStatements = async (action: () => Promise<unknown>) => {
    const statements: string[] = [];
    const options = checkpointDb(db).$client.options as { debug?: unknown };
    options.debug = (_connection: number, text: string) => { statements.push(text.trim().replace(/\s+/g, " ")); };
    try { await action(); return statements; } finally { options.debug = undefined; }
  };

  const parts = async (runId: string) => (await db.select({ part: nativeRunnerCheckpoints.part })
    .from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, runId))).map(row => row.part).sort();
  const recoveryWakes = () => {
    const events: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.nativeProcessSessions, event => { events.push(event); });
    return { events, unsubscribe };
  };

  it("saves a routine checkpoint in one statement that checks the owner, and registers no recovery wake", async () => {
    const f = await fixture(new Date(Date.now() + 3_600_000));
    await f.write(f.checkpoint(new Map([["header", "{}"], ["cursor", "{\"ackedSourceSeq\":0}"]]), true));
    const wakes = recoveryWakes();
    let statements: string[];
    try {
      statements = await sentStatements(() => f.write(f.checkpoint(new Map([["event:1", "{}"], ["cursor", "{\"ackedSourceSeq\":1}"]]), false)));
    } finally { wakes.unsubscribe(); }
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^with locked_owner as .* for update .* lease_expires_at > clock_timestamp\(\) .* insert into "native_runner_checkpoints"/);
    expect(wakes.events).toEqual([]);
    expect(await parts(f.runId)).toEqual(["cursor", "event:1", "header"]);
  });

  it("saves header changes, removals and resets in one statement each, and wakes recovery after the write", async () => {
    const f = await fixture(new Date(Date.now() + 3_600_000));
    await f.write(f.checkpoint(new Map([["header", "{}"], ["cursor", "{\"ackedSourceSeq\":0}"], ["event:1", "{}"], ["event:2", "{}"]]), true));
    const wakes = recoveryWakes();
    try {
      const removal = await sentStatements(() => f.write({
        ...f.checkpoint(new Map([["header", "{\"v\":1}"], ["event:3", "{}"]]), false), removedRecords: ["event:1"],
      }));
      expect(removal).toHaveLength(1);
      expect(removal[0]).toMatch(/^with locked_owner as/);
      expect(wakes.events).toEqual(["settled"]);
      expect(await parts(f.runId)).toEqual(["cursor", "event:2", "event:3", "header"]);

      const reset = await sentStatements(() => f.write(f.checkpoint(new Map([["header", "{\"v\":2}"], ["cursor", "{\"ackedSourceSeq\":2}"]]), true)));
      expect(reset).toHaveLength(1);
      expect(wakes.events).toEqual(["settled", "settled"]);
      expect(await parts(f.runId)).toEqual(["cursor", "header"]);
      const saved = await loadNativeRunnerCheckpointHeader(db, { companyId: f.companyId, issueId: f.issueId, runId: f.runId });
      expect(JSON.parse(saved!)).toEqual({ v: 2 });
    } finally { wakes.unsubscribe(); }
  });

  it("sends the recovery wake to other servers only when the save commits", async () => {
    const notifyingDb = createDb(temporary.connectionString);
    const listener = createDb(temporary.connectionString);
    enableDatabaseWorkNotifications(notifyingDb);
    const payloads: Array<{ topic: string; hints?: string[] }> = [];
    const { unlisten } = await listener.$client.listen(DATABASE_WORK_CHANNEL, payload => { payloads.push(JSON.parse(payload)); });
    try {
      const f = await fixture(new Date(Date.now() + 3_600_000), notifyingDb);
      await f.write(f.checkpoint(new Map([["header", "{}"]]), true));
      const hint = JSON.stringify({ companyId: f.companyId, runId: f.runId });
      await vi.waitFor(() => expect(payloads.filter(payload => payload.hints?.includes(hint)).map(payload => payload.topic)).toEqual(
        expect.arrayContaining([DELIVERY_QUEUES.nativeProcessSessions, DELIVERY_QUEUES.activeExecutionRecovery])), { timeout: 5_000 });
      payloads.length = 0;
      await f.write(f.checkpoint(new Map([["event:1", "{}"]]), false));
      await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      await expect(f.write(f.checkpoint(new Map([["header", "{\"v\":1}"]]), false))).rejects.toThrow("native_runner_checkpoint_owner_lost");
      const marker = randomUUID();
      await listener.execute(sql`select pg_notify(${DATABASE_WORK_CHANNEL}, ${JSON.stringify({ topic: marker })})`);
      await vi.waitFor(() => expect(payloads.map(payload => payload.topic)).toEqual([marker]), { timeout: 5_000 });
    } finally {
      await unlisten();
      await closeCheckpointDb(notifyingDb, 1);
      await notifyingDb.$client.end({ timeout: 1 });
      await listener.$client.end({ timeout: 1 });
    }
  });

  it("refuses a header save that waited while the checkpoint was retired, and writes nothing", async () => {
    const f = await fixture(new Date(Date.now() + 3_600_000));
    await f.write(f.checkpoint(new Map([["header", "{}"], ["cursor", "{\"ackedSourceSeq\":0}"]]), true));
    const retirement = nativeCheckpointRetirement({ companyId: f.companyId, agentId: f.agentId, sessionId: "session-1", runIds: [f.runId] });
    let release!: () => void, locked!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const lockedOwner = new Promise<void>(resolve => { locked = resolve; });
    const holder = otherDb.transaction(async tx => {
      await tx.execute(sql`select run_id from native_run_finalizations where run_id = ${f.runId} for update`);
      await tx.update(nativeRunnerCheckpoints).set({ material: retirement })
        .where(sql`${nativeRunnerCheckpoints.runId} = ${f.runId} and ${nativeRunnerCheckpoints.part} = 'header'`);
      locked();
      await released;
    });
    void holder.catch(() => undefined);
    await lockedOwner;
    const saved = f.write({ ...f.checkpoint(new Map([["header", "{\"v\":1}"], ["event:1", "{}"]]), false), removedRecords: ["cursor"] })
      .then(() => "saved", (error: Error) => error.message);
    try {
      await vi.waitFor(async () => {
        const [waiting] = await otherDb.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query like '%with locked_owner as%'`);
        expect(waiting?.count).toBe(1);
      }, { timeout: 10_000, interval: 20 });
    } finally {
      release();
      await holder;
    }
    expect(await saved).toBe("native_runner_checkpoint_retired");
    expect(await parts(f.runId)).toEqual(["cursor", "header"]);
  });

  it.each(["takeover", "takeover with a reset"])("falls back to the full owner check when a routine save races a lease %s", async (race) => {
    const f = await fixture(new Date(Date.now() + 3_600_000));
    await f.write(f.checkpoint(new Map([["header", "{}"], ["cursor", "{\"ackedSourceSeq\":0}"]]), true));
    let release!: () => void, locked!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const lockedOwner = new Promise<void>(resolve => { locked = resolve; });
    const holder = otherDb.transaction(async tx => {
      await tx.execute(sql`select run_id from native_run_finalizations where run_id = ${f.runId} for update`);
      await tx.update(nativeRunFinalizations).set({ leaseOwner: randomUUID(), controllerGeneration: 2 })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      if (race === "takeover with a reset") {
        await tx.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, f.runId));
        await tx.insert(nativeRunnerCheckpoints).values({ companyId: f.companyId, issueId: f.issueId, runId: f.runId,
          part: "header", material: { successor: true } });
      }
      locked();
      await released;
    });
    void holder.catch(() => undefined);
    await lockedOwner;
    const saved = f.write(f.checkpoint(new Map([["event:1", "{}"], ["cursor", "{\"ackedSourceSeq\":1}"]]), false))
      .then(() => "saved", (error: Error) => error.message);
    try {
      await vi.waitFor(async () => {
        const [waiting] = await otherDb.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query like '%with locked_owner as%'`);
        expect(waiting?.count).toBe(1);
      }, { timeout: 10_000, interval: 20 });
    } finally {
      release();
      await holder;
    }
    expect(await saved).toBe("native_runner_checkpoint_owner_lost");
    expect(await parts(f.runId)).toEqual(race === "takeover" ? ["cursor", "header"] : ["header"]);
  });

  it("judges the lease after the owner lock, so a lease that expires while a routine save waits writes nothing", async () => {
    const f = await fixture(new Date(Date.now() + 3_600_000));
    await f.write(f.checkpoint(new Map([["header", "{}"], ["cursor", "{\"ackedSourceSeq\":0}"]]), true));
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: sql`clock_timestamp() + interval '1 second'` })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    let release!: () => void, locked!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const lockedOwner = new Promise<void>(resolve => { locked = resolve; });
    const holder = otherDb.transaction(async tx => {
      await tx.execute(sql`select run_id from native_run_finalizations where run_id = ${f.runId} for update`);
      locked();
      await released;
    });
    void holder.catch(() => undefined);
    await lockedOwner;
    const saved = f.write(f.checkpoint(new Map([["event:1", "{}"], ["cursor", "{\"ackedSourceSeq\":1}"]]), false))
      .then(() => "saved", (error: Error) => error.message);
    try {
      await vi.waitFor(async () => {
        const [waiting] = await otherDb.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query like '%with locked_owner as%'`);
        expect(waiting?.count).toBe(1);
      }, { timeout: 10_000, interval: 20 });
      await otherDb.execute(sql`select pg_sleep(1.2)`);
    } finally {
      release();
      await holder;
    }
    expect(await saved).toBe("native_runner_checkpoint_owner_lost");
    expect(await parts(f.runId)).toEqual(["cursor", "header"]);
  });

  it("refuses a save after the owner's lease expired and writes nothing", async () => {
    const f = await fixture(new Date(Date.now() + 3_600_000));
    await f.write(f.checkpoint(new Map([["header", "{}"]]), true));
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    await expect(f.write(f.checkpoint(new Map([["event:1", "{}"]]), false))).rejects.toThrow("native_runner_checkpoint_owner_lost");
    expect((await db.select({ part: nativeRunnerCheckpoints.part }).from(nativeRunnerCheckpoints)
      .where(eq(nativeRunnerCheckpoints.runId, f.runId))).map(row => row.part)).toEqual(["header"]);
  });

  it("skips repeated routine pre-flights and uses one combined post-lock issue+successor query for settled warm owners, failing closed on new work, foreign boot, or portable consumption", async () => {
    const f = await fixture(new Date(Date.now() + 3_600_000));
    await f.write(f.checkpoint(new Map([["header", "{}"], ["cursor", "{\"ackedSourceSeq\":0}"]]), true));
    const successorRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: successorRunId, companyId: f.companyId, agentId: f.agentId, status: "running",
      runtimeMode: "native", nativeIssueId: f.issueId, issueId: f.issueId });
    await db.insert(nativeRunFinalizations).values({ runId: successorRunId, companyId: f.companyId, issueId: f.issueId, phase: "observed", attempt: 0,
      controllerBootId: f.bootId, controllerPid: process.pid, controllerProcessStartedAt: new Date(), controllerGeneration: 1,
      leaseOwner: randomUUID(), leaseExpiresAt: new Date(Date.now() + 3_600_000) });
    const [contract] = await db.insert(completionContracts).values({
      companyId: f.companyId, issueId: f.issueId, revision: 1, schemaVersion: "paperclip.completion-contract/v1",
      policyVersion: "v1", risk: "low", completionAuthority: "agent", incompleteCriteriaPolicy: "block",
      contractJson: {}, canonicalSha256: "a".repeat(64), createdByActorType: "system", createdByActorId: "test",
    }).returning();
    await db.update(heartbeatRuns).set({ completionContractId: contract!.id }).where(eq(heartbeatRuns.id, f.runId));
    const [result] = await db.insert(nativeRunResults).values({
      companyId: f.companyId, issueId: f.issueId, runId: f.runId, completionContractId: contract!.id,
      serverFingerprint: f.runId, schemaStatus: "accepted", resultJson: { terminalState: "succeeded" },
      canonicalSha256: "b".repeat(64),
    }).returning();
    await db.update(issues).set({ executionRunId: successorRunId }).where(eq(issues.id, f.issueId));
    await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, resultId: result!.id })
      .where(eq(nativeRunFinalizations.runId, f.runId));

    // First settled write discovers the cleared lease and falls back cleanly.
    await f.write(f.checkpoint(new Map([["cmd:snap1", "{\"type\":\"session.snapshot\"}"]]), false));
    // Subsequent settled writes (including header changes!) skip routine pre-flights and run
    // in 1 atomic NOWAIT CTE statement when uncontended (falling back to the multi-statement
    // transaction on lock contention so post-lock snapshots observe concurrent transfers).
    const statements = await sentStatements(() =>
      f.write(f.checkpoint(new Map([["header", "{\"v\":2}"], ["cmd:snap1b", "{\"type\":\"session.snapshot\"}"]]), false)),
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/pg_advisory_xact_lock[\s\S]*insert into "native_runner_checkpoints"/i);
    expect(await parts(f.runId)).toEqual(["cmd:snap1", "cmd:snap1b", "cursor", "header"]);

    // Fail-closed: new work command on a settled run must be refused.
    await expect(
      f.write(f.checkpoint(new Map([["cmd:work1", "{\"type\":\"turn.start\"}"]]), false, ["work1"])),
    ).rejects.toThrow("native_runner_checkpoint_owner_lost");
    expect(await parts(f.runId)).toEqual(["cmd:snap1", "cmd:snap1b", "cursor", "header"]);

    // Fail-closed MVCC race: a concurrent ownershipClaim that commits portableTaskSuccessor while
    // this settled write waits on the FOR UPDATE lock must be observed in the fresh post-lock snapshot.
    const [env] = await db.insert(environments).values({ name: `env-${randomUUID()}`, driver: "sandbox" }).returning();
    let releaseLock!: () => void, acquiredLock!: () => void;
    const lockReleased = new Promise<void>(resolve => { releaseLock = resolve; });
    const lockAcquired = new Promise<void>(resolve => { acquiredLock = resolve; });
    let claimLeaseId = "";
    const claimTx = otherDb.transaction(async tx => {
      await tx.execute(sql`select run_id from native_run_finalizations where run_id = ${f.runId} for update`);
      const [inserted] = await tx.insert(environmentLeases).values({
        companyId: f.companyId, environmentId: env!.id, heartbeatRunId: f.runId, provider: "test",
        providerLeaseId: `lease-${randomUUID()}`, leasePolicy: "reuse_by_environment",
        metadata: { portableTaskSuccessor: { targetLeaseId: randomUUID(), sourceLeaseId: "src" } },
      }).returning();
      claimLeaseId = inserted!.id;
      acquiredLock();
      await lockReleased;
    });
    void claimTx.catch(() => undefined);
    await lockAcquired;
    const racedSave = f.write(f.checkpoint(new Map([["cmd:snap2", "{}"]]), false))
      .then(() => "saved", (error: Error) => error.message);
    try {
      await vi.waitFor(async () => {
        const [waiting] = await otherDb.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query like '%checkpoint_owner%'`);
        expect(waiting?.count).toBe(1);
      }, { timeout: 10_000, interval: 20 });
    } finally {
      releaseLock();
      await claimTx;
    }
    expect(await racedSave).toBe("native_runner_checkpoint_owner_lost");
    expect(await parts(f.runId)).toEqual(["cmd:snap1", "cmd:snap1b", "cursor", "header"]);
    await db.delete(environmentLeases).where(eq(environmentLeases.id, claimLeaseId));

    // Fail-closed: retired header rolls back the post-lock fast save atomically.
    const retirement = nativeCheckpointRetirement({
      companyId: f.companyId, agentId: f.agentId, sessionId: "session-1", runIds: [f.runId],
    });
    await db.update(nativeRunnerCheckpoints).set({ material: retirement })
      .where(sql`${nativeRunnerCheckpoints.runId} = ${f.runId} and ${nativeRunnerCheckpoints.part} = 'header'`);
    await expect(
      f.write(f.checkpoint(new Map([["header", "{\"v\":3}"], ["cmd:snap-retired", "{}"]]), false)),
    ).rejects.toThrow("native_runner_checkpoint_retired");
    expect(await parts(f.runId)).toEqual(["cmd:snap1", "cmd:snap1b", "cursor", "header"]);

    // Fail-closed: foreign-boot successor revokes the settled writer.
    await db.update(nativeRunFinalizations).set({ controllerBootId: randomUUID() })
      .where(eq(nativeRunFinalizations.runId, successorRunId));
    await expect(
      f.write(f.checkpoint(new Map([["cmd:snap3", "{}"]]), false)),
    ).rejects.toThrow("native_runner_checkpoint_owner_lost");
  });

  it("saves a fresh active-owner reset with predecessor in one statement and fails closed on missing predecessor or retired header", async () => {
    const f = await fixture(new Date(Date.now() + 3_600_000));
    const predecessorRunId = randomUUID();
    const sessionId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: predecessorRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: f.issueId,
      nativeSessionId: sessionId,
      issueId: f.issueId,
    });
    const withPredecessor = (changed: Map<string, string>, pred: { runId: string; normalizedSessionId: string }) => ({
      ...f.checkpoint(changed, true),
      predecessor: pred,
    });

    const wakes = recoveryWakes();
    const wakesBefore = wakes.events.length;
    let statements: string[];
    try {
      statements = await sentStatements(() =>
        f.write(withPredecessor(
          new Map([["header", "{\"v\":1}"], ["cursor", "{\"ackedSourceSeq\":0}"]]),
          { runId: predecessorRunId, normalizedSessionId: sessionId },
        )),
      );
    } finally { wakes.unsubscribe(); }
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^with locked_owner as/);
    expect(wakes.events.slice(wakesBefore)).toEqual(["settled"]);
    expect(await parts(f.runId)).toEqual(["cursor", "header"]);

    const missingPredFixture = await fixture(new Date(Date.now() + 3_600_000));
    await expect(
      missingPredFixture.write({
        ...missingPredFixture.checkpoint(new Map([["header", "{}"]]), true),
        predecessor: { runId: randomUUID(), normalizedSessionId: sessionId },
      }),
    ).rejects.toThrow("native_runner_checkpoint_binding_mismatch");
    expect(await parts(missingPredFixture.runId)).toEqual([]);

    const retiredFixture = await fixture(new Date(Date.now() + 3_600_000));
    const retirement = nativeCheckpointRetirement({
      companyId: retiredFixture.companyId,
      agentId: retiredFixture.agentId,
      sessionId,
      runIds: [retiredFixture.runId],
    });
    await db.insert(nativeRunnerCheckpoints).values({
      companyId: retiredFixture.companyId,
      issueId: retiredFixture.issueId,
      runId: retiredFixture.runId,
      part: "header",
      material: retirement,
    });
    await expect(
      retiredFixture.write(retiredFixture.checkpoint(new Map([["header", "{\"v\":2}"]]), true)),
    ).rejects.toThrow("native_runner_checkpoint_retired");
  });

  it("attaches bounded error codes to checkpoint writer failures so safeErrorCauseCode preserves the real cause", async () => {
    const expired = await fixture(new Date(Date.now() - 60_000));
    const ownerLost = await expired.write(expired.checkpoint(new Map([["header", "{}"]]), true)).catch(error => error);
    expect(ownerLost).toBeInstanceOf(Error);
    expect(String(ownerLost)).toBe("Error: native_runner_checkpoint_owner_lost");
    expect((ownerLost as { code?: unknown }).code).toBe("native_runner_checkpoint_owner_lost");
    expect(safeErrorCauseCode(ownerLost)).toBe("native_runner_checkpoint_owner_lost");

    const active = await fixture(new Date(Date.now() + 3_600_000));
    const mismatched = await active.write({
      ...active.checkpoint(new Map([["header", "{}"]]), true),
      runId: randomUUID(),
    }).catch(error => error);
    expect(mismatched).toBeInstanceOf(Error);
    expect(String(mismatched)).toBe("Error: native_runner_checkpoint_binding_mismatch");
    expect((mismatched as { code?: unknown }).code).toBe("native_runner_checkpoint_binding_mismatch");
    expect(safeErrorCauseCode(mismatched)).toBe("native_runner_checkpoint_binding_mismatch");

    const sessionId = randomUUID();
    const retirement = nativeCheckpointRetirement({
      companyId: active.companyId,
      agentId: active.agentId,
      sessionId,
      runIds: [active.runId],
    });
    await db.insert(nativeRunnerCheckpoints).values({
      companyId: active.companyId,
      issueId: active.issueId,
      runId: active.runId,
      part: "header",
      material: retirement,
    });
    const retired = await active.write(active.checkpoint(new Map([["header", "{\"v\":2}"]]), true)).catch(error => error);
    expect(retired).toBeInstanceOf(Error);
    expect(String(retired)).toBe("Error: native_runner_checkpoint_retired");
    expect((retired as { code?: unknown }).code).toBe("native_runner_checkpoint_retired");
    expect(safeErrorCauseCode(retired)).toBe("native_runner_checkpoint_retired");
  });

  it("compresses checkpoint parts before encryption, keeps header inline (< 1 KB), and round-trips previous-release uncompressed 4-part checkpoints across mid-run cutover and settled compaction", async () => {
    const roots: string[] = [];
    const tempDir = () => {
      const dir = mkdtempSync(resolve(tmpdir(), "checkpoint-compress-"));
      roots.push(dir);
      return dir;
    };
    const runnerVersion = "0.3.0";
    const runnerDigest = `sha256:${"a".repeat(64)}`;
    const largeTemplate = {
      provider: { kind: "codex", command: "codex", instructions: "system-instruction-line\n".repeat(7_500) },
      authorizedTools: Object.fromEntries(Array.from({ length: 40 }, (_, idx) => [
        `tool_${idx}`,
        { description: "repetitive schema parameter description ".repeat(25), type: "object" },
      ])),
    };

    try {
      const live = await fixture(new Date(Date.now() + 3_600_000));
      const liveSessionId = randomUUID();
      const liveRunnerId = `runner-${randomUUID()}`;
      const liveIdentity = {
        runnerInstanceId: liveRunnerId,
        environmentLeaseId: `lease-${live.runId}`,
        runId: live.runId,
        normalizedSessionId: liveSessionId,
        turnId: `turn-${live.runId}`,
        itemId: `item-${live.runId}`,
      };
      const liveCore = new DurablePrpControlPlane({
        stateDirectory: resolve(tempDir(), "control-plane"),
        identity: liveIdentity,
        expectedRunnerVersion: runnerVersion,
        expectedRunnerDigest: runnerDigest,
      });
      liveCore.persistRunAttachTemplate(largeTemplate);
      liveCore.queueCommand("run.prepare", largeTemplate);
      liveCore.queueCommand("session.open", { reuse: "same_session" });
      await registerNativeRunnerCheckpoint({
        db,
        binding: { companyId: live.companyId, issueId: live.issueId, runId: live.runId },
        bootId: live.bootId,
        authority: liveCore,
      });

      const columnSizes = await db.execute<{ part: string; bytes: number }>(sql`
        select part, pg_column_size(material)::int as bytes
        from native_runner_checkpoints
        where run_id = ${live.runId}::uuid
        order by part`);
      const sizeByPart = new Map(columnSizes.map(row => [row.part, row.bytes]));
      expect([...sizeByPart.keys()]).toEqual(["command:1", "command:2", "cursor", "header", "run-attach-template"]);
      expect(sizeByPart.get("header")!).toBeLessThan(1_000);
      expect(sizeByPart.get("cursor")!).toBeLessThan(500);
      const rawTemplateBytes = Buffer.byteLength(JSON.stringify(largeTemplate), "utf8");
      expect(rawTemplateBytes).toBeGreaterThan(180_000);
      expect(sizeByPart.get("run-attach-template")!).toBeLessThan(rawTemplateBytes / 5);
      expect(sizeByPart.get("command:1")!).toBeLessThan(rawTemplateBytes / 5);

      const binding = { companyId: live.companyId, issueId: live.issueId, runId: live.runId };
      expect(await loadNativeUnclaimedBootstrapCheckpoint(db, binding, liveIdentity)).toEqual(
        liveCore.unclaimedBootstrapCheckpoint(),
      );
      expect(await nativeRunnerNeverAuthenticated(db, binding, liveIdentity)).toBe(true);
      expect(await nativeRunnerCheckpointRemoteBootstrapProof(db, binding, {
        runnerInstanceId: liveRunnerId,
        normalizedSessionId: liveSessionId,
      })).toBe("bootstrap_incomplete");
      const loadedHeader = await loadNativeRunnerCheckpointHeader(db, binding);
      expect(loadedHeader).not.toBeNull();
      const loadedLive = await loadNativeRunnerCheckpoint(db, binding);
      expect(JSON.parse(loadedLive!.records.get("run-attach-template")!)).toEqual(largeTemplate);
      expect(JSON.parse(loadedLive!.records.get("command:1")!).payload).toEqual(largeTemplate);
      expect(JSON.parse(loadedLive!.records.get("header")!).hasRunAttachTemplatePart).toBe(true);
      await liveCore.stop();

      const legacy = await fixture(new Date(Date.now() + 3_600_000));
      const legacySessionId = randomUUID();
      const legacyRunnerId = `runner-${randomUUID()}`;
      const legacyIdentity = {
        runnerInstanceId: legacyRunnerId,
        environmentLeaseId: `lease-${legacy.runId}`,
        runId: legacy.runId,
        normalizedSessionId: legacySessionId,
        turnId: `turn-${legacy.runId}`,
        itemId: `item-${legacy.runId}`,
      };
      const seedCore = new DurablePrpControlPlane({
        stateDirectory: resolve(tempDir(), "control-plane"),
        identity: legacyIdentity,
        expectedRunnerVersion: runnerVersion,
        expectedRunnerDigest: runnerDigest,
      });
      let capturedSeed!: Parameters<typeof live.write>[0];
      seedCore.setCheckpointPersistence(async cp => { capturedSeed = cp; });
      seedCore.persistRunAttachTemplate(largeTemplate);
      seedCore.queueCommand("run.prepare", largeTemplate);
      seedCore.queueCommand("session.open", { reuse: "same_session" });
      await seedCore.flushCheckpoint();
      await seedCore.stop();

      const legacyFourParts = new Map(capturedSeed.records);
      legacyFourParts.delete("run-attach-template");
      const parsedHeader = JSON.parse(legacyFourParts.get("header")!) as {
        hasRunAttachTemplatePart?: boolean;
        state: Record<string, unknown>;
      };
      delete parsedHeader.hasRunAttachTemplatePart;
      parsedHeader.state.runAttachTemplate = largeTemplate;
      legacyFourParts.set("header", JSON.stringify(parsedHeader));
      expect(legacyFourParts.size).toBe(4);

      const plainCipher = createLocalEncryptedCipher("write");
      const seedLegacyRows = async (target: { companyId: string; issueId: string; runId: string }) => {
        await db.insert(nativeRunnerCheckpoints).values([...legacyFourParts].map(([part, contents]) => ({
          companyId: target.companyId,
          issueId: target.issueId,
          runId: target.runId,
          part,
          material: plainCipher.encrypt(JSON.stringify({
            companyId: target.companyId,
            issueId: target.issueId,
            runId: target.runId,
            part,
            contents,
          })),
        })));
      };
      const legacyBinding = { companyId: legacy.companyId, issueId: legacy.issueId, runId: legacy.runId };
      await seedLegacyRows(legacyBinding);

      expect(await loadNativeUnclaimedBootstrapCheckpoint(db, legacyBinding, legacyIdentity)).toEqual(
        inspectUnclaimedBootstrapCheckpoint(capturedSeed.records, legacyIdentity),
      );
      expect(await nativeRunnerNeverAuthenticated(db, legacyBinding, legacyIdentity)).toBe(true);
      expect(await nativeRunnerCheckpointRemoteBootstrapProof(db, legacyBinding, {
        runnerInstanceId: legacyRunnerId,
        normalizedSessionId: legacySessionId,
      })).toBe("bootstrap_incomplete");

      const restoreRoot = tempDir();
      const restoredCheckpoint = await restoreNativeRunnerCheckpoint(db, legacyBinding, restoreRoot, legacySessionId);
      expect(restoredCheckpoint).not.toBeNull();
      const resumedCore = new DurablePrpControlPlane({
        stateDirectory: resolve(restoreRoot, "control-plane"),
        identity: legacyIdentity,
        expectedRunnerVersion: runnerVersion,
        expectedRunnerDigest: runnerDigest,
      });
      await registerNativeRunnerCheckpoint({
        db,
        binding: legacyBinding,
        bootId: legacy.bootId,
        authority: resumedCore,
      });
      resumedCore.queueCommand("turn.start", { prompt: "post-cutover turn" });
      await resumedCore.flushCheckpoint();
      await resumedCore.stop();

      const upgradedSizes = await db.execute<{ part: string; bytes: number }>(sql`
        select part, pg_column_size(material)::int as bytes
        from native_runner_checkpoints
        where run_id = ${legacy.runId}::uuid
        order by part`);
      const upgradedMap = new Map(upgradedSizes.map(row => [row.part, row.bytes]));
      expect(upgradedMap.has("run-attach-template")).toBe(true);
      expect(upgradedMap.has("command:3")).toBe(true);
      expect(upgradedMap.get("header")!).toBeLessThan(1_000);

      const settled = await fixture(new Date(Date.now() - 60_000));
      const settledSessionId = randomUUID();
      const settledIdentity = {
        runnerInstanceId: `runner-${randomUUID()}`,
        environmentLeaseId: `lease-${settled.runId}`,
        runId: settled.runId,
        normalizedSessionId: settledSessionId,
        turnId: `turn-${settled.runId}`,
        itemId: `item-${settled.runId}`,
      };
      const settledSeed = new DurablePrpControlPlane({
        stateDirectory: resolve(tempDir(), "control-plane"),
        identity: settledIdentity,
        expectedRunnerVersion: runnerVersion,
        expectedRunnerDigest: runnerDigest,
      });
      let settledCp!: Parameters<typeof live.write>[0];
      settledSeed.setCheckpointPersistence(async cp => { settledCp = cp; });
      settledSeed.persistRunAttachTemplate(largeTemplate);
      settledSeed.queueCommand("run.prepare", largeTemplate);
      settledSeed.queueCommand("session.open", { reuse: "same_session" });
      await settledSeed.flushCheckpoint();
      await settledSeed.stop();

      const settledLegacyMap = new Map(settledCp.records);
      settledLegacyMap.delete("run-attach-template");
      const settledHeader = JSON.parse(settledLegacyMap.get("header")!) as {
        hasRunAttachTemplatePart?: boolean;
        state: Record<string, unknown>;
      };
      delete settledHeader.hasRunAttachTemplatePart;
      settledHeader.state.runAttachTemplate = largeTemplate;
      settledLegacyMap.set("header", JSON.stringify(settledHeader));
      await db.insert(nativeRunnerCheckpoints).values([...settledLegacyMap].map(([part, contents]) => ({
        companyId: settled.companyId,
        issueId: settled.issueId,
        runId: settled.runId,
        part,
        material: plainCipher.encrypt(JSON.stringify({
          companyId: settled.companyId,
          issueId: settled.issueId,
          runId: settled.runId,
          part,
          contents,
        })),
      })));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, settled.runId));
      await db.update(nativeRunFinalizations).set({ phase: "committed", leaseOwner: null, leaseExpiresAt: null, recoveryState: null })
        .where(eq(nativeRunFinalizations.runId, settled.runId));

      const settledBinding = { companyId: settled.companyId, issueId: settled.issueId, runId: settled.runId };
      const beforeCompaction = await loadNativeRunnerCheckpoint(db, settledBinding);
      const [beforeBytesRow] = await db.execute<{ total: number; headerBytes: number }>(sql`
        select sum(pg_column_size(material))::int as total,
          max(case when part = 'header' then pg_column_size(material)::int else 0 end) as "headerBytes"
        from native_runner_checkpoints where run_id = ${settled.runId}::uuid`);
      expect(beforeBytesRow!.headerBytes).toBeGreaterThan(180_000);

      const compaction = await compactSettledNativeRunnerCheckpoints(db, { maxRuns: 50 });
      expect(compaction.compactedRuns).toBeGreaterThanOrEqual(1);
      expect(compaction.afterBytes).toBeLessThan(compaction.beforeBytes / 5);

      const [afterBytesRow] = await db.execute<{ total: number; headerBytes: number }>(sql`
        select sum(pg_column_size(material))::int as total,
          max(case when part = 'header' then pg_column_size(material)::int else 0 end) as "headerBytes"
        from native_runner_checkpoints where run_id = ${settled.runId}::uuid`);
      expect(afterBytesRow!.headerBytes).toBeLessThan(1_000);
      expect(afterBytesRow!.total).toBeLessThan(beforeBytesRow!.total / 5);

      const afterCompaction = await loadNativeRunnerCheckpoint(db, settledBinding);
      expect([...afterCompaction!.records].sort()).toEqual([...beforeCompaction!.records].sort());

      const secondPass = await compactSettledNativeRunnerCheckpoints(db, { maxRuns: 50 });
      expect(secondPass.compactedRuns).toBe(0);

      const independenceProtected = await fixture(new Date(Date.now() - 60_000));
      const protectedSessionId = randomUUID();
      await db.insert(nativeRunnerCheckpoints).values([...settledLegacyMap].map(([part, contents]) => ({
        companyId: independenceProtected.companyId,
        issueId: independenceProtected.issueId,
        runId: independenceProtected.runId,
        part,
        material: plainCipher.encrypt(JSON.stringify({
          companyId: independenceProtected.companyId,
          issueId: independenceProtected.issueId,
          runId: independenceProtected.runId,
          part,
          contents: part === "header"
            ? contents.replaceAll(settled.runId, independenceProtected.runId)
            : contents,
        })),
      })));
      await db.update(heartbeatRuns).set({
        status: "succeeded",
        finishedAt: new Date(),
        nativeSessionId: protectedSessionId,
        runnerProfileJson: { nativeHarnessFilesystemIndependence: { schema: "paperclip.native-harness-filesystem-independence.v1" } },
      }).where(eq(heartbeatRuns.id, independenceProtected.runId));
      await db.update(nativeRunFinalizations).set({ phase: "committed", leaseOwner: null, leaseExpiresAt: null, recoveryState: null })
        .where(eq(nativeRunFinalizations.runId, independenceProtected.runId));
      const protectedPass = await compactSettledNativeRunnerCheckpoints(db, { maxRuns: 50 });
      expect(protectedPass.compactedRuns).toBe(0);
      const [protectedHeaderRow] = await db.execute<{ bytes: number }>(sql`
        select pg_column_size(material)::int as bytes from native_runner_checkpoints
        where run_id = ${independenceProtected.runId}::uuid and part = 'header'`);
      expect(protectedHeaderRow!.bytes).toBeGreaterThan(180_000);

      const corruptSettled = await fixture(new Date(Date.now() - 60_000));
      await db.insert(nativeRunnerCheckpoints).values({
        companyId: corruptSettled.companyId,
        issueId: corruptSettled.issueId,
        runId: corruptSettled.runId,
        part: "header",
        material: { scheme: "local_encrypted_v1", iv: "bad", tag: "bad", ciphertext: randomBytes(3_000).toString("base64") },
      });
      await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, corruptSettled.runId));
      await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", leaseOwner: null, leaseExpiresAt: null, recoveryState: null })
        .where(eq(nativeRunFinalizations.runId, corruptSettled.runId));
      const corruptPass = await compactSettledNativeRunnerCheckpoints(db, { maxRuns: 50 });
      expect(corruptPass.failedRuns).toBe(1);
      expect(corruptPass.skippedRuns).toBe(0);
      expect(Object.keys(corruptPass.failureCodes)).not.toHaveLength(0);
      await db.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, corruptSettled.runId));

      const abortTarget = await fixture(new Date(Date.now() - 60_000));
      const abortIdentity = {
        runnerInstanceId: `runner-${randomUUID()}`,
        environmentLeaseId: `lease-${abortTarget.runId}`,
        runId: abortTarget.runId,
        normalizedSessionId: randomUUID(),
        turnId: `turn-${abortTarget.runId}`,
        itemId: `item-${abortTarget.runId}`,
      };
      const abortSeed = new DurablePrpControlPlane({
        stateDirectory: resolve(tempDir(), "control-plane"),
        identity: abortIdentity,
        expectedRunnerVersion: runnerVersion,
        expectedRunnerDigest: runnerDigest,
      });
      let abortCp!: Parameters<typeof live.write>[0];
      abortSeed.setCheckpointPersistence(async cp => { abortCp = cp; });
      abortSeed.persistRunAttachTemplate(largeTemplate);
      abortSeed.queueCommand("run.prepare", largeTemplate);
      abortSeed.queueCommand("session.open", { reuse: "same_session" });
      await abortSeed.flushCheckpoint();
      await abortSeed.stop();
      const abortLegacyMap = new Map(abortCp.records);
      abortLegacyMap.delete("run-attach-template");
      const abortHeader = JSON.parse(abortLegacyMap.get("header")!) as {
        hasRunAttachTemplatePart?: boolean;
        state: Record<string, unknown>;
      };
      delete abortHeader.hasRunAttachTemplatePart;
      abortHeader.state.runAttachTemplate = largeTemplate;
      abortLegacyMap.set("header", JSON.stringify(abortHeader));
      await db.insert(nativeRunnerCheckpoints).values([...abortLegacyMap].map(([part, contents]) => ({
        companyId: abortTarget.companyId,
        issueId: abortTarget.issueId,
        runId: abortTarget.runId,
        part,
        material: plainCipher.encrypt(JSON.stringify({
          companyId: abortTarget.companyId,
          issueId: abortTarget.issueId,
          runId: abortTarget.runId,
          part,
          contents,
        })),
      })));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, abortTarget.runId));
      await db.update(nativeRunFinalizations).set({ phase: "committed", leaseOwner: null, leaseExpiresAt: null, recoveryState: null })
        .where(eq(nativeRunFinalizations.runId, abortTarget.runId));

      const preAborted = new AbortController();
      preAborted.abort();
      const abortedPass = await compactSettledNativeRunnerCheckpoints(db, {
        maxRuns: 50,
        afterRunId: "00000000-0000-0000-0000-000000000000",
        signal: preAborted.signal,
      });
      expect(abortedPass.inspectedRuns).toBe(0);
      expect(abortedPass.nextCursor).toBe("00000000-0000-0000-0000-000000000000");

      const resumedPass = await compactSettledNativeRunnerCheckpoints(db, {
        maxRuns: 50,
        afterRunId: abortedPass.nextCursor ?? undefined,
      });
      expect(resumedPass.compactedRuns).toBe(1);

      const responsivenessTarget = await fixture(new Date(Date.now() + 3_600_000));
      const respIdentity = {
        runnerInstanceId: `runner-${randomUUID()}`,
        environmentLeaseId: `lease-${responsivenessTarget.runId}`,
        runId: responsivenessTarget.runId,
        normalizedSessionId: randomUUID(),
        turnId: `turn-${responsivenessTarget.runId}`,
        itemId: `item-${responsivenessTarget.runId}`,
      };
      const respCore = new DurablePrpControlPlane({
        stateDirectory: resolve(tempDir(), "control-plane"),
        identity: respIdentity,
        expectedRunnerVersion: runnerVersion,
        expectedRunnerDigest: runnerDigest,
      });
      respCore.persistRunAttachTemplate(largeTemplate);
      respCore.queueCommand("run.prepare", largeTemplate);
      respCore.queueCommand("session.open", { reuse: "same_session" });
      for (let i = 0; i < 32; i += 1) {
        respCore.queueCommand("turn.start", { prompt: `turn-${i}-${"payload-segment-".repeat(2_000)}` });
      }
      let immediateTicksDuringSaveAndLoad = 0;
      let sampling = true;
      const pumpImmediates = () => {
        if (!sampling) return;
        immediateTicksDuringSaveAndLoad += 1;
        setImmediate(pumpImmediates);
      };
      setImmediate(pumpImmediates);
      try {
        await registerNativeRunnerCheckpoint({
          db,
          binding: { companyId: responsivenessTarget.companyId, issueId: responsivenessTarget.issueId, runId: responsivenessTarget.runId },
          bootId: responsivenessTarget.bootId,
          authority: respCore,
        });
        const loadedLarge = await loadNativeRunnerCheckpoint(db, {
          companyId: responsivenessTarget.companyId,
          issueId: responsivenessTarget.issueId,
          runId: responsivenessTarget.runId,
        });
        expect(loadedLarge?.records.size).toBe(37);
      } finally {
        sampling = false;
        await respCore.stop();
      }
      expect(immediateTicksDuringSaveAndLoad).toBeGreaterThanOrEqual(4);

      const migratedTarget = await fixture(new Date(Date.now() + 3_600_000));
      await db.transaction(async tx => {
        await insertMigratedNativeRunnerCheckpoint(
          tx,
          { companyId: migratedTarget.companyId, issueId: migratedTarget.issueId, runId: migratedTarget.runId },
          { ...settledCp, runId: migratedTarget.runId },
        );
      });
      const [migratedBytes] = await db.execute<{ total: number }>(sql`
        select sum(pg_column_size(material))::int as total from native_runner_checkpoints where run_id = ${migratedTarget.runId}::uuid`);
      expect(migratedBytes!.total).toBeLessThan(beforeBytesRow!.total / 5);
    } finally {
      for (const dir of roots) rmSync(dir, { recursive: true, force: true });
    }
  });

  function checkpointAuthority(dir: string, f: Awaited<ReturnType<typeof fixture>>) {
    return new DurablePrpControlPlane({
      stateDirectory: resolve(dir, "cp"),
      identity: {
        runnerInstanceId: `runner-${randomUUID()}`,
        environmentLeaseId: `lease-${f.runId}`,
        runId: f.runId,
        normalizedSessionId: randomUUID(),
        turnId: `turn-${f.runId}`,
        itemId: `item-${f.runId}`,
      },
      expectedRunnerVersion: "test",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
  }

  it.each(["release", "abort", "takeover"] as const)("registers a relaunch writer before authentication without publishing the held run (%s)", async outcome => {
    const dir = mkdtempSync(resolve(tmpdir(), "checkpoint-relaunch-"));
    const f = await fixture(new Date(Date.now() + 3_600_000));
    const core = checkpointAuthority(dir, f);
    const hold = core.holdCheckpointPersistenceForRun(f.runId, { releaseOnAuthentication: true });
    try {
      const registration = registerNativeRunnerCheckpoint({
        db, binding: { companyId: f.companyId, issueId: f.issueId, runId: f.runId }, bootId: f.bootId, authority: core,
      });
      let flushed = false;
      const pending = core.flushCheckpoint().then(() => { flushed = true; });
      // The launcher cannot authenticate or refuse until registration returns.
      await registration;
      expect(await parts(f.runId)).toEqual([]);
      expect(flushed).toBe(false);
      if (outcome === "takeover") {
        await db.update(nativeRunFinalizations)
          .set({ leaseOwner: randomUUID(), controllerGeneration: 2 })
          .where(eq(nativeRunFinalizations.runId, f.runId));
      }
      if (outcome === "abort") hold.abort({ permanent: true });
      else hold.release();
      if (outcome === "takeover") await expect(pending).rejects.toThrow("native_runner_checkpoint_owner_lost");
      else await pending;
      if (outcome === "release") expect(await parts(f.runId)).toContain("header");
      else expect(await parts(f.runId)).toEqual([]);
    } finally {
      hold.release();
      await core.stop().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);

  it("pins registerNativeRunnerCheckpoint to the resolved generation and leaseOwner and refuses saves after same-boot takeover", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "checkpoint-pin-"));
    const f = await fixture(new Date(Date.now() + 3_600_000));
    const core = checkpointAuthority(dir, f);
    try {
      const registration = registerNativeRunnerCheckpoint({
        db,
        binding: { companyId: f.companyId, issueId: f.issueId, runId: f.runId },
        bootId: f.bootId,
        authority: core,
      });
      core.queueCommand("session.snapshot", { quiesceForWarmAttach: false });
      const concurrentFlush = core.flushCheckpoint();
      await Promise.all([registration, concurrentFlush]);

      await db.update(nativeRunFinalizations)
        .set({ leaseOwner: randomUUID(), controllerGeneration: 2 })
        .where(eq(nativeRunFinalizations.runId, f.runId));

      core.queueCommand("session.snapshot", { quiesceForWarmAttach: false });
      await expect(core.flushCheckpoint()).rejects.toThrow("native_runner_checkpoint_owner_lost");
    } finally {
      await core.stop().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

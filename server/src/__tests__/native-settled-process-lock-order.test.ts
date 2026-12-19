import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { persistHeartbeatRunProcessMetadata } from "../services/heartbeat/run-lifecycle.js";
import { continueFreshInTransaction } from "../services/fresh-continuation-fallback.js";
import { releaseSettledNativeRunProcess } from "../services/native-local-process-stop.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

const DEADLOCK_DETECTED = "40P01";

async function exitedPid() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const pid = child.pid!;
  await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });
  return pid;
}

const settledOutcome = <T>(promise: Promise<T>) =>
  promise.then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));

const errorCode = (error: unknown) => {
  const failure = error as { code?: string; cause?: { code?: string } } | undefined;
  return failure?.code ?? failure?.cause?.code;
};

describeEmbeddedPostgres("settled native run release lock order", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-settled-process-lock-order-");
    db = createDb(database.connectionString, { maxConnections: 6 });
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Settle order", issuePrefix: "SLO", defaultResponsibleUserId: "owner" });
    await db.insert(authUsers).values({ id: "owner", name: "Fixture user", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "owner", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: {}, permissions: {}, runtimeConfig: {} });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  async function seedSettledRunWithTask() {
    const issueId = randomUUID();
    const runId = randomUUID();
    const pid = await exitedPid();
    await db.insert(issues).values({ id: issueId, companyId, title: "Settled process", status: "in_progress" });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, issueId, status: "running", runtimeMode: "native", nativeIssueId: issueId,
      invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId },
      runnerProfileJson: { sessionCheckpoint: { providerSessionId: "thread" } },
    });
    await persistHeartbeatRunProcessMetadata(db, runId, { pid, processGroupId: pid, startedAt: new Date().toISOString(), targetKind: "local" });
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "committed" });
    await db.insert(environmentLeases).values({ companyId, issueId, heartbeatRunId: runId, provider: "local", leasePolicy: "ephemeral",
      status: "released", releasedAt: new Date(), cleanupStatus: "success" });
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    return { issueId, runId };
  }

  const lockWaiters = async (exceptPid: number) => (await db.execute<{ count: number }>(sql`select count(*)::int as count
    from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> ${exceptPid}`))[0]?.count ?? 0;

  async function raceReleaseAgainstTaskFirstWriter(seed: { issueId: string; runId: string },
    lockRun: (tx: typeof db) => Promise<unknown>) {
    let release!: Promise<{ value: Awaited<ReturnType<typeof releaseSettledNativeRunProcess>> | undefined; error: unknown }>;
    const writer = await settledOutcome(db.transaction(async transaction => {
      const tx = transaction as unknown as typeof db;
      await tx.execute(sql`select id from issues where company_id = ${companyId} and id = ${seed.issueId} for update`);
      const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      release = settledOutcome(releaseSettledNativeRunProcess(db, seed.runId));
      await vi.waitFor(async () => expect(await lockWaiters(pid)).toBeGreaterThan(0), { timeout: 10_000, interval: 25 });
      return lockRun(tx);
    }));
    return { writer, release: await release };
  }

  const readIdentity = async (runId: string) => (await db.select({ processPid: heartbeatRuns.processPid,
    processGroupId: heartbeatRuns.processGroupId }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0];

  it("releases a settled run while a fresh continuation of the same run locks its task and then its run", async () => {
    const seed = await seedSettledRunWithTask();

    const { writer, release } = await raceReleaseAgainstTaskFirstWriter(seed,
      tx => continueFreshInTransaction(tx, { companyId, runId: seed.runId, trigger: "held_recovery" }));

    expect(errorCode(release.error)).not.toBe(DEADLOCK_DETECTED);
    expect(errorCode(writer.error)).not.toBe(DEADLOCK_DETECTED);
    expect(writer).toMatchObject({ error: undefined, value: { kind: "not_applicable", reason: "task_changed" } });
    expect(release).toEqual({ value: "released", error: undefined });
    expect(await readIdentity(seed.runId)).toEqual({ processPid: null, processGroupId: null });
  }, 30_000);

  it("releases a settled run while a retry locks its task and then its run", async () => {
    const seed = await seedSettledRunWithTask();

    const { writer, release } = await raceReleaseAgainstTaskFirstWriter(seed,
      tx => tx.execute(sql`select id from heartbeat_runs where company_id = ${companyId} and id = ${seed.runId} for update`));

    expect(errorCode(release.error)).not.toBe(DEADLOCK_DETECTED);
    expect(errorCode(writer.error)).not.toBe(DEADLOCK_DETECTED);
    expect(writer.error).toBeUndefined();
    expect(release).toEqual({ value: "released", error: undefined });
    expect(await readIdentity(seed.runId)).toEqual({ processPid: null, processGroupId: null });
  }, 30_000);
});

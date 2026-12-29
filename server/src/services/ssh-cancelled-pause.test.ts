import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildSshEnvLabFixtureConfig,
  getSshEnvLabSupport,
  startSshEnvLabFixture,
  stopSshEnvLabFixture,
} from "@paperclipai/adapter-utils/ssh";
import {
  agents, applyPendingMigrations, companies, createDb, environmentLeases, environments, heartbeatRuns,
} from "@paperclipai/db";
import type { Environment } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../__tests__/helpers/external-test-database.js";
import { createAgentLifecycle, configureAgentLifecycle } from "./agent-lifecycle.js";
import { createLifecycleDriver } from "./agent-lifecycle-driver.js";
import { environmentRuntimeService } from "./environment-runtime.js";
import { environmentService } from "./environments.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { secretService } from "./secrets.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_SSH_STOP_TEST_DATABASE_URL");
const dbSupport = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const sshSupport = await getSshEnvLabSupport();
const supported = dbSupport.supported && sshSupport.supported && process.platform === "linux";

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

(supported ? describe : describe.skip)("pausing an agent after a cancelled SSH run", () => {
  let database: { connectionString: string; cleanup: () => Promise<void> };
  let db: ReturnType<typeof createDb>;
  let root: string;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pc-ssh-cancelled-pause-"));
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(root, "master.key");
    if (externalUrl) {
      await applyPendingMigrations(externalUrl);
      database = { connectionString: externalUrl, cleanup: async () => {} };
    } else database = await startEmbeddedPostgresTestDatabase("ssh-cancelled-pause-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    await rm(root, { recursive: true, force: true });
  });

  async function fixtureStatePath(name: string) {
    const dir = path.join(root, "fixtures", name);
    await mkdir(dir, { recursive: true });
    return path.join(dir, "state.json");
  }

  async function seed(statePath: string, releaseStatus: "released" | "expired" | "failed" = "expired") {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), environmentId = randomUUID();
    const finishedRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "SSH pause", issuePrefix: `P${companyId.replaceAll("-", "")}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Remote worker", role: "engineer",
      adapterType: "claude_local", status: "idle", lifecycleState: "ready" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running",
      invocationSource: "on_demand", startedAt: new Date() });
    await db.insert(heartbeatRuns).values({ id: finishedRunId, companyId, agentId, status: "succeeded",
      invocationSource: "on_demand", startedAt: new Date(), finishedAt: new Date() });

    const fixture = await startSshEnvLabFixture({ statePath });
    const { privateKey, ...sshConfig } = await buildSshEnvLabFixtureConfig(fixture);
    const secret = await secretService(db).create(companyId, {
      name: `ssh-key-${environmentId}`, provider: "local_encrypted", value: privateKey!,
    });
    await secretService(db).createBinding({ companyId, secretId: secret.id, targetType: "environment",
      targetId: environmentId, configPath: "privateKeySecretRef" });
    const [row] = await db.insert(environments).values({ id: environmentId, name: `Dev ${environmentId}`,
      driver: "ssh", status: "active", config: { ...sshConfig, privateKey: null,
        privateKeySecretRef: { type: "secret_ref", secretId: secret.id, version: "latest" } } }).returning();
    const acquired = await environmentRuntimeService(db).acquireRunLease({ companyId,
      environment: row as Environment, issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null });
    expect(acquired.lease).toMatchObject({ provider: "ssh", status: "active" });
    const [{ id: _id, ...active }] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, acquired.lease.id));
    const [finishedLease] = await db.insert(environmentLeases).values({ ...active, heartbeatRunId: finishedRunId,
      status: "released", releasedAt: new Date() }).returning();

    const { PAPERCLIP_RUN_ID: _ignored, ...env } = process.env;
    const leftover = spawn("sh", ["-c", "setsid sleep 300 & echo \"escaped:$!\"; wait"],
      { env: { ...env, PAPERCLIP_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    leftover.stdout.on("data", (chunk) => { out += String(chunk); });
    await vi.waitFor(() => expect(out).toMatch(/escaped:\d+/), { timeout: 5_000 });
    const pids = [leftover.pid!, Number(out.match(/escaped:(\d+)/)![1])];

    await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "cancelled", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));
    await environmentService(db).releaseLease(acquired.lease.id, releaseStatus);

    const lease = async () =>
      (await db.select().from(environmentLeases).where(eq(environmentLeases.id, acquired.lease.id)))[0]!;
    expect(hasRemoteTerminationReceipt(await lease())).toBe(false);
    const pause = async () => {
      const work = configureAgentLifecycle(db, {
        requiredPluginIds: async () => [], runPlugin: async () => "complete",
        runHost: createLifecycleDriver(db, {} as never).runHost,
      });
      await createAgentLifecycle(db).pauseAgent(agentId);
      await work.process(agentId);
      return (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;
    };
    const cleanup = () => { for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { continue; } };
    const finished = async () =>
      (await db.select().from(environmentLeases).where(eq(environmentLeases.id, finishedLease!.id)))[0]!;
    return { agentId, runId, pids, lease, finished, pause, cleanup };
  }

  it("finishes the pause once the SSH host confirms nothing from the run is left", async () => {
    const statePath = await fixtureStatePath("confirmed");
    const f = await seed(statePath);
    try {
      const agent = await f.pause();
      expect(agent).toMatchObject({ status: "paused", lifecycleState: "paused" });
      await vi.waitFor(() => expect(f.pids.filter(isAlive)).toEqual([]), { timeout: 5_000 });
      const lease = await f.lease();
      expect(lease).toMatchObject({ status: "expired", cleanupStatus: "success" });
      expect(hasRemoteTerminationReceipt(lease)).toBe(true);
      expect(lease.metadata?.remoteExecutionTermination).toMatchObject({ runId: f.runId, provider: "ssh", state: "stopped" });
      expect((await f.finished()).cleanupStatus).toBeNull();
    } finally {
      f.cleanup();
      await stopSshEnvLabFixture(statePath).catch(() => undefined);
    }
  }, 60_000);

  it.each(["released", "failed"] as const)("confirms the stop of a cancelled run whose SSH lease was %s", async (status) => {
    const statePath = await fixtureStatePath(`direct-${status}`);
    const f = await seed(statePath, status);
    try {
      expect(await environmentRuntimeService(db).confirmReleasedSshRunStops([f.agentId])).toBe(1);
      await vi.waitFor(() => expect(f.pids.filter(isAlive)).toEqual([]), { timeout: 5_000 });
      const lease = await f.lease();
      expect(lease).toMatchObject({ status, cleanupStatus: "success" });
      expect(hasRemoteTerminationReceipt(lease)).toBe(true);
    } finally {
      f.cleanup();
      await stopSshEnvLabFixture(statePath).catch(() => undefined);
    }
  }, 60_000);

  it.each(["not_needed", "pending", "success"] as const)(
    "confirms the stop of a cancelled run whose released SSH lease has cleanup status %s but no stop receipt",
    async (cleanupStatus) => {
      const statePath = await fixtureStatePath(`cleanup-${cleanupStatus}`);
      const f = await seed(statePath, "released");
      try {
        await db.update(environmentLeases).set({ cleanupStatus }).where(eq(environmentLeases.id, (await f.lease()).id));
        expect(hasRemoteTerminationReceipt(await f.lease())).toBe(false);
        expect(await environmentRuntimeService(db).confirmReleasedSshRunStops([])).toBe(0);
        expect(await environmentRuntimeService(db).confirmReleasedSshRunStops([f.agentId])).toBe(1);
        await vi.waitFor(() => expect(f.pids.filter(isAlive)).toEqual([]), { timeout: 5_000 });
        const lease = await f.lease();
        expect(lease).toMatchObject({ status: "released", cleanupStatus: "success" });
        expect(hasRemoteTerminationReceipt(lease)).toBe(true);
      } finally {
        f.cleanup();
        await stopSshEnvLabFixture(statePath).catch(() => undefined);
      }
    }, 60_000);

  it("keeps the pause waiting while the SSH host cannot confirm the run stopped", async () => {
    const statePath = await fixtureStatePath("unreachable");
    const f = await seed(statePath);
    try {
      await stopSshEnvLabFixture(statePath);
      const agent = await f.pause();
      expect(agent).toMatchObject({ lifecycleState: "pausing" });
      const lease = await f.lease();
      expect(lease.cleanupStatus).toBeNull();
      expect(hasRemoteTerminationReceipt(lease)).toBe(false);
    } finally {
      f.cleanup();
    }
  }, 60_000);
});

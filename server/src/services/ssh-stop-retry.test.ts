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
  agentWakeupRequests, agents, applyPendingMigrations, companies, createDb, environmentLeases, environments,
  heartbeatRuns, issueComments, issues, nativeRunFinalizations, type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../__tests__/helpers/external-test-database.js";
import type { Environment } from "@paperclipai/shared";
import { environmentRuntimeService } from "./environment-runtime.js";
import { admitExplicitNativeContinuation } from "./explicit-native-continuation.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { secretService } from "./secrets.js";
const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_SSH_STOP_TEST_DATABASE_URL");
const dbSupport = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const sshSupport = await getSshEnvLabSupport();
const supported = dbSupport.supported && sshSupport.supported && process.platform === "linux";

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

(supported ? describe : describe.skip)("continuing after a stopped SSH run", () => {
  let database: { connectionString: string; cleanup: () => Promise<void> };
  let db: ReturnType<typeof createDb>;
  let root: string;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pc-ssh-stop-retry-"));
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(root, "master.key");
    if (externalUrl) {
      await applyPendingMigrations(externalUrl);
      database = { connectionString: externalUrl, cleanup: async () => {} };
    } else database = await startEmbeddedPostgresTestDatabase("ssh-stop-retry-");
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

  async function seed(statePath: string) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const runId = randomUUID(), commentId = randomUUID(), queueId = randomUUID(), environmentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "SSH stop", defaultResponsibleUserId: "board",
      issuePrefix: `S${companyId.replaceAll("-", "")}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Remote worker", role: "engineer",
      adapterType: "paperclip_runner", status: "idle", runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Work on dev", status: "blocked", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, runtimeMode: "native",
      status: "running", contextSnapshot: { issueId } });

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
    const environment = row as Environment;
    const runtime = environmentRuntimeService(db);
    const acquired = await runtime.acquireRunLease({ companyId, environment, issueId, heartbeatRunId: runId,
      persistedExecutionWorkspace: null });
    expect(acquired.lease).toMatchObject({ provider: "ssh", status: "active" });
    const { PAPERCLIP_RUN_ID: _ignored, ...env } = process.env;
    const agent = spawn("sh", ["-c", "sleep 300 & echo \"bg:$!\"; setsid sleep 300 & echo \"escaped:$!\"; wait"],
      { env: { ...env, PAPERCLIP_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    agent.stdout.on("data", (chunk) => { out += String(chunk); });
    await vi.waitFor(() => expect(out).toMatch(/escaped:\d+/), { timeout: 5_000 });
    const pids = [agent.pid!, Number(out.match(/bg:(\d+)/)![1]), Number(out.match(/escaped:(\d+)/)![1])];

    const stop = async () => {
      await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "cancelled", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, runId));
      await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "terminal_failure" });
      await runtime.releaseRunLeases(runId);
      const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, acquired.lease.id));
      return lease;
    };
    const admit = async () => {
      await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorType: "user",
        authorUserId: "board", body: "Carry on.", createdAt: new Date() });
      await db.insert(agentWakeupRequests).values({ id: queueId, companyId, agentId, source: "on_demand",
        reason: "issue_commented", status: "deferred_issue_execution",
        payload: { issueId, _paperclipWakeContext: { wakeCommentIds: [commentId] },
          queuedCommentInterrupt: { actorId: "board", requestedAt: new Date().toISOString() } } });
      const blocked: string[] = [];
      const result = await db.transaction(tx => admitExplicitNativeContinuation({ db: tx as unknown as Db,
        companyId, issueId, agentId, actorType: "user", actorId: "board", reason: "issue_commented", commentId,
        successorRunId: randomUUID(), queuedCommentInterruptId: queueId, dryRun: true,
        onBlocked: reason => blocked.push(reason) }));
      return { result, blocked };
    };
    const cleanup = () => { for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { continue; } };
    return { runId, pids, environmentId, stop, admit, cleanup };
  }

  it("records a verified stop when the SSH lease is released, so the next turn can start", async () => {
    const statePath = await fixtureStatePath("stopped");
    const f = await seed(statePath);
    try {
      const lease = await f.stop();
      expect(lease).toMatchObject({ status: "released", cleanupStatus: "success" });
      expect(hasRemoteTerminationReceipt(lease)).toBe(true);
      expect(lease.metadata?.remoteExecutionTermination).toMatchObject({ runId: f.runId, provider: "ssh", state: "stopped" });
      await vi.waitFor(() => expect(f.pids.filter(isAlive)).toEqual([]), { timeout: 5_000 });
      const { result, blocked } = await f.admit();
      expect(blocked).not.toContain("remote_cleanup");
      expect(result).toMatchObject({ previousRunId: f.runId });
    } finally {
      f.cleanup();
      await stopSshEnvLabFixture(statePath).catch(() => undefined);
    }
  }, 60_000);

  it("does not record a stop when the environment now points at another SSH target", async () => {
    const statePath = await fixtureStatePath("moved");
    const f = await seed(statePath);
    try {
      const [row] = await db.select().from(environments).where(eq(environments.id, f.environmentId));
      const config = row.config as Record<string, unknown>;
      await db.update(environments).set({ config: { ...config, port: Number(config.port) + 1 } })
        .where(eq(environments.id, f.environmentId));
      const lease = await f.stop();
      expect(lease.status).toBe("released");
      expect(hasRemoteTerminationReceipt(lease)).toBe(false);
      expect(f.pids.filter(isAlive)).toEqual(f.pids);
    } finally {
      f.cleanup();
      await stopSshEnvLabFixture(statePath).catch(() => undefined);
    }
  }, 60_000);

  it("keeps waiting when the SSH host cannot confirm the run stopped", async () => {
    const statePath = await fixtureStatePath("unreachable");
    const f = await seed(statePath);
    try {
      await stopSshEnvLabFixture(statePath);
      const lease = await f.stop();
      expect(lease.status).toBe("released");
      expect(hasRemoteTerminationReceipt(lease)).toBe(false);
      const { result, blocked } = await f.admit();
      expect(result).toBeNull();
      expect(blocked).toContain("remote_cleanup");
    } finally {
      f.cleanup();
    }
  }, 60_000);
});

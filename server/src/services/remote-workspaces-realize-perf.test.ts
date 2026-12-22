import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  applyPendingMigrations,
  closeRegisteredClients,
  companies,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  executionWorkspaceSnapshots,
  heartbeatRuns,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { EnvironmentLease } from "@paperclipai/shared";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import type { StorageService } from "../storage/types.js";
import {
  prepareRemoteWorkspace,
  reserveRemoteWorkspace,
  saveRemoteWorkspace,
} from "./remote-workspaces.js";
import { RemoteWorkspaceRestoreError } from "./remote-workspace-transport.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "../__tests__/helpers/recovery-postgres.js";

const exec = promisify(execFile);
const suite = recoveryPostgresSupport.supported ? describe : describe.skip;

async function copyTransfer(
  operations: Parameters<NonNullable<CommandManagedRuntimeRunner["syncIn"]>>[0],
) {
  const results = [];
  for (const operation of operations) {
    let bytes = 0;
    for (const file of operation.files) {
      await fs.mkdir(path.dirname(file.targetPath), { recursive: true });
      await fs.cp(file.sourcePath, file.targetPath, { recursive: file.kind === "directory", force: true });
      if (file.kind === "file") {
        bytes += (await fs.stat(file.targetPath)).size;
      }
    }
    results.push({
      operationId: operation.operationId,
      filesTransferred: operation.files.length,
      bytesTransferred: bytes,
    });
  }
  return { operations: results };
}

suite("remote workspace realization performance and safety", () => {
  let db: ReturnType<typeof createDb>;
  let root: string;
  let storage: StorageService;
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>> | undefined;
  let databaseUrl: string;
  let ids: {
    company: string;
    agent: string;
    issue: string;
    run: string;
    environment: string;
    lease: string;
  };

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("remote-workspace-realize-perf-");
    databaseUrl = temporary.connectionString;
    await applyPendingMigrations(databaseUrl);
    db = createDb(databaseUrl);
  }, 120_000);

  afterAll(async () => {
    try {
      if (databaseUrl) await closeRegisteredClients(databaseUrl);
    } finally {
      await temporary?.cleanup();
    }
  });

  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", databaseUrl);
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "62".repeat(32));
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pc-remote-ws-perf-")));
    storage = {
      ...createStorageService(createLocalDiskStorageProvider(path.join(root, "objects"))),
      provider: "s3",
    };
    ids = Object.fromEntries(
      ["company", "agent", "issue", "run", "environment", "lease"].map((key) => [key, randomUUID()]),
    ) as typeof ids;
    await db.insert(companies).values({
      id: ids.company,
      name: "Remote workspace perf",
      issuePrefix: "RPF",
    });
    await db.insert(agents).values({
      id: ids.agent,
      companyId: ids.company,
      name: "Perf worker",
      adapterType: "paperclip_runner",
    });
    await db.insert(environments).values({
      id: ids.environment,
      name: `Perf env ${ids.environment}`,
      driver: "sandbox",
      config: {},
    });
    await db.insert(issues).values({
      id: ids.issue,
      companyId: ids.company,
      title: "Perf remote workspace",
      status: "in_progress",
      assigneeAgentId: ids.agent,
    });
    await db.insert(heartbeatRuns).values({
      id: ids.run,
      companyId: ids.company,
      agentId: ids.agent,
      nativeIssueId: ids.issue,
      runtimeMode: "native",
      status: "running",
    });
    await db.insert(environmentLeases).values({
      id: ids.lease,
      companyId: ids.company,
      environmentId: ids.environment,
      heartbeatRunId: ids.run,
      issueId: ids.issue,
      provider: "daytona",
      providerLeaseId: `allocation-${ids.lease}`,
      status: "active",
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(activityLog).where(eq(activityLog.companyId, ids.company));
    await db.delete(executionWorkspaceSnapshots).where(eq(executionWorkspaceSnapshots.companyId, ids.company));
    await db.delete(workspaceOperations).where(eq(workspaceOperations.companyId, ids.company));
    await db.delete(environmentLeases).where(eq(environmentLeases.companyId, ids.company));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, ids.company));
    await db.update(issues).set({ executionWorkspaceId: null }).where(eq(issues.companyId, ids.company));
    await db.delete(executionWorkspaces).where(eq(executionWorkspaces.companyId, ids.company));
    await db.delete(issues).where(eq(issues.companyId, ids.company));
    await db.delete(agents).where(eq(agents.companyId, ids.company));
    await db.delete(companies).where(eq(companies.id, ids.company));
    await db.delete(environments).where(eq(environments.id, ids.environment));
    await fs.rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function makeTarget(
    name: string,
    leaseId: string,
    providerLeaseId: string,
    onExecute?: () => void,
  ): Promise<Extract<AdapterExecutionTarget, { transport: "sandbox" }>> {
    const remoteCwd = path.join(root, name);
    await fs.mkdir(remoteCwd, { recursive: true });
    const runner: CommandManagedRuntimeRunner = {
      execute: async (input) => {
        onExecute?.();
        try {
          const result = await exec(input.command, input.args ?? [], {
            cwd: input.cwd ?? remoteCwd,
            env: { ...process.env, ...input.env },
            timeout: input.timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
          });
          return {
            exitCode: 0,
            stdout: result.stdout,
            stderr: result.stderr,
            timedOut: false,
            signal: null,
            pid: process.pid,
            startedAt: new Date().toISOString(),
          };
        } catch (error) {
          const failed = error as { code?: number; stdout?: string; stderr?: string };
          return {
            exitCode: typeof failed.code === "number" ? failed.code : 1,
            stdout: failed.stdout ?? "",
            stderr: failed.stderr ?? "",
            timedOut: false,
            signal: null,
            pid: process.pid,
            startedAt: new Date().toISOString(),
          };
        }
      },
      syncIn: async (operations) => copyTransfer(operations),
      syncOut: async (operations) => copyTransfer(operations),
    };
    return {
      kind: "remote",
      transport: "sandbox",
      remoteCwd,
      runner,
      provider: "daytona",
      leaseId,
      sandboxId: providerLeaseId,
      timeoutMs: 300_000,
    } as Extract<AdapterExecutionTarget, { transport: "sandbox" }>;
  }

  async function leaseRow(leaseId: string): Promise<EnvironmentLease> {
    const [row] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
    return row as unknown as EnvironmentLease;
  }

  it("avoids sandbox RPCs and recovery attachment queries on clean warm reuse while still cleaning pending exports", async () => {
    const providerLeaseId = `allocation-${ids.lease}`;
    let execCount = 0;
    const t = await makeTarget("sandbox-warm", ids.lease, providerLeaseId, () => {
      execCount += 1;
    });

    const reserved = await reserveRemoteWorkspace({
      db,
      companyId: ids.company,
      issueId: ids.issue,
      runId: ids.run,
      agentId: ids.agent,
      environmentId: ids.environment,
      projectId: null,
      projectWorkspaceId: null,
      existingWorkspaceId: null,
      source: { kind: "empty" },
      storage,
    });
    const first = await prepareRemoteWorkspace({
      db,
      workspace: reserved,
      runId: ids.run,
      lease: await leaseRow(ids.lease),
      target: t,
      storage,
    });
    await saveRemoteWorkspace({
      db,
      workspace: first.workspace,
      runId: ids.run,
      lease: first.lease,
      target: t,
      storage,
      boundary: "final",
      assertOwned: async () => undefined,
    });

    const run2 = randomUUID();
    const lease2 = randomUUID();
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, ids.run));
    await db.update(environmentLeases).set({ status: "released" }).where(eq(environmentLeases.id, ids.lease));
    await db.insert(heartbeatRuns).values({
      id: run2,
      companyId: ids.company,
      agentId: ids.agent,
      nativeIssueId: ids.issue,
      runtimeMode: "native",
      status: "running",
    });
    await db.insert(environmentLeases).values({
      id: lease2,
      companyId: ids.company,
      environmentId: ids.environment,
      heartbeatRunId: run2,
      issueId: ids.issue,
      provider: "daytona",
      providerLeaseId,
      status: "active",
    });

    const reserved2 = await reserveRemoteWorkspace({
      db,
      companyId: ids.company,
      issueId: ids.issue,
      runId: run2,
      agentId: ids.agent,
      environmentId: ids.environment,
      projectId: null,
      projectWorkspaceId: null,
      existingWorkspaceId: first.workspace.id,
      source: { kind: "empty" },
      storage,
    });

    execCount = 0;
    const lease2Row = await leaseRow(lease2);
    const selectSpy = vi.spyOn(db, "select");
    const warmStart = performance.now();
    const warm = await prepareRemoteWorkspace({
      db,
      workspace: reserved2,
      runId: run2,
      lease: lease2Row,
      target: { ...t, leaseId: lease2 },
      storage,
    });
    const warmMs = performance.now() - warmStart;
    const warmSelects = selectSpy.mock.calls.length;
    selectSpy.mockRestore();

    expect(warm.remoteRoot).toBe(first.remoteRoot);
    expect(execCount).toBe(0);
    expect(warmSelects).toBe(1);

    const pendingOpId = randomUUID();
    await db.insert(workspaceOperations).values({
      id: pendingOpId,
      companyId: ids.company,
      executionWorkspaceId: first.workspace.id,
      heartbeatRunId: ids.run,
      issueId: ids.issue,
      phase: "remote_workspace_snapshot",
      status: "succeeded",
      metadata: {
        exportCleanup: {
          state: "pending",
          environmentId: ids.environment,
          providerLeaseId,
          remoteCwd: first.remoteRoot,
        },
      },
    });

    execCount = 0;
    await prepareRemoteWorkspace({
      db,
      workspace: warm.workspace,
      runId: run2,
      lease: warm.lease,
      target: { ...t, leaseId: lease2 },
      storage,
    });
    expect(execCount).toBeGreaterThanOrEqual(1);
    const [cleanedOp] = await db
      .select({ metadata: workspaceOperations.metadata })
      .from(workspaceOperations)
      .where(and(eq(workspaceOperations.id, pendingOpId), eq(workspaceOperations.companyId, ids.company)));
    expect((cleanedOp?.metadata as { exportCleanup?: { state?: string } })?.exportCleanup?.state).toBe("cleaned");

    console.info(
      `[remote-workspace-realize-perf] warm sameAllocation clean: ${warmMs.toFixed(1)}ms (${warmSelects} top-level select, 0 sandbox RPCs)`,
    );
  });

  it("overlaps isRetiredOwnAllocation with snapshot download on cold restore and preserves step attribution on failure", async () => {
    const providerLeaseId1 = `allocation-${ids.lease}`;
    const t1 = await makeTarget("sandbox-cold-1", ids.lease, providerLeaseId1);

    const reserved = await reserveRemoteWorkspace({
      db,
      companyId: ids.company,
      issueId: ids.issue,
      runId: ids.run,
      agentId: ids.agent,
      environmentId: ids.environment,
      projectId: null,
      projectWorkspaceId: null,
      existingWorkspaceId: null,
      source: { kind: "empty" },
      storage,
    });
    const first = await prepareRemoteWorkspace({
      db,
      workspace: reserved,
      runId: ids.run,
      lease: await leaseRow(ids.lease),
      target: t1,
      storage,
    });
    await fs.writeFile(path.join(first.remoteRoot, "hello.txt"), "cold restore payload\n");
    await saveRemoteWorkspace({
      db,
      workspace: first.workspace,
      runId: ids.run,
      lease: first.lease,
      target: t1,
      storage,
      boundary: "final",
      assertOwned: async () => undefined,
    });

    const run2 = randomUUID();
    const lease2 = randomUUID();
    const providerLeaseId2 = `allocation-${lease2}`;
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, ids.run));
    await db.update(environmentLeases).set({ status: "released" }).where(eq(environmentLeases.id, ids.lease));
    await db.insert(heartbeatRuns).values({
      id: run2,
      companyId: ids.company,
      agentId: ids.agent,
      nativeIssueId: ids.issue,
      runtimeMode: "native",
      status: "running",
    });
    await db.insert(environmentLeases).values({
      id: lease2,
      companyId: ids.company,
      environmentId: ids.environment,
      heartbeatRunId: run2,
      issueId: ids.issue,
      provider: "daytona",
      providerLeaseId: providerLeaseId2,
      status: "active",
    });

    const reserved2 = await reserveRemoteWorkspace({
      db,
      companyId: ids.company,
      issueId: ids.issue,
      runId: run2,
      agentId: ids.agent,
      environmentId: ids.environment,
      projectId: null,
      projectWorkspaceId: null,
      existingWorkspaceId: first.workspace.id,
      source: { kind: "empty" },
      storage,
    });
    const t2 = await makeTarget("sandbox-cold-2", lease2, providerLeaseId2);

    let active = 0;
    let maxConcurrent = 0;
    let releaseRetiredCheck!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      releaseRetiredCheck = resolve;
    });
    const origGetObject = storage.getObject.bind(storage);
    const wrappedStorage: StorageService = {
      ...storage,
      getObject: async (companyId, objectKey) => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        releaseRetiredCheck();
        try {
          return await origGetObject(companyId, objectKey);
        } finally {
          active -= 1;
        }
      },
    };
    const origSelect = db.select.bind(db);
    let delayedRetiredSelect = false;
    vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = origSelect(...args);
      if (!delayedRetiredSelect) {
        const origFrom = builder.from.bind(builder);
        builder.from = ((table: unknown) => {
          const q = origFrom(table as never);
          if (table === workspaceOperations && !delayedRetiredSelect) {
            delayedRetiredSelect = true;
            const origWhere = q.where.bind(q);
            q.where = ((cond: unknown) => {
              const inner = origWhere(cond as never);
              const thenFn = inner.then.bind(inner);
              inner.then = ((onFulfilled?: unknown, onRejected?: unknown) =>
                (async () => {
                  active += 1;
                  maxConcurrent = Math.max(maxConcurrent, active);
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  try {
                    await Promise.race([
                      downloadStarted,
                      new Promise<void>((resolve) => {
                        timer = setTimeout(resolve, 1_000);
                      }),
                    ]);
                    return await new Promise((res, rej) => thenFn(res, rej));
                  } finally {
                    if (timer) clearTimeout(timer);
                    active -= 1;
                  }
                })().then(onFulfilled as never, onRejected as never)) as never;
              return inner;
            }) as never;
          }
          return q;
        }) as never;
      }
      return builder;
    }) as typeof db.select);

    const coldStart = performance.now();
    const restored = await prepareRemoteWorkspace({
      db,
      workspace: reserved2,
      runId: run2,
      lease: await leaseRow(lease2),
      target: t2,
      storage: wrappedStorage,
    });
    const coldMs = performance.now() - coldStart;

    expect(maxConcurrent).toBeGreaterThanOrEqual(2);
    expect(await fs.readFile(path.join(restored.remoteRoot, "hello.txt"), "utf8")).toBe("cold restore payload\n");

    const run3 = randomUUID();
    const lease3 = randomUUID();
    const providerLeaseId3 = `allocation-${lease3}`;
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run2));
    await db.update(environmentLeases).set({ status: "released" }).where(eq(environmentLeases.id, lease2));
    await saveRemoteWorkspace({
      db,
      workspace: restored.workspace,
      runId: run2,
      lease: restored.lease,
      target: t2,
      storage,
      boundary: "final",
      assertOwned: async () => undefined,
    });
    await db.insert(heartbeatRuns).values({
      id: run3,
      companyId: ids.company,
      agentId: ids.agent,
      nativeIssueId: ids.issue,
      runtimeMode: "native",
      status: "running",
    });
    await db.insert(environmentLeases).values({
      id: lease3,
      companyId: ids.company,
      environmentId: ids.environment,
      heartbeatRunId: run3,
      issueId: ids.issue,
      provider: "daytona",
      providerLeaseId: providerLeaseId3,
      status: "active",
    });
    const reserved3 = await reserveRemoteWorkspace({
      db,
      companyId: ids.company,
      issueId: ids.issue,
      runId: run3,
      agentId: ids.agent,
      environmentId: ids.environment,
      projectId: null,
      projectWorkspaceId: null,
      existingWorkspaceId: first.workspace.id,
      source: { kind: "empty" },
      storage,
    });
    const t3 = await makeTarget("sandbox-cold-3", lease3, providerLeaseId3);
    vi.restoreAllMocks();
    const origSelect3 = db.select.bind(db);
    vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = origSelect3(...args);
      const origFrom = builder.from.bind(builder);
      builder.from = ((table: unknown) => {
        const q = origFrom(table as never);
        if (table === workspaceOperations) {
          q.where = (() => Promise.reject(new Error("simulated_retired_check_failure"))) as never;
        }
        return q;
      }) as never;
      return builder;
    }) as typeof db.select);

    await expect(
      prepareRemoteWorkspace({
        db,
        workspace: reserved3,
        runId: run3,
        lease: await leaseRow(lease3),
        target: t3,
        storage,
      }),
    ).rejects.toSatisfy((error: unknown) => error instanceof RemoteWorkspaceRestoreError && error.step === "snapshot_lookup");

    console.info(
      `[remote-workspace-realize-perf] cold snapshot restore: ${coldMs.toFixed(1)}ms (maxConcurrent=${maxConcurrent})`,
    );
  });
});

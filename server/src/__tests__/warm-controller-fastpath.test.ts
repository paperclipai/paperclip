import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentFileRoots,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkillRepositorySnapshots,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  plugins,
  principalPermissionGrants,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  canonicalNativeRuntimeContextDigest,
} from "../vendor/paperclip-runner/index.js";
import {
  buildNativeCompletionContract,
  buildNativeExecutionInput,
  buildNativeRuntimeContext,
  closeIdleWarmNativeSessionsForRestart,
  WARM_RUNNER_PARK_DELAY_DEFAULT_MS,
  warmRunnerParkDelayMs,
} from "../services/native-runtime/index.js";
import { materializeAsset } from "../services/native-runtime/runtime-context.js";
import {
  managedAgentInstructionBundleMap,
  readManagedAgentInstructionCacheGeneration,
  rememberManagedAgentInstructionBundle,
} from "../services/native-runtime/runtime-instruction-cache.js";
import * as storageModule from "../storage/index.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import {
  bindStagedNativeRuntimeSkillAssets,
  stageNativeRuntimeSkillAssets,
} from "../services/native-runtime/runtime-skill-preservation.js";
import { agentInstructionsService } from "../services/agent-instructions.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

async function makeTreeWritable(target: string): Promise<void> {
  const st = await lstat(target).catch(() => null);
  if (!st || st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    await chmod(target, 0o700).catch(() => undefined);
    const children = await readdir(target).catch(() => []);
    await Promise.all(children.map((child) => makeTreeWritable(join(target, child))));
  } else {
    await chmod(target, 0o600).catch(() => undefined);
  }
}

const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await closeIdleWarmNativeSessionsForRestart().catch(() => undefined);
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await makeTreeWritable(dir);
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("WARM_RUNNER_PARK_DELAY_DEFAULT_MS 15-minute default", () => {
  it("defaults warm task-host park delay to 900_000ms (15 minutes) and clamps to idleTimeoutMs", () => {
    expect(WARM_RUNNER_PARK_DELAY_DEFAULT_MS).toBe(900_000);
    expect(warmRunnerParkDelayMs(1_800_000, undefined)).toBe(900_000);
    expect(warmRunnerParkDelayMs(600_000, undefined)).toBe(600_000);
    expect(warmRunnerParkDelayMs(1_800_000, "300000")).toBe(300_000);
    expect(warmRunnerParkDelayMs(1_800_000, "0")).toBe(0);
    expect(warmRunnerParkDelayMs(1_800_000, "-5")).toBe(900_000);
  });
});

const pgSupport = await getEmbeddedPostgresTestSupport();
const describePg = pgSupport.supported ? describe : describe.skip;

describePg("warm controller & post-environment fast-path (embedded postgres + statement meter)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let connectionString = "";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-warm-controller-fastpath-");
    connectionString = database.connectionString;
    db = createDb(connectionString);
    meter = meterDatabaseStatements(db, connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  it("overlaps resolveEnvironment + assertActorAccess, pipelines reusable lease handoff in 1 write wave, and skips redundant plugins SELECT in realizeForRun", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const pluginId = randomUUID();
    const environmentId = randomUUID();
    const issueId = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Env Fastpath Co",
      issuePrefix: `EF${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Env Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex", model: "gpt-5.4" },
      runtimeConfig: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Env Project",
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Env WS",
      status: "active",
      providerType: "local_fs",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: `acme.unikraft-${pluginId.slice(0, 8)}`,
      packageName: "@acme/unikraft",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: {
        id: `acme.unikraft-${pluginId.slice(0, 8)}`,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Unikraft Tasks",
        description: "Task host",
        author: "Paperclip",
        categories: ["connector"],
        capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: "unikraft-tasks",
            displayName: "Unikraft Tasks",
            supportsTasks: true,
            warmTaskVersion: 1,
            configSchema: { type: "object", properties: {} },
          },
        ],
      },
      status: "ready",
      installedAt: now,
      updatedAt: now,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Unikraft Env",
      driver: "plugin",
      status: "active",
      config: { pluginKey: `acme.unikraft-${pluginId.slice(0, 8)}`, driverKey: "unikraft-tasks" },
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Env Warm Reuse Issue",
      status: "in_progress",
      priority: "medium",
    });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, status: "running" },
      { id: run2Id, companyId, agentId, status: "running" },
    ]);

    let workerMethods = ["environmentAcquireLease", "environmentResumeLease", "environmentReleaseLease", "environmentStopLease", "environmentTask"];
    const providerLeaseId = `task-${randomUUID().slice(0, 8)}`;
    const workerManager = {
      isRunning: () => workerMethods.length > 0,
      getWorker: () => ({ supportedMethods: workerMethods }),
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "environmentAcquireLease" || method === "environmentResumeLease") {
          return { providerLeaseId, metadata: { remoteCwd: "." } };
        }
        return { providerLeaseId, state: "stopped" };
      }),
    } as unknown as PluginWorkerManager;

    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workerManager });
    const orchestrator = environmentRunOrchestrator(db, { environmentRuntime: runtime });

    // Seed Turn 1 reusable lease and retain it.
    const acquired1 = await orchestrator.acquireForRun({
      companyId,
      selectedEnvironmentId: environmentId,
      localEnvironmentId: randomUUID(),
      issueId,
      heartbeatRunId: run1Id,
      agentId,
      actingUserId: null,
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex", model: "gpt-5.4" },
      admittedLifecycleMode: "warm",
      executionWorkspaceSettings: null,
      persistedExecutionWorkspace: { id: executionWorkspaceId, companyId, mode: "shared_workspace" } as never,
      deferActivityLog: true,
    });
    await acquired1.activityLogPromise;
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run1Id));
    await db.update(environmentLeases)
      .set({ status: "retained", metadata: { ...acquired1.lease.metadata, runnerTaskAttached: true } })
      .where(eq(environmentLeases.id, acquired1.lease.id));

    // Measure Turn 2 warm lease resume + realizeForRun statements with meterDatabaseStatements.
    meter.startLog();
    const beforeAcquire = meter.read();
    const acquired2 = await orchestrator.acquireForRun({
      companyId,
      selectedEnvironmentId: environmentId,
      localEnvironmentId: randomUUID(),
      issueId,
      heartbeatRunId: run2Id,
      agentId,
      actingUserId: null,
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex", model: "gpt-5.4" },
      admittedLifecycleMode: "warm",
      executionWorkspaceSettings: null,
      persistedExecutionWorkspace: { id: executionWorkspaceId, companyId, mode: "shared_workspace" } as never,
      deferActivityLog: true,
    });
    const afterAcquire = meter.read();
    const acquireLogs = meter.stopLog();
    await acquired2.activityLogPromise;

    // Reusable lease handoff metadata is written in 1 UPDATE on the retired lease (pipelined with INSERT of successor lease).
    const leaseUpdates = acquireLogs.filter((entry) =>
      /^\s*update\s+"environment_leases"/i.test(entry.sql),
    );
    const leaseInserts = acquireLogs.filter((entry) =>
      /^\s*insert\s+into\s+"environment_leases"/i.test(entry.sql),
    );
    expect(leaseUpdates).toHaveLength(1);
    expect(leaseInserts).toHaveLength(1);
    expect(leaseUpdates[0]!.waitIndex).toBe(leaseInserts[0]!.waitIndex);
    expect(afterAcquire.waits - beforeAcquire.waits).toBeLessThanOrEqual(8);
    expect(acquired2.lease.metadata?.reusableLeasePredecessor).toMatchObject({
      previousLeaseId: acquired1.lease.id,
      previousRunId: run1Id,
      successorLeaseId: acquired2.lease.id,
      successorRunId: run2Id,
    });
    const [retiredRow] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, acquired1.lease.id));
    expect(retiredRow?.metadata?.reusableLeaseSuccessor).toMatchObject({
      previousLeaseId: acquired1.lease.id,
      previousRunId: run1Id,
      successorLeaseId: acquired2.lease.id,
      successorRunId: run2Id,
    });

    // realizeForRun must NOT re-query `plugins` because acquireRunLease just verified supportsTasks!
    const beforeRealize = meter.read();
    meter.startLog();
    await orchestrator.realizeForRun({
      companyId,
      environment: acquired2.environment,
      lease: acquired2.lease,
      adapterType: "paperclip_runner",
      issueId,
      heartbeatRunId: run2Id,
      effectiveExecutionWorkspaceMode: "shared_workspace",
      persistedExecutionWorkspace: null,
      executionWorkspace: { cwd: "/tmp/ws" } as never,
    });
    const afterRealize = meter.read();
    const realizeLogs = meter.stopLog();
    expect(realizeLogs.filter((entry) => /\bfrom\s+"plugins"/i.test(entry.sql))).toHaveLength(0);
    expect(afterRealize.waits - beforeRealize.waits).toBe(0);

    // If the plugin worker loses `environmentTask`, supportsTasks must synchronously fail closed.
    workerMethods = [];
    await expect(runtime.supportsTasks({ lease: acquired2.lease })).resolves.toBe(false);
  });

  it("skips pre-bind skill_assets DB round-trips on verified warm cache hits (30m TTL) and guards managed instruction cache against concurrent stale writes", async () => {
    const home = await mkdtemp(join(tmpdir(), "pc-warm-skill-instr-"));
    tempDirs.push(home);
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
    const fakeRemoteStorage = createStorageService({
      ...createLocalDiskStorageProvider(join(home, "objects")),
      id: "s3",
    });
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(fakeRemoteStorage);

    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Skill Cache Co",
      issuePrefix: `SC${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Skill Agent",
      role: "engineer",
      status: "running",
      adapterType: "paperclip_runner",
      adapterConfig: { instructionsBundleMode: "managed", instructionsEntryFile: "AGENTS.md" },
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Warm skill & instruction task",
      status: "in_progress",
      priority: "medium",
    });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: issueId },
      { id: run2Id, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: issueId },
    ]);

    let [agentRow] = await db.select().from(agents).where(eq(agents.id, agentId));
    const materialized1 = await agentInstructionsService(db).materializeManagedBundle(agentRow!, {
      "AGENTS.md": "# Warm Agent Instructions v1\n",
    });
    [agentRow] = await db
      .update(agents)
      .set({ adapterConfig: materialized1.adapterConfig })
      .where(eq(agents.id, agentId))
      .returning();

    // Turn 1 primes the managed instruction bundle cache.
    const ctx1 = await buildNativeRuntimeContext({
      db,
      agent: agentRow!,
      runId: run1Id,
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });
    expect(ctx1.instructions.entryPath).toBe("AGENTS.md");

    // Turn 2 with unchanged instructions (even after a heartbeat status update on `agents`) does 0 DB queries.
    await db.update(agents).set({ status: "running", updatedAt: new Date() }).where(eq(agents.id, agentId));
    const beforeTurn2Instr = meter.read();
    meter.startLog();
    const ctx2 = await buildNativeRuntimeContext({
      db,
      agent: agentRow!,
      runId: run2Id,
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });
    const afterTurn2Instr = meter.read();
    const instrQueriesTurn2 = meter.stopLog();
    expect(ctx2.instructions.bundle.digest).toBe(ctx1.instructions.bundle.digest);
    expect(instrQueriesTurn2).toHaveLength(0);
    expect(afterTurn2Instr.waits - beforeTurn2Instr.waits).toBe(0);

    // Generation guard: capture generation BEFORE a new revision commits, then attempt to cache
    // stale v1 bytes AFTER the revision commits. The stale cache fill must be rejected!
    const staleGenBeforeSave = readManagedAgentInstructionCacheGeneration(db);
    const editorUserId = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({
      id: editorUserId,
      name: "Instruction Editor",
      email: `${editorUserId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: editorUserId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: editorUserId,
      permissionKey: "agents:configure",
      scope: { agentIds: [agentId] },
    });
    const revisions = agentInstructionRevisionService(db);
    const editorActor = { type: "board" as const, userId: editorUserId, source: "session" as const };
    const head1 = (await revisions.readCurrent({ companyId, agentId }, editorActor))!;
    await revisions.commit(
      {
        companyId,
        agentId,
        entryFile: "AGENTS.md",
        content: "# Warm Agent Instructions v2\n",
        baseRevisionId: head1.revision.id,
        source: "api",
      },
      editorActor,
    );

    const cacheKey = `${home}:${companyId}:${agentId}:export`;
    const configKey = sha256(JSON.stringify(agentRow!.adapterConfig ?? null));
    rememberManagedAgentInstructionBundle(
      db,
      cacheKey,
      {
        configKey,
        entryPath: "AGENTS.md",
        bundle: ctx1.instructions.bundle,
        files: [{ path: "AGENTS.md", content: Buffer.from("# Warm Agent Instructions v1\n"), mode: 0o444 }],
      },
      staleGenBeforeSave,
    );
    expect(managedAgentInstructionBundleMap(db).get(cacheKey)).toBeUndefined();

    const ctx3 = await buildNativeRuntimeContext({
      db,
      agent: agentRow!,
      runId: run2Id,
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });
    expect(ctx3.instructions.bundle.digest).not.toBe(ctx1.instructions.bundle.digest);

    // Mid-commit race regression on durable storage (`agent_file_roots` head already
    // exists from v2, so concurrent readers read the committed v2 durable head without
    // waiting on the writer's `agents FOR UPDATE` lock): pause `fakeRemoteStorage.putFile`
    // inside `persistDurableAgentFiles` AFTER pre-commit `invalidateAgentFileProjection`
    // has run, execute a concurrent `buildNativeRuntimeContext` read (which caches v2),
    // then let `revisions.commit` commit v3 on `fileStorageDb` and verify post-commit
    // invalidation serves v3 on the next read!
    expect(await db.select().from(agentFileRoots).where(eq(agentFileRoots.agentId, agentId))).toHaveLength(1);
    const head2 = (await revisions.readCurrent({ companyId, agentId }, editorActor))!;
    let enteredMidCommit!: () => void;
    let releaseMidCommit!: () => void;
    let midCommitIntercepted = false;
    const midCommitReached = new Promise<void>((r) => {
      enteredMidCommit = r;
    });
    const midCommitGate = new Promise<void>((r) => {
      releaseMidCommit = r;
    });
    const realPutFile = fakeRemoteStorage.putFile.bind(fakeRemoteStorage);
    const putFileSpy = vi.spyOn(fakeRemoteStorage, "putFile").mockImplementationOnce(async (...args) => {
      midCommitIntercepted = true;
      enteredMidCommit();
      await midCommitGate;
      return realPutFile(...args);
    });
    try {
      const pendingCommitV3 = revisions.commit(
        {
          companyId,
          agentId,
          entryFile: "AGENTS.md",
          content: "# Warm Agent Instructions v3\n",
          baseRevisionId: head2.revision.id,
          source: "api",
        },
        editorActor,
      );
      await midCommitReached;
      const midCommitCtx = await buildNativeRuntimeContext({
        db,
        agent: agentRow!,
        runId: run2Id,
        runtimeConfig: {},
        runtimeSkillEntries: [],
        appTools: "disabled",
      });
      expect(midCommitIntercepted).toBe(true);
      expect(midCommitCtx.instructions.bundle.digest).toBe(ctx3.instructions.bundle.digest);
      releaseMidCommit();
      await pendingCommitV3;
    } finally {
      releaseMidCommit();
      putFileSpy.mockRestore();
    }

    const ctx4 = await buildNativeRuntimeContext({
      db,
      agent: agentRow!,
      runId: run2Id,
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });
    expect(ctx4.instructions.bundle.digest).not.toBe(ctx3.instructions.bundle.digest);

    // Stage a runtime skill on remote S3-like storage on Turn 1, then verify Turn 2 does 0 DB queries 10m later.
    const skillBundle = await materializeAsset([
      { path: "SKILL.md", content: Buffer.from("# Fast Skill\n"), mode: 0o444 },
    ]);
    const ctxWithSkill = {
      ...ctx4,
      skills: [{ key: "fast-skill", runtimeName: "fast-skill", versionId: null, bundle: skillBundle }],
    };
    ctxWithSkill.aggregateDigest = canonicalNativeRuntimeContextDigest(ctxWithSkill);

    const makeExec = (rId: string) =>
      buildNativeExecutionInput({
        companyId,
        agentId,
        runId: rId,
        issue: { id: issueId, identifier: "SC-1", title: "Skill task", description: null, workMode: "standard" },
        taskPrompt: "Run skill",
        workspace: { id: rId, cwd: home, repoUrl: null, repoRef: null, branchName: null },
        normalizedSessionId: randomUUID(),
        provider: "codex",
        model: "gpt-5.4",
        runtimeContext: ctxWithSkill,
        completionContract: {
          id: randomUUID(),
          sha256: `sha256:${"a".repeat(64)}`,
          schemaVersion: "paperclip.completion-contract.v1",
          contract: buildNativeCompletionContract({ title: "Skill task", description: null }),
        },
      });

    const staged1 = await stageNativeRuntimeSkillAssets(
      db,
      { companyId, agentId, runId: run1Id, issueId, execution: makeExec(run1Id) },
      fakeRemoteStorage as never,
    );
    expect(staged1?.receipt.assets).toHaveLength(1);

    const realNow = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(realNow + 10 * 60_000);
    try {
      const beforeStage2 = meter.read();
      meter.startLog();
      const exec2 = makeExec(run2Id);
      const staged2 = await stageNativeRuntimeSkillAssets(
        db,
        {
          companyId,
          agentId,
          runId: run2Id,
          issueId,
          execution: exec2,
          skipPreBindDbCheckOnFullCacheHit: true,
        } as never,
        fakeRemoteStorage as never,
      );
      const afterStage2 = meter.read();
      const stage2Logs = meter.stopLog();
      expect(staged2?.receipt.assets).toHaveLength(1);
      expect(stage2Logs).toHaveLength(0);
      expect(afterStage2.waits - beforeStage2.waits).toBe(0);

      // bindStagedNativeRuntimeSkillAssets still locks & enforces snapshot durability!
      await db.update(companySkillRepositorySnapshots)
        .set({ storage: null })
        .where(eq(companySkillRepositorySnapshots.id, staged2!.receipt.assets[0]!.packageSnapshotId));
      await expect(
        db.transaction((tx) =>
          bindStagedNativeRuntimeSkillAssets(tx as unknown as Db, {
            companyId,
            agentId,
            runId: run2Id,
            issueId,
            execution: exec2,
            staged: staged2,
          }),
        ),
      ).rejects.toThrow("runtime_skill_package_not_durable");
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});

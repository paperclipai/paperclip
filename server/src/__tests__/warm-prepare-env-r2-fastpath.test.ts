import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  assets,
  authUsers,
  builtInManagedResources,
  companies,
  companyMemberships,
  companySecrets,
  connectionGrants,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentAccessMembers,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
  projects,
  projectWorkspaces,
  teamMembers,
  teams,
  toolConnectionInstalls,
  type Db,
} from "@paperclipai/db";
import type { AiConnectionBinding } from "@paperclipai/shared";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import { retiredReusableLeasePredecessors } from "../services/environment-lease-handoff.js";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import { environmentService } from "../services/environments.js";
import { readImplicitManagedRootSnapshotKey } from "../services/native-runtime/runtime-instruction-cache.js";
import { preEncryptOutputSecretRedactionsForContext } from "../services/heartbeat/runtime-execution.js";
import { prepareHeartbeatTaskContext } from "../services/heartbeat/task-context.js";
import { loadWarmAttemptWave1Sidecar } from "../services/heartbeat/warm-attempt-sidecar.js";
import { startWarmPrepareSpeculation } from "../services/heartbeat/warm-prepare-speculation.js";
import {
  WarmTurnPrepareCache,
  type WarmTurnExecutionConfigurationSnapshot,
  type WarmTurnPrepareRevisionFingerprint,
} from "../services/heartbeat/warm-turn-prepare-cache.js";
import { buildNativeRuntimeContext } from "../services/native-runtime/index.js";
import { createRunOutputSecretStore } from "../services/run-secret-redaction.js";
import { secretService } from "../services/secrets.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

async function makeTreeWritable(target: string): Promise<void> {
  const st = await lstat(target).catch(() => null);
  if (!st || st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    await chmod(target, 0o700).catch(() => undefined);
    const children = await readdir(target).catch(() => []);
    await Promise.all(children.map((child) => makeTreeWritable(path.join(target, child))));
  } else {
    await chmod(target, 0o600).catch(() => undefined);
  }
}

function makeFingerprint(): WarmTurnPrepareRevisionFingerprint {
  return {
    agentConfigDigest: "a",
    agentConfigRev: "1",
    skillsRev: "1",
    skillPoliciesRev: "1",
    skillSourcesRev: "1",
    projectAccessRev: "1",
    secretsRev: "1",
    toolConnectionsRev: "1",
    connectionGrantsRev: "1",
    connectionGrantAccessRev: "1",
    toolProfileBindingsRev: "1",
    toolAuthPoliciesRev: "1",
    toolMcpSkillsRev: "1",
    companyMembershipsRev: "1",
    chatEndpointsRev: "1",
    instructionHeadRev: "1",
    instanceSettingsRev: "1",
    issueConfigRev: "1",
    observabilityRev: "1",
    mcpAppViewsRev: "1",
    environmentRev: "1",
    pluginSettingsRev: "1",
  };
}

function makeSnapshot(): WarmTurnExecutionConfigurationSnapshot {
  return {
    mergedConfig: {},
    configSnapshot: {} as WarmTurnExecutionConfigurationSnapshot["configSnapshot"],
    runScopedMentionedSkillKeys: [],
    githubSelection: {} as WarmTurnExecutionConfigurationSnapshot["githubSelection"],
    useHostGitHub: false,
    resolvedConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-2.5-pro", env: {} },
    configuredTaskEnvironment: {},
    secretKeys: [],
    secretManifest: [],
    runtimeSkillEntries: [],
    runtimeConfig: {},
    agentIdentity: undefined,
    observabilityCache: { mode: "disabled", observability: undefined },
    connectionInstructions: null,
    connectorSkillInstructions: null,
    mcpAppContext: null,
    skillSnapshotPatch: null,
    resolvedSkillVersions: null,
    shadowedSkills: [],
    identityRedactorValues: [],
    hasAiBinding: true,
  };
}

describe("startWarmPrepareSpeculation remote target derivation", () => {
  it("derives isRemoteTarget=true from plugin environment driver or non-local environment ID and binds runId", async () => {
    const cache = new WarmTurnPrepareCache();
    const key = { companyId: "co-remote", agentId: "ag-remote", issueId: "is-remote" };
    const snapshot = makeSnapshot();
    cache.set(key, "digest-remote", makeFingerprint(), snapshot);
    vi.spyOn(cache, "getValidatedDetailed").mockResolvedValue({
      hit: true,
      snapshot,
      entryVersion: 1,
    });

    const aiBinding: AiConnectionBinding = {
      mode: "delegated",
      connectionId: "conn-1",
      grantId: "grant-1",
      provider: "google",
      method: "api_key",
    };
    const observedCalls: Array<{ isRemoteTarget?: boolean; runId?: string | null }> = [];
    const fakeCleanup = vi.fn(async () => undefined);
    const prepareAi = vi.fn(async (_db: Db, input: { isRemoteTarget?: boolean; runId?: string | null }) => {
      observedCalls.push({ isRemoteTarget: input.isRemoteTarget, runId: input.runId });
      return {
        preparedForRemoteTarget: Boolean(input.isRemoteTarget),
        boundRunId: input.runId ?? undefined,
        cleanup: fakeCleanup,
      } as unknown as Awaited<ReturnType<typeof prepareManagedAiRuntime>>;
    });

    const specFromDriver = startWarmPrepareSpeculation({
      db: {} as Db,
      warmCache: cache,
      key,
      inputDigest: "digest-remote",
      wakeCommentIds: [],
      selectedEnvironmentId: "env-plugin-1",
      selectedEnvironmentForConfig: { driver: "plugin" },
      storedSkillVersions: null,
      savedShadowedSkills: [],
      runId: "run-warm-2",
      companyId: key.companyId,
      agentId: key.agentId,
      issueId: key.issueId,
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      aiBinding,
      pluginWorkerManager: undefined,
      unsupportedObservability: "unsupported_harness",
      time: async (_phase, work) => work(),
      prepareAiRuntime: prepareAi as unknown as typeof prepareManagedAiRuntime,
    });
    const consumed1 = await specFromDriver!.consume();
    const ai1 = await consumed1.aiRuntimePromise!;
    specFromDriver!.transferAiRuntimeOwnership();
    expect(observedCalls[0]).toEqual({ isRemoteTarget: true, runId: "run-warm-2" });
    expect(ai1.preparedForRemoteTarget).toBe(true);
    expect(ai1.boundRunId).toBe("run-warm-2");

    const specFromEnvIds = startWarmPrepareSpeculation({
      db: {} as Db,
      warmCache: cache,
      key,
      inputDigest: "digest-remote",
      wakeCommentIds: [],
      selectedEnvironmentId: "env-plugin-1",
      localEnvironmentId: "env-local-1",
      storedSkillVersions: null,
      savedShadowedSkills: [],
      runId: "run-warm-3",
      companyId: key.companyId,
      agentId: key.agentId,
      issueId: key.issueId,
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      aiBinding,
      pluginWorkerManager: undefined,
      unsupportedObservability: "unsupported_harness",
      time: async (_phase, work) => work(),
      prepareAiRuntime: prepareAi as unknown as typeof prepareManagedAiRuntime,
    });
    const consumed2 = await specFromEnvIds!.consume();
    const ai2 = await consumed2.aiRuntimePromise!;
    specFromEnvIds!.transferAiRuntimeOwnership();
    expect(observedCalls[1]).toEqual({ isRemoteTarget: true, runId: "run-warm-3" });
    expect(ai2.preparedForRemoteTarget).toBe(true);
    expect(ai2.boundRunId).toBe("run-warm-3");
    expect(fakeCleanup).not.toHaveBeenCalled();
  });
});

const pgSupport = await getEmbeddedPostgresTestSupport();
const describePg = pgSupport.supported ? describe : describe.skip;

describePg("Round-2 warm prepare + environment + controller fastpaths (embedded postgres + statement meter)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let tempHome = "";
  const extraDirs: string[] = [];

  beforeAll(async () => {
    tempHome = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-warm-r2-fastpath-")));
    vi.stubEnv("PAPERCLIP_HOME", tempHome);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", `warm-r2-${randomUUID().slice(0, 8)}`);
    database = await startEmbeddedPostgresTestDatabase("paperclip-warm-r2-fastpath-");
    db = createDb(database.connectionString);
    meter = meterDatabaseStatements(db, database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await Promise.all(
      extraDirs.splice(0).map(async (dir) => {
        await makeTreeWritable(dir);
        await rm(dir, { recursive: true, force: true });
      }),
    );
  });

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (tempHome) {
      await makeTreeWritable(tempHome);
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it("collapses warm prepareManagedAiRuntime from >=8 DB queries to 1 single FOR SHARE check and invalidates immediately on secret rotation", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = `user-ai-${randomUUID().slice(0, 8)}`;
    const cwd = path.join(tempHome, `project-${companyId.slice(0, 8)}`);
    await mkdir(cwd, { recursive: true });
    extraDirs.push(cwd);

    await db.insert(companies).values({
      id: companyId,
      name: "AI Warm Cache Co",
      issuePrefix: `AW${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "AI Worker",
      adapterType: "paperclip_runner",
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalId: userId,
      principalType: "user",
      status: "active",
      membershipRole: "owner",
    });

    const aiSvc = aiConnectionService(db);
    const saved = await aiSvc.save(
      companyId,
      userId,
      {
        provider: "google",
        method: "api_key",
        ownership: "personal",
        name: "Google Bench Key",
        apiKey: "gemini-key-v1",
        agentIds: [],
        allAgents: true,
      },
      "gemini-key-v1",
    );

    const binding: AiConnectionBinding = {
      provider: "google",
      method: "api_key",
      mode: "delegated",
      connectionId: saved.connectionId,
      grantId: saved.grantId,
    };

    // Cold Turn 1 populates the cache.
    const coldBefore = meter.read();
    const runtime1 = await prepareManagedAiRuntime(db, {
      companyId,
      agentId,
      responsibleUserId: userId,
      adapterType: "paperclip_runner",
      binding,
      runId: randomUUID(),
      isRemoteTarget: true,
      config: { cwd, provider: "acpx", acpxAgent: "antigravity", model: "gemini-2.5-pro" },
    });
    const coldAfter = meter.read();
    await runtime1.cleanup();
    expect(runtime1.config.env.GEMINI_API_KEY).toBe("gemini-key-v1");
    expect(runtime1.preparedForRemoteTarget).toBe(true);
    expect(coldAfter.statements - coldBefore.statements).toBeGreaterThanOrEqual(8);

    // Warm Turn 2 verifies via 1 single FOR SHARE SQL statement (1 DB wait).
    meter.startLog();
    const warmBefore = meter.read();
    const runtime2 = await prepareManagedAiRuntime(db, {
      companyId,
      agentId,
      responsibleUserId: userId,
      adapterType: "paperclip_runner",
      binding,
      runId: randomUUID(),
      isRemoteTarget: true,
      config: { cwd, provider: "acpx", acpxAgent: "antigravity", model: "gemini-2.5-pro" },
    });
    const warmAfter = meter.read();
    const warmLogs = meter.stopLog();
    await runtime2.cleanup();

    expect(runtime2.config.env.GEMINI_API_KEY).toBe("gemini-key-v1");
    expect(warmAfter.statements - warmBefore.statements).toBe(1);
    expect(warmAfter.waits - warmBefore.waits).toBe(1);
    expect(warmLogs[0]?.sql).toMatch(/FOR SHARE OF cs/i);

    // Secret rotation must immediately invalidate the cache and serve v2.
    const [secretRow] = await db
      .select({ id: companySecrets.id })
      .from(companySecrets)
      .where(eq(companySecrets.companyId, companyId));
    await secretService(db).rotate(secretRow!.id, { value: "gemini-key-v2" }, { userId });

    const runtime3 = await prepareManagedAiRuntime(db, {
      companyId,
      agentId,
      responsibleUserId: userId,
      adapterType: "paperclip_runner",
      binding,
      runId: randomUUID(),
      isRemoteTarget: true,
      config: { cwd, provider: "acpx", acpxAgent: "antigravity", model: "gemini-2.5-pro" },
    });
    await runtime3.cleanup();
    expect(runtime3.config.env.GEMINI_API_KEY).toBe("gemini-key-v2");
  });

  it("rotates an attached warm plugin-task lease in 1 single atomic CTE wait without BEGIN/COMMIT and fails closed on pending_cleanup", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const workspaceId = randomUUID();
    const environmentId = randomUUID();
    const issueId = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const run3Id = randomUUID();
    const pluginId = randomUUID();
    const provider = "plugin:paperclip-cloud.agent-computer:tasks";
    const taskId = `uk-task-${randomUUID().slice(0, 8)}`;
    const fingerprint = "fp-warm-plugin-1";
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Fast Lease CTE Co",
      issuePrefix: `FL${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Lease Agent",
      adapterType: "paperclip_runner",
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Lease Project",
      status: "in_progress",
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Lease WS",
      status: "active",
      providerType: "plugin",
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Plugin Computer Env",
      driver: "plugin",
      status: "active",
      config: { pluginKey: "paperclip-cloud.agent-computer", driverKey: "tasks" },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      executionWorkspaceId: workspaceId,
      title: "Warm Lease Rotation Issue",
      status: "in_progress",
      priority: "medium",
    });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, status: "succeeded", createdAt: now, updatedAt: now },
      { id: run2Id, companyId, agentId, status: "running", createdAt: now, updatedAt: now },
      { id: run3Id, companyId, agentId, status: "running", createdAt: now, updatedAt: now },
    ]);

    const envSvc = environmentService(db);
    const lease1 = await envSvc.acquireLease({
      companyId,
      environmentId,
      executionWorkspaceId: workspaceId,
      issueId,
      heartbeatRunId: run1Id,
      leasePolicy: "reuse_by_environment",
      provider,
      providerLeaseId: taskId,
      metadata: {
        driver: "plugin",
        pluginId,
        pluginKey: "paperclip-cloud.agent-computer",
        driverKey: "tasks",
        agentId,
        runnerTaskLease: true,
        runnerTaskFingerprint: fingerprint,
        workspaceProvider: { pluginId, projectId, executionWorkspaceId: workspaceId },
      },
    });
    await envSvc.releaseLease(lease1.id, "retained");

    meter.startLog();
    const beforeRotate = meter.read();
    const lease2 = await envSvc.tryFastRotateAttachedPluginTaskLease({
      companyId,
      environmentId,
      executionWorkspaceId: workspaceId,
      issueId,
      heartbeatRunId: run2Id,
      agentId,
      pluginId,
      driverKey: "tasks",
      provider,
      expectedProviderLeaseId: taskId,
      expectedFingerprint: fingerprint,
      checkSessionHandoff: false,
      overlayMetadata: {
        driver: "plugin",
        pluginId,
        pluginKey: "paperclip-cloud.agent-computer",
        driverKey: "tasks",
        agentId,
        runnerTaskLease: true,
        runnerTaskFingerprint: fingerprint,
      },
    });
    const afterRotate = meter.read();
    const rotateLogs = meter.stopLog();

    expect(lease2).not.toBeNull();
    expect(afterRotate.statements - beforeRotate.statements).toBe(1);
    expect(afterRotate.waits - beforeRotate.waits).toBe(1);
    expect(afterRotate.transactions - beforeRotate.transactions).toBe(0);
    expect(rotateLogs.some((entry) => /^\s*(begin|commit)\b/i.test(entry.sql))).toBe(false);
    expect(lease2!.status).toBe("active");
    expect(lease2!.metadata?.runnerTaskReused).toBe(true);
    expect(lease2!.metadata?.runnerTaskPreviousLeaseId).toBe(lease1.id);
    expect(lease2!.metadata?.workspaceProvider).toEqual({
      pluginId,
      projectId,
      executionWorkspaceId: workspaceId,
    });

    // Verify reusableLeasePredecessor / reusableLeaseSuccessor chain passes strict handoff verifier.
    const retired1 = await envSvc.getLeaseById(lease1.id);
    expect(retired1?.status).toBe("expired");
    expect(retired1?.cleanupStatus).toBe("success");
    const verifiedChain = retiredReusableLeasePredecessors(lease2!, [retired1!]);
    expect(verifiedChain?.map((l) => l.id)).toEqual([lease1.id]);

    // Fail closed (returns null without modifying rows) when a pending_cleanup sibling exists.
    await envSvc.releaseLease(lease2!.id, "retained");
    await db.insert(environmentLeases).values({
      companyId,
      environmentId,
      executionWorkspaceId: workspaceId,
      issueId,
      heartbeatRunId: run1Id,
      status: "pending_cleanup",
      leasePolicy: "reuse_by_environment",
      provider,
      providerLeaseId: `other-${taskId}`,
      metadata: { agentId, driverKey: "tasks", pluginId },
    });
    const blocked = await envSvc.tryFastRotateAttachedPluginTaskLease({
      companyId,
      environmentId,
      executionWorkspaceId: workspaceId,
      issueId,
      heartbeatRunId: run3Id,
      agentId,
      pluginId,
      driverKey: "tasks",
      provider,
      expectedProviderLeaseId: taskId,
      expectedFingerprint: fingerprint,
      checkSessionHandoff: false,
      overlayMetadata: { agentId, driverKey: "tasks", pluginId },
    });
    expect(blocked).toBeNull();
  });

  it("caches implicit/default non-external agent instruction bundles across runs in 0 DB queries and invalidates on adapterConfig update", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Implicit Instr Cache Co",
      issuePrefix: `II${companyId.slice(0, 4).toUpperCase()}`,
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Default Instructions Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity" },
      })
      .returning();

    const ctx1 = await buildNativeRuntimeContext({
      db,
      agent: agent!,
      runId: randomUUID(),
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });

    meter.startLog();
    const ctx2 = await buildNativeRuntimeContext({
      db,
      agent: agent!,
      runId: randomUUID(),
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });
    const turn2Logs = meter.stopLog();

    expect(ctx2.instructions.bundle.digest).toBe(ctx1.instructions.bundle.digest);
    expect(
      turn2Logs.filter((entry) =>
        /\b(agent_file_roots|agent_instruction_revisions|agent_instruction_heads)\b/i.test(entry.sql),
      ),
    ).toHaveLength(0);

    // Updating agents.adapterConfig promptTemplate must synchronously evict the DB-scoped instruction cache.
    const [updatedAgent] = await db
      .update(agents)
      .set({
        adapterConfig: {
          provider: "acpx",
          acpxAgent: "antigravity",
          promptTemplate: "Updated prompt template after invalidation.",
        },
      })
      .where(eq(agents.id, agentId))
      .returning();
    const ctx3 = await buildNativeRuntimeContext({
      db,
      agent: updatedAgent!,
      runId: randomUUID(),
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });
    expect(ctx3.instructions.bundle.digest).not.toBe(ctx1.instructions.bundle.digest);
  });

  it("marks project-backed active plugin workspaces eligible for Wave 2 lock prewarm, executes non-preloaded wake attachments SQL once, and pre-encrypts output secrets in 0 DB queries", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = `u-${randomUUID().slice(0, 8)}`;
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const workspaceId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const commentId = randomUUID();
    const assetId = randomUUID();
    const now = new Date();

    await db.insert(authUsers).values({
      id: userId,
      name: "Bench User",
      email: `${userId}@paperclip.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Sidecar & Attachment Co",
      issuePrefix: `SA${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Sidecar Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
      })
      .returning();
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Plugin Backed Project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: "/tmp/primary",
      isPrimary: true,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      assigneeAgentId: agentId,
      title: "Project Plugin Task",
      status: "in_progress",
      priority: "medium",
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: issueId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Plugin WS",
      status: "active",
      providerType: "plugin",
    });
    await db
      .update(issues)
      .set({ executionWorkspaceId: workspaceId })
      .where(eq(issues.id, issueId));
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: userId,
      body: "Follow-up message",
    });
    await db.insert(assets).values({
      id: assetId,
      companyId,
      provider: "local",
      objectKey: `test/${assetId}`,
      contentType: "text/plain",
      byteSize: 12,
      sha256: "a".repeat(64),
      originalFilename: "note.txt",
      createdByUserId: userId,
    });
    await db.insert(issueAttachments).values({
      companyId,
      issueId,
      issueCommentId: commentId,
      assetId,
    });

    const context: Record<string, unknown> = {
      issueId,
      wakeReason: "issue_commented",
      wakeCommentId: commentId,
    };
    const encrypted = await preEncryptOutputSecretRedactionsForContext(context, [
      "sk-pre-encrypted-output-secret-12345",
    ]);
    expect(encrypted).toBe(true);
    expect(Array.isArray(context.paperclipOutputSecretRedactions)).toBe(true);

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        status: "running",
        contextSnapshot: context,
      })
      .returning();

    const sidecar = await loadWarmAttemptWave1Sidecar(db, {
      companyId,
      agentId,
      adapterType: "paperclip_runner",
      taskKey: issueId,
      runId,
      runResponsibleUserId: userId,
      issueId,
      wakeupRequestId: null,
      checkFailedRetry: false,
      wakeCommentIds: [commentId],
      nowMs: Date.now(),
    });
    expect(sidecar.hasCleanActiveIssueWorkspace).toBe(true);

    const outputSecrets = await createRunOutputSecretStore(db).valuesForRun(companyId, runId);
    expect(outputSecrets).toEqual(["sk-pre-encrypted-output-secret-12345"]);

    // Non-preloaded prepareHeartbeatTaskContext must execute issue_attachments SELECT only once.
    meter.startLog();
    await prepareHeartbeatTaskContext(db, {
      run: run!,
      agent: agent!,
      task: {
        issueRef: {
          id: issueId,
          identifier: "SA-1",
          title: "Project Plugin Task",
          description: null,
          status: "in_progress",
          priority: "medium",
          workMode: "default",
          conversationAgentId: null,
          projectId,
        },
        issueContext: {
          id: issueId,
          companyId,
          parentId: null,
          identifier: "SA-1",
          title: "Project Plugin Task",
          description: null,
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: agentId,
          projectId,
          projectWorkspaceId,
          executionWorkspaceId: workspaceId,
          executionWorkspacePreference: "reuse_existing",
          executionWorkspaceSettings: null,
          assigneeAdapterOverrides: null,
          workMode: "default",
          conversationAgentId: agentId,
          conversationUserId: userId,
          reviewPolicy: null,
          responsibleUserId: userId,
          createdByUserId: userId,
        } as never,
        context: { ...context },
        taskSession: null,
      },
      policy: {
        trustPreset: { kind: "standard" } as never,
        experimentalInstanceSettings: {} as never,
      },
      services: {
        issuesSvc: {
          getAncestors: async () => [],
        } as never,
        getPinnedSkillTestContext: async () => null,
      },
    });
    const taskCtxLogs = meter.stopLog();
    const attachmentQueries = taskCtxLogs.filter((entry) =>
      /\bfrom\s+"issue_attachments"/i.test(entry.sql),
    );
    expect(attachmentQueries).toHaveLength(1);
  });

  it("enforces environment_access_members and built-in company binding on preloadedEnvironment acquireForRun", async () => {
    const [companyA, companyB, allowedAgentId, excludedAgentId, restrictedEnvId, foreignManagedEnvId] =
      Array.from({ length: 6 }, () => randomUUID());
    const [runDeniedId, runForeignId, runAllowedId] = Array.from({ length: 3 }, () => randomUUID());
    const userId = `user-env-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values([
      { id: companyA, name: "Env Guard Co A", issuePrefix: `EA${companyA.slice(0, 4).toUpperCase()}` },
      { id: companyB, name: "Env Guard Co B", issuePrefix: `EB${companyB.slice(0, 4).toUpperCase()}` },
    ]);
    await db.insert(agents).values([
      { id: allowedAgentId, companyId: companyA, name: "Allowed Agent", adapterType: "process" },
      { id: excludedAgentId, companyId: companyA, name: "Excluded Agent", adapterType: "process" },
    ]);
    await db.insert(companyMemberships).values({
      companyId: companyA, principalId: userId, principalType: "user", status: "active", membershipRole: "owner",
    });
    await db.insert(heartbeatRuns).values([
      { id: runDeniedId, companyId: companyA, agentId: excludedAgentId, status: "running" },
      { id: runForeignId, companyId: companyA, agentId: allowedAgentId, status: "running" },
      { id: runAllowedId, companyId: companyA, agentId: allowedAgentId, status: "running" },
    ]);

    const envSvc = environmentService(db);
    const localEnv = await envSvc.ensureLocalEnvironment(companyA);
    await db.insert(environments).values([
      {
        id: restrictedEnvId,
        name: "Restricted Environment",
        driver: "plugin",
        status: "active",
        config: { pluginKey: "test.plugin", driverKey: "tasks" },
      },
      {
        id: foreignManagedEnvId,
        name: "Foreign Built-In Environment",
        driver: "plugin",
        status: "active",
        config: { pluginKey: "test.plugin", driverKey: "tasks" },
      },
    ]);
    await db.insert(environmentAccessMembers).values([
      { companyId: companyA, environmentId: restrictedEnvId, subjectType: "agent", subjectId: allowedAgentId },
      { companyId: companyA, environmentId: restrictedEnvId, subjectType: "user", subjectId: userId },
    ]);
    await db.insert(builtInManagedResources).values({
      companyId: companyB,
      bundleKey: "test-bundle",
      resourceKind: "environment",
      resourceKey: `env-${foreignManagedEnvId.slice(0, 8)}`,
      resourceId: foreignManagedEnvId,
      stockVersion: "1",
      stockHash: "h".repeat(64),
    });

    const orchestrator = environmentRunOrchestrator(db, {} as never);
    const restrictedPreloaded = (await envSvc.getById(restrictedEnvId))!;
    const foreignPreloaded = (await envSvc.getById(foreignManagedEnvId))!;

    await expect(
      orchestrator.acquireForRun({
        companyId: companyA, selectedEnvironmentId: restrictedEnvId, localEnvironmentId: localEnv!.id,
        preloadedEnvironment: restrictedPreloaded, adapterType: "process", adapterConfig: {},
        issueId: null, heartbeatRunId: runDeniedId, agentId: excludedAgentId, actingUserId: userId,
        persistedExecutionWorkspace: null, executionWorkspaceSettings: null,
      }),
    ).rejects.toMatchObject({ status: 403, details: { code: "environment_access_denied" } });

    await expect(
      orchestrator.acquireForRun({
        companyId: companyA, selectedEnvironmentId: foreignManagedEnvId, localEnvironmentId: localEnv!.id,
        preloadedEnvironment: foreignPreloaded, adapterType: "process", adapterConfig: {},
        issueId: null, heartbeatRunId: runForeignId, agentId: allowedAgentId, actingUserId: userId,
        persistedExecutionWorkspace: null, executionWorkspaceSettings: null,
      }),
    ).rejects.toMatchObject({ status: 403, details: { code: "environment_company_mismatch" } });

    const proof = await orchestrator.preverifyEnvironmentAccess({
      companyId: companyA, environmentId: restrictedEnvId, agentId: allowedAgentId, actingUserId: userId,
    });
    await expect(
      orchestrator.acquireForRun({
        companyId: companyA, selectedEnvironmentId: restrictedEnvId, localEnvironmentId: localEnv!.id,
        preloadedEnvironment: restrictedPreloaded, verifiedAccessProof: proof, adapterType: "process",
        adapterConfig: {}, issueId: null, heartbeatRunId: runAllowedId, agentId: allowedAgentId,
        actingUserId: userId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null,
      }),
    ).rejects.toMatchObject({
      name: "EnvironmentRunError",
      code: "lease_acquire_failed",
    });
  });

  it("revokes cached team AI credential access immediately when another replica removes team membership", async () => {
    const [companyId, agentId, teamId] = [randomUUID(), randomUUID(), randomUUID()];
    const userId = `user-team-ai-${randomUUID().slice(0, 8)}`;
    const cwd = path.join(tempHome, `team-ai-${companyId.slice(0, 8)}`);
    await mkdir(cwd, { recursive: true });
    extraDirs.push(cwd);

    await db.insert(companies).values({
      id: companyId, name: "Team AI Revoke Co", issuePrefix: `TR${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Team AI Worker", adapterType: "paperclip_runner",
    });
    await db.insert(companyMemberships).values({
      companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member",
    });
    await db.insert(teams).values({
      id: teamId, companyId, name: "Platform Team", slug: `platform-${teamId.slice(0, 8)}`,
    });
    await db.insert(teamMembers).values([
      { companyId, teamId, subjectType: "user", subjectId: userId, role: "member" },
      { companyId, teamId, subjectType: "agent", subjectId: agentId, role: "member" },
    ]);

    const saved = await aiConnectionService(db).save(
      companyId, userId,
      { provider: "google", method: "api_key", ownership: "shared", name: "Team Shared Key",
        apiKey: "team-gemini-key-v1", agentIds: [], allAgents: false },
      "team-gemini-key-v1",
    );
    await db.update(connectionGrants).set({ kind: "team", isDefault: false, subjectUserId: null, subjectTeamId: teamId })
      .where(and(eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, saved.grantId)));
    await db.insert(toolConnectionInstalls).values({
      companyId, connectionId: saved.connectionId, targetType: "team", targetId: teamId,
    });

    const binding: AiConnectionBinding = {
      provider: "google", method: "api_key", mode: "shared", connectionId: saved.connectionId, grantId: saved.grantId,
    };
    const runConfig = { cwd, provider: "acpx", acpxAgent: "antigravity", model: "gemini-2.5-pro" };
    const warm1 = await prepareManagedAiRuntime(db, {
      companyId, agentId, responsibleUserId: userId, adapterType: "paperclip_runner",
      binding, runId: randomUUID(), isRemoteTarget: true, config: runConfig,
    });
    await warm1.cleanup();
    expect(warm1.config.env.GEMINI_API_KEY).toBe("team-gemini-key-v1");

    const replicaDb = createDb(database!.connectionString);
    try {
      await replicaDb.delete(teamMembers).where(and(
        eq(teamMembers.companyId, companyId), eq(teamMembers.teamId, teamId),
        eq(teamMembers.subjectType, "user"), eq(teamMembers.subjectId, userId),
      ));
    } finally {
      await replicaDb.$client.end({ timeout: 5 });
    }

    await expect(
      prepareManagedAiRuntime(db, {
        companyId, agentId, responsibleUserId: userId, adapterType: "paperclip_runner",
        binding, runId: randomUUID(), isRemoteTarget: true, config: runConfig,
      }),
    ).rejects.toThrow();
  });

  it("ignores excluded directories (.git, node_modules, .venv) when computing implicit managed root snapshot keys", async () => {
    const agent = { id: randomUUID(), companyId: randomUUID(), name: "Implicit Root Agent", adapterConfig: {} };
    const root = resolveManagedInstructionsRoot(agent);
    await mkdir(root, { recursive: true });
    extraDirs.push(root);
    await writeFile(path.join(root, "AGENTS.md"), "# Agent Instructions\n");

    const keyBeforeIgnored = await readImplicitManagedRootSnapshotKey(agent);
    await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    await mkdir(path.join(root, ".git", "objects"), { recursive: true });
    await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/master\n");
    await writeFile(path.join(root, ".DS_Store"), "ignored");

    const keyWithIgnored = await readImplicitManagedRootSnapshotKey(agent);
    await writeFile(path.join(root, "node_modules", "pkg", "index.js"), "module.exports = 2;\n");
    await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/feature\n");
    const keyAfterMutatingIgnored = await readImplicitManagedRootSnapshotKey(agent);

    expect(keyBeforeIgnored).toMatch(/^dir:/);
    expect(keyAfterMutatingIgnored).toBe(keyWithIgnored);
  });
});

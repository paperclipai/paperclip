import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, type SQL } from "drizzle-orm";
import type { UpdateEnvironment } from "@paperclipai/shared";
import { SANDBOX_PLATFORM_PROBE_METADATA_KEY } from "../services/environment-custom-image-runtime.js";
import {
  activityLog,
  agents,
  builtInManagedResources,
  companies,
  companySecretBindings,
  companySecrets,
  createDb,
  closeRegisteredClients,
  environmentCustomImageSetupSessions,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  instanceSettings,
  issues,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { environmentService } from "../services/environments.ts";
import { attachPaperclipSessionMetadataToSessionParams, buildEffectiveRunSessionConfigMetadata, resolveTaskSessionConfigFreshness } from "../services/heartbeat/workspaces.js";
import { bootstrapExecutionPolicyFromEnv } from "../services/execution-policy-bootstrap.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { evaluateExecutionAllowlist } from "../services/execution-allowlist.js";
import { parseManagedConfigEnv } from "../services/managed-config.js";
import { applyManagedEnvironments } from "../services/managed-environments.js";

const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
if (externalTestDatabaseUrl && !new URL(externalTestDatabaseUrl).pathname.endsWith("_test")) {
  throw new Error("Environment service tests require an isolated database ending in _test");
}
const embeddedPostgresSupport = externalTestDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres environment service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("environmentService leases", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof environmentService>;

  beforeAll(async () => {
    if (externalTestDatabaseUrl) {
      db = createDb(externalTestDatabaseUrl);
      stopDb = () => closeRegisteredClients(externalTestDatabaseUrl);
    } else {
      const started = await startEmbeddedPostgresTestDatabase("environment-service");
      stopDb = started.cleanup;
      db = createDb(started.connectionString);
    }
    svc = environmentService(db);
  });

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(companySecretBindings);
    await db.delete(environmentCustomImageSetupSessions);
    await db.delete(environmentLeases);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(environments);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  async function seedEnvironment() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const environmentId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Lease Fixture",
      driver: "ssh",
      status: "active",
      config: {
        host: "fixture.example.test",
        port: 22,
        username: "fixture",
        remoteWorkspacePath: "/srv/paperclip",
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    return { companyId, agentId, environmentId, runId };
  }

  async function seedCompany(name = "Acme", issuePrefix = "PAP") {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name,
      issuePrefix,
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return companyId;
  }

  it("clears user metadata to null when no private platform proof exists", async () => {
    const created = await svc.create({ name: "User metadata clear", driver: "sandbox", status: "active", envVars: {}, config: { provider: "daytona" }, metadata: { userNote: "remove" } });
    expect((await svc.update(created.id, { metadata: null }))?.metadata).toBeNull();
  });

  it.each(["clear", "replace", "unrelated", "status", "config", "driver"] as const)(
    "handles %s saves atomically after a concurrent platform probe record", async operation => {
      const companyId = await seedCompany();
      const config = { provider: "daytona", image: `registry.example.test/runtime@sha256:${"a".repeat(64)}` };
      const staleProof = { v: 1, marker: "old" };
      const freshProof = { v: 1, marker: "new" };
      const created = await svc.create({ name: "Concurrent metadata", driver: "sandbox", status: "active", envVars: {}, config,
        metadata: { userNote: "old", _paperclipManagedArchiveToken: "old-archive-token",
          [SANDBOX_PLATFORM_PROBE_METADATA_KEY]: { [companyId]: staleProof } } });
      const patches: Record<typeof operation, UpdateEnvironment> = {
        clear: { metadata: null },
        replace: { metadata: { userNote: "replacement", [SANDBOX_PLATFORM_PROBE_METADATA_KEY]: { [companyId]: staleProof } } },
        unrelated: { description: "unrelated save" },
        status: { status: "active" },
        config: { config: { ...config, image: `registry.example.test/runtime@sha256:${"b".repeat(64)}` } },
        driver: { driver: "ssh", config: { host: "fixture.example.test", username: "fixture" } },
      };
      const delayedWriteDb = {
        update(table: typeof environments) {
          const prepared = db.update(table);
          return {
            set(values: Parameters<typeof prepared.set>[0]) {
              const statement = prepared.set(values);
              return {
                where(condition: SQL) {
                  const pending = statement.where(condition);
                  return {
                    async returning() {
                      expect(await svc.recordSandboxPlatformProbe({
                        environmentId: created.id, companyId, config, proof: freshProof,
                      })).toBe(true);
                      return pending.returning();
                    },
                  };
                },
              };
            },
          };
        },
      };
      const saved = await svc.update(created.id, patches[operation], { db: delayedWriteDb as never });
      if (operation === "config" || operation === "driver") {
        expect(saved?.metadata).not.toHaveProperty(SANDBOX_PLATFORM_PROBE_METADATA_KEY);
      } else {
        expect(saved?.metadata?.[SANDBOX_PLATFORM_PROBE_METADATA_KEY]).toEqual({ [companyId]: freshProof });
      }
      if (operation === "clear") expect(saved?.metadata).toEqual({ [SANDBOX_PLATFORM_PROBE_METADATA_KEY]: { [companyId]: freshProof } });
      else expect(saved?.metadata?.userNote).toBe(operation === "replace" ? "replacement" : "old");
      if (operation !== "unrelated") expect(saved?.metadata).not.toHaveProperty("_paperclipManagedArchiveToken");
    },
  );

  it.each(["expired", "retained"] as const)("keeps cleanup completion fenced and atomic for %s leases", async status => {
    const { companyId, environmentId, runId } = await seedEnvironment();
    const attemptId = randomUUID();
    const lease = await svc.acquireLease({ companyId, environmentId, heartbeatRunId: runId,
      provider: "fake", leasePolicy: "reuse_by_environment" });
    await db.update(environmentLeases).set({ status: "pending_cleanup", cleanupStatus: "failed",
      metadata: { pendingCleanupAttemptId: attemptId, pendingCleanupInFlight: true,
        pendingCleanupLeaseExpiresAtMs: Date.now() + 60_000, userNote: "preserve" },
    }).where(eq(environmentLeases.id, lease.id));
    expect(await svc.releaseLease(lease.id, status, { expectedPendingCleanupAttemptId: randomUUID(),
      cleanupStatus: "success" })).toBeNull();
    expect(await svc.getLeaseById(lease.id)).toMatchObject({ status: "pending_cleanup", cleanupStatus: "failed",
      metadata: { pendingCleanupInFlight: true, pendingCleanupAttemptId: attemptId } });
    expect(await svc.releaseLease(lease.id, "pending_cleanup", { expectedPendingCleanupAttemptId: attemptId,
      cleanupStatus: "failed" })).toMatchObject({ metadata: { pendingCleanupInFlight: true } });
    expect(await svc.releaseLease(lease.id, status, { expectedPendingCleanupAttemptId: attemptId,
      cleanupStatus: "success" })).toMatchObject({ status, cleanupStatus: "success", metadata: {
      pendingCleanupAttemptId: attemptId, pendingCleanupInFlight: false, pendingCleanupLeaseExpiresAtMs: 0,
      userNote: "preserve",
    } });
  });

  it.each(["", " ", "\t\n"])("does not query for a blank lease id %j", async (id) => {
    const select = vi.spyOn(db, "select");
    try {
      await expect(svc.getLeaseById(id)).resolves.toBeNull();
      expect(select).not.toHaveBeenCalled();
    } finally {
      select.mockRestore();
    }
  });

  it("returns null for an unknown non-blank lease id", async () => {
    await expect(svc.getLeaseById(randomUUID())).resolves.toBeNull();
  });

  it("acquires and releases a lease for a run", async () => {
    const { companyId, environmentId, runId } = await seedEnvironment();

    const lease = await svc.acquireLease({
      companyId,
      environmentId,
      heartbeatRunId: runId,
      metadata: { driver: "local" },
    });

    expect(lease.status).toBe("active");
    expect(lease.heartbeatRunId).toBe(runId);

    const released = await svc.releaseLease(lease.id);

    expect(released?.status).toBe("released");
    expect(released?.releasedAt).not.toBeNull();
  });

  it("releases all active leases for a run without touching unrelated rows", async () => {
    const { companyId, agentId, environmentId, runId } = await seedEnvironment();
    const otherRunId = randomUUID();

    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const targetLease = await svc.acquireLease({
      companyId,
      environmentId,
      heartbeatRunId: runId,
    });
    const otherLease = await svc.acquireLease({
      companyId,
      environmentId,
      heartbeatRunId: otherRunId,
    });

    const released = await svc.releaseLeasesForRun(runId);

    expect(released.map((lease) => lease.id)).toEqual([targetLease.id]);

    const stillActive = await svc.listLeases(environmentId, { status: "active" });
    expect(stillActive.map((lease) => lease.id)).toEqual([otherLease.id]);
  });

  it("aggregates delete blast radius counts into static and active tiers", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const environmentId = randomUUID();
    const otherEnvironmentId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const secretId = randomUUID();
    const otherSecretId = randomUUID();
    const now = new Date();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Acme",
        status: "active",
        issuePrefix: "ACM",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherCompanyId,
        name: "Other Co",
        status: "active",
        issuePrefix: "OTH",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(environments).values([
      {
        id: environmentId,
        name: "Shared SSH",
        driver: "ssh",
        status: "active",
        config: {
          host: "fixture.example.test",
          port: 22,
          username: "fixture",
          remoteWorkspacePath: "/srv/paperclip",
        },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherEnvironmentId,
        name: "Other SSH",
        driver: "ssh",
        status: "active",
        config: {
          host: "other.example.test",
          port: 22,
          username: "fixture",
          remoteWorkspacePath: "/srv/paperclip",
        },
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(instanceSettings).values({
      singletonKey: "default",
      defaultEnvironmentId: environmentId,
      general: {},
      experimental: {},
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(agents).values([
      {
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        defaultEnvironmentId: environmentId,
        permissions: {},
        createdAt: now,
        updatedAt: now,
      },
      {
        companyId,
        name: "OtherCoder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        defaultEnvironmentId: otherEnvironmentId,
        permissions: {},
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Project",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        environmentId,
      },
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Issue",
      status: "todo",
      priority: "medium",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        environmentId,
      },
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Workspace",
      status: "active",
      providerType: "git_worktree",
      metadata: {
        config: {
          environmentId,
        },
      },
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companySecrets).values([
      {
        id: secretId,
        companyId,
        key: "env-secret",
        name: "Env Secret",
        provider: "local_encrypted",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherSecretId,
        companyId: otherCompanyId,
        key: "other-env-secret",
        name: "Other Env Secret",
        provider: "local_encrypted",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(companySecretBindings).values([
      {
        companyId,
        secretId,
        targetType: "environment",
        targetId: environmentId,
        configPath: "env.OPENAI_API_KEY",
        createdAt: now,
        updatedAt: now,
      },
      {
        companyId: otherCompanyId,
        secretId: otherSecretId,
        targetType: "environment",
        targetId: environmentId,
        configPath: "env.ANTHROPIC_API_KEY",
        createdAt: now,
        updatedAt: now,
      },
      {
        companyId,
        secretId,
        targetType: "agent",
        targetId: "agent-1",
        configPath: "env.OPENAI_API_KEY",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await svc.acquireLease({
      companyId,
      environmentId,
    });
    const releasedLease = await svc.acquireLease({
      companyId,
      environmentId,
    });
    await svc.releaseLease(releasedLease.id);
    await db.insert(environmentCustomImageSetupSessions).values([
      {
        environmentId,
        provider: "fake-plugin",
        status: "waiting_for_user",
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const impact = await svc.getDeleteBlastRadius(environmentId);

    expect(impact).toEqual({
      environmentId,
      canDelete: false,
      deleteBlockedReasons: ["instance_default"],
      pendingCleanupLeaseCount: 0,
      reusableSandboxLeaseCount: 0,
      reusableSandboxLeaseHolders: [],
      staticReferences: {
        isManagedLocal: false,
        isInstanceDefault: true,
        agentDefaultCount: 1,
        executionWorkspaceSelectionCount: 1,
        issueSelectionCount: 1,
        projectSelectionCount: 1,
        secretBindingCount: 2,
      },
      activeRuntimeUse: {
        activeLeaseCount: 1,
        activeCustomImageSetupSessionCount: 1,
        hasActiveRuntimeUse: true,
      },
    });
  });

  it("guards removeIfDeletable with atomic local/default predicates", async () => {
    const localEnvId = randomUUID();
    const defaultEnvId = randomUUID();
    const deletableEnvId = randomUUID();
    const now = new Date();

    await db.insert(environments).values([
      {
        id: localEnvId,
        name: "Local Guard",
        driver: "local",
        status: "active",
        config: {},
        createdAt: now,
        updatedAt: now,
      },
      {
        id: defaultEnvId,
        name: "Default SSH Guard",
        driver: "ssh",
        status: "active",
        config: {
          host: "default.example.test",
          port: 22,
          username: "fixture",
          remoteWorkspacePath: "/srv/paperclip",
        },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: deletableEnvId,
        name: "Deletable SSH Guard",
        driver: "ssh",
        status: "active",
        config: {
          host: "delete.example.test",
          port: 22,
          username: "fixture",
          remoteWorkspacePath: "/srv/paperclip",
        },
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(instanceSettings).values({
      singletonKey: "default",
      defaultEnvironmentId: defaultEnvId,
      general: {},
      experimental: {},
      createdAt: now,
      updatedAt: now,
    });

    const removedLocal = await svc.removeIfDeletable(localEnvId);
    const localRows = await db.select().from(environments).where(eq(environments.id, localEnvId));

    expect(removedLocal).toBeNull();
    expect(localRows).toHaveLength(1);
    expect(localRows[0]?.driver).toBe("local");

    const removedDefault = await svc.removeIfDeletable(defaultEnvId);
    const defaultRows = await db.select().from(environments).where(eq(environments.id, defaultEnvId));

    expect(removedDefault).toBeNull();
    expect(defaultRows).toHaveLength(1);

    const removedDeletable = await svc.removeIfDeletable(deletableEnvId);
    const deletedRows = await db.select().from(environments).where(eq(environments.id, deletableEnvId));

    expect(removedDeletable?.id).toBe(deletableEnvId);
    expect(deletedRows).toHaveLength(0);
  });

  it("blocks delete while a pending_cleanup lease still holds the sandbox reference", async () => {
    const companyId = randomUUID();
    const environmentId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Pending Cleanup Guard",
      driver: "ssh",
      status: "active",
      config: {
        host: "pending.example.test",
        port: 22,
        username: "fixture",
        remoteWorkspacePath: "/srv/paperclip",
      },
      createdAt: now,
      updatedAt: now,
    });
    await svc.insertPendingCleanupLease({
      companyId,
      environmentId,
      provider: "fake-plugin",
      providerLeaseId: "sandbox-1",
      failureReason: "teardown_failed",
    });

    const impact = await svc.getDeleteBlastRadius(environmentId);
    expect(impact?.canDelete).toBe(false);
    expect(impact?.deleteBlockedReasons).toContain("pending_sandbox_cleanup");
    expect(impact?.pendingCleanupLeaseCount).toBe(1);
    expect(await svc.hasUnresolvedPendingCleanupLeases(environmentId)).toBe(true);

    const removed = await svc.removeIfDeletable(environmentId);
    const rows = await db.select().from(environments).where(eq(environments.id, environmentId));
    expect(removed).toBeNull();
    expect(rows).toHaveLength(1);
  });

  it("atomically blocks delete while a reusable sandbox lease is still live", async () => {
    const companyId = randomUUID();
    const environmentId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Reusable Sandbox Guard",
      driver: "sandbox",
      status: "active",
      config: {
        provider: "fake",
        image: "ubuntu:24.04",
        reuseLease: true,
      },
      createdAt: now,
      updatedAt: now,
    });
    const projectId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Project",
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      identifier: "ACME-7",
      title: "Reusable lease holder",
      status: "todo",
      priority: "medium",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "ACME-7-reusable-lease-holder",
      status: "active",
      providerType: "git_worktree",
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });
    const lease = await svc.acquireLease({
      companyId,
      environmentId,
      executionWorkspaceId: workspaceId,
      issueId,
      leasePolicy: "reuse_by_environment",
      provider: "fake",
      providerLeaseId: "sandbox-reusable-1",
      metadata: {
        driver: "sandbox",
        provider: "fake",
        image: "ubuntu:24.04",
        reuseLease: true,
      },
    });

    const activeImpact = await svc.getDeleteBlastRadius(environmentId);
    expect(activeImpact?.canDelete).toBe(false);
    expect(activeImpact?.deleteBlockedReasons).toContain("reusable_sandbox_lease");
    expect(activeImpact?.reusableSandboxLeaseCount).toBe(1);
    expect(activeImpact?.reusableSandboxLeaseHolders).toEqual([
      {
        leaseId: lease.id,
        leasePolicy: "reuse_by_environment",
        executionWorkspaceId: workspaceId,
        executionWorkspaceName: "ACME-7-reusable-lease-holder",
        issueId,
        issueIdentifier: "ACME-7",
        issueTitle: "Reusable lease holder",
      },
    ]);
    expect(await svc.removeIfDeletable(environmentId)).toBeNull();

    // A released reusable lease still owns a provider sandbox that may be
    // resumed, so it must remain protected until scoped cleanup destroys it.
    await svc.releaseLease(lease.id, "released");
    const releasedImpact = await svc.getDeleteBlastRadius(environmentId);
    expect(releasedImpact?.canDelete).toBe(false);
    expect(releasedImpact?.reusableSandboxLeaseCount).toBe(1);
    expect(await svc.removeIfDeletable(environmentId)).toBeNull();

    // A failed run can release its reusable sandbox successfully without
    // destroying it. The provider handle still needs environment-scoped cleanup.
    await svc.releaseLease(lease.id, "failed", {
      failureReason: "adapter_or_run_failure",
      cleanupStatus: "success",
    });
    const failedImpact = await svc.getDeleteBlastRadius(environmentId);
    expect.soft(failedImpact?.canDelete).toBe(false);
    expect.soft(failedImpact?.deleteBlockedReasons).toContain("reusable_sandbox_lease");
    expect.soft(failedImpact?.reusableSandboxLeaseCount).toBe(1);
    expect(await svc.removeIfDeletable(environmentId)).toBeNull();

    const rows = await db.select().from(environments).where(eq(environments.id, environmentId));
    expect(rows).toHaveLength(1);
    const storedLease = await svc.getLeaseById(lease.id);
    expect(storedLease?.environmentId).toBe(environmentId);
  });

  it("allows delete with an active ephemeral lease", async () => {
    const companyId = randomUUID();
    const environmentId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Ephemeral Sandbox",
      driver: "sandbox",
      status: "active",
      config: { provider: "fake", image: "ubuntu:24.04" },
      createdAt: now,
      updatedAt: now,
    });
    await svc.acquireLease({
      companyId,
      environmentId,
      leasePolicy: "ephemeral",
      provider: "fake",
      providerLeaseId: "sandbox-ephemeral-1",
    });

    const impact = await svc.getDeleteBlastRadius(environmentId);
    expect(impact?.activeRuntimeUse.activeLeaseCount).toBe(1);
    expect(impact?.reusableSandboxLeaseCount).toBe(0);
    expect(impact?.canDelete).toBe(true);
    expect((await svc.removeIfDeletable(environmentId))?.id).toBe(environmentId);
  });

  it("allows delete once the pending_cleanup lease resolves", async () => {
    const companyId = randomUUID();
    const environmentId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Resolved Cleanup Guard",
      driver: "ssh",
      status: "active",
      config: {
        host: "resolved.example.test",
        port: 22,
        username: "fixture",
        remoteWorkspacePath: "/srv/paperclip",
      },
      createdAt: now,
      updatedAt: now,
    });
    const lease = await svc.insertPendingCleanupLease({
      companyId,
      environmentId,
      provider: "fake-plugin",
      providerLeaseId: "sandbox-1",
      failureReason: "teardown_failed",
    });
    // The sweep marks a cleaned orphan `expired`, so it leaves the terminal
    // `pending_cleanup` state and no longer blocks the delete.
    await svc.releaseLease(lease.id, "expired", { cleanupStatus: "success" });

    const impact = await svc.getDeleteBlastRadius(environmentId);
    expect(impact?.canDelete).toBe(true);
    expect(impact?.pendingCleanupLeaseCount).toBe(0);
    expect(impact?.reusableSandboxLeaseCount).toBe(0);
    expect(await svc.hasUnresolvedPendingCleanupLeases(environmentId)).toBe(false);

    const removed = await svc.removeIfDeletable(environmentId);
    const rows = await db.select().from(environments).where(eq(environments.id, environmentId));
    expect(removed?.id).toBe(environmentId);
    expect(rows).toHaveLength(0);
  });

  it("records the orphan with a null reference when a delete already removed the environment", async () => {
    // A delete wins the untracked window before the orphan record lands. The
    // record must still persist, so the sweep keeps a durable handle to the
    // remote sandbox.
    const companyId = randomUUID();
    const environmentId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Deleted Before Record",
      driver: "ssh",
      status: "active",
      config: {
        host: "deleted.example.test",
        port: 22,
        username: "fixture",
        remoteWorkspacePath: "/srv/paperclip",
      },
      createdAt: now,
      updatedAt: now,
    });

    const removed = await svc.removeIfDeletable(environmentId);
    expect(removed?.id).toBe(environmentId);

    // The foreign key does not reject the insert. The insert reads the absent
    // environment and stores a null reference with the immutable provider
    // metadata, so the teardown still runs later.
    const lease = await svc.insertPendingCleanupLease({
      companyId,
      environmentId,
      provider: "fake-plugin",
      providerLeaseId: "sandbox-orphan-1",
      metadata: { provider: "fake-plugin", config: { provider: "fake-plugin" } },
      failureReason: "acquire_rejected_teardown_failed",
    });

    expect(lease.environmentId).toBeNull();
    expect(lease.status).toBe("pending_cleanup");
    expect(lease.provider).toBe("fake-plugin");
    expect(lease.providerLeaseId).toBe("sandbox-orphan-1");

    const rows = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, lease.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.environmentId).toBeNull();
    expect(rows[0]?.metadata).toMatchObject({ provider: "fake-plugin" });
  });

  it("keeps the orphan when an environment delete and the orphan record race", async () => {
    // Race the delete against the orphan record. The record locks the
    // environment row `for update`, and the delete refuses while a
    // `pending_cleanup` lease exists, so the two writes serialize into one of
    // two safe outcomes. The orphan row persists in both.
    const companyId = randomUUID();
    const environmentId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Delete Vs Record Race",
      driver: "ssh",
      status: "active",
      config: {
        host: "race.example.test",
        port: 22,
        username: "fixture",
        remoteWorkspacePath: "/srv/paperclip",
      },
      createdAt: now,
      updatedAt: now,
    });

    const [removed, lease] = await Promise.all([
      svc.removeIfDeletable(environmentId),
      svc.insertPendingCleanupLease({
        companyId,
        environmentId,
        provider: "fake-plugin",
        providerLeaseId: "sandbox-orphan-2",
        metadata: { provider: "fake-plugin", config: { provider: "fake-plugin" } },
        failureReason: "acquire_rejected_teardown_failed",
      }),
    ]);

    // The orphan row always persists, so no ordering strands the sandbox.
    const leaseRows = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.status, "pending_cleanup"));
    expect(leaseRows).toHaveLength(1);
    expect(leaseRows[0]?.id).toBe(lease.id);
    expect(leaseRows[0]?.provider).toBe("fake-plugin");

    const environmentRows = await db
      .select()
      .from(environments)
      .where(eq(environments.id, environmentId));
    if (removed) {
      // The delete won. The environment is gone, and the orphan keeps a null
      // reference with its immutable provider metadata.
      expect(environmentRows).toHaveLength(0);
      expect(leaseRows[0]?.environmentId).toBeNull();
    } else {
      // The record won. The orphan keeps the environment reference, and the
      // delete refused because the `pending_cleanup` lease now exists.
      expect(environmentRows).toHaveLength(1);
      expect(leaseRows[0]?.environmentId).toBe(environmentId);
    }
  });

  it("keeps the recorded provider immutable when a provider change and the orphan record race", async () => {
    // Race a provider change against the orphan record for the original
    // provider. The recorded lease must keep the original provider and its
    // immutable teardown metadata, so a later retry targets the original
    // provider, never the reconfigured one.
    const companyId = randomUUID();
    const environmentId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: "Provider Change Vs Record Race",
      driver: "sandbox",
      status: "active",
      config: { provider: "provider-a" },
      createdAt: now,
      updatedAt: now,
    });

    const [, lease] = await Promise.all([
      svc.update(environmentId, {
        driver: "sandbox",
        config: { provider: "provider-b" },
      }),
      svc.insertPendingCleanupLease({
        companyId,
        environmentId,
        provider: "provider-a",
        providerLeaseId: "sandbox-orphan-3",
        metadata: { provider: "provider-a", config: { provider: "provider-a" } },
        failureReason: "acquire_rejected_teardown_failed",
      }),
    ]);

    const rows = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, lease.id));
    expect(rows[0]?.provider).toBe("provider-a");
    expect(rows[0]?.metadata).toMatchObject({ provider: "provider-a" });

    // The environment now points at the reconfigured provider, but the recorded
    // teardown context stays independent of it.
    const environmentRows = await db
      .select()
      .from(environments)
      .where(eq(environments.id, environmentId));
    expect((environmentRows[0]?.config as { provider?: string } | null)?.provider).toBe("provider-b");
  });

  it("creates and then reuses the default local environment for a company", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const created = await svc.ensureLocalEnvironment(companyId);
    const reused = await svc.ensureLocalEnvironment(companyId);

    expect(created.driver).toBe("local");
    expect(reused.id).toBe(created.id);

    const rows = await db.select().from(environments).where(eq(environments.driver, "local"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe("Local");
  });

  it("leaves an existing default local environment untouched", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const archivedAt = new Date("2025-01-01T00:00:00.000Z");
    const [existing] = await db
      .insert(environments)
      .values({
        name: "Archived Local",
        description: "Operator-managed local environment",
        driver: "local",
        status: "archived",
        config: { shell: "zsh" },
        metadata: { owner: "operator" },
        createdAt: archivedAt,
        updatedAt: archivedAt,
      })
      .returning();

    const ensured = await svc.ensureLocalEnvironment(companyId);

    expect(ensured.id).toBe(existing?.id);
    expect(ensured.name).toBe("Archived Local");
    expect(ensured.status).toBe("archived");
    expect(ensured.metadata).toEqual({ owner: "operator" });

    const rows = await db.select().from(environments).where(eq(environments.driver, "local"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.updatedAt.toISOString()).toBe(archivedAt.toISOString());
  });

  it("adopts a pre-existing local row on a cloud-managed instance by stamping the platform marker", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const [existing] = await db
      .insert(environments)
      .values({
        name: "Tenant Local",
        driver: "local",
        status: "active",
        config: { shell: "zsh" },
        metadata: { owner: "operator" },
        createdAt: new Date("2025-01-01T00:00:00.000Z"),
        updatedAt: new Date("2025-01-01T00:00:00.000Z"),
      })
      .returning();

    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "test-server-token";
    try {
      const adopted = await svc.ensureLocalEnvironment(companyId);

      expect(adopted.id).toBe(existing?.id);
      expect(adopted.name).toBe("Tenant Local");
      expect(adopted.metadata).toEqual({ owner: "operator", managedByPaperclip: true });

      // Re-ensuring an already-adopted row must not rewrite it.
      const adoptedRow = await db
        .select()
        .from(environments)
        .where(eq(environments.driver, "local"))
        .then((rows) => rows[0]);
      const reused = await svc.ensureLocalEnvironment(companyId);
      expect(reused.metadata).toEqual({ owner: "operator", managedByPaperclip: true });
      const reusedRow = await db
        .select()
        .from(environments)
        .where(eq(environments.driver, "local"))
        .then((rows) => rows[0]);
      expect(reusedRow?.updatedAt.toISOString()).toBe(adoptedRow?.updatedAt.toISOString());
    } finally {
      delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    }
  });

  it("does not stamp the platform marker on self-hosted instances (regression)", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(environments).values({
      name: "Tenant Local",
      driver: "local",
      status: "active",
      config: {},
      metadata: { owner: "operator" },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const ensured = await svc.ensureLocalEnvironment(companyId);

    expect(ensured.metadata).toEqual({ owner: "operator" });
  });

  it("deduplicates concurrent default local environment creation", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const results = await Promise.all(
      Array.from({ length: 8 }, () => svc.ensureLocalEnvironment(companyId)),
    );

    expect(new Set(results.map((environment) => environment.id)).size).toBe(1);

    const rows = await db.select().from(environments).where(eq(environments.driver, "local"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.driver).toBe("local");
    expect(rows[0]?.status).toBe("active");
  });

  it("ensures, refreshes, and finds a managed Kubernetes sandbox environment", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // No managed k8s env yet.
    expect(await svc.findKubernetesEnvironment(companyId)).toBeNull();

    const created = await svc.ensureKubernetesEnvironment(companyId, {
      backend: "job",
      inCluster: true,
      runtimeClassName: "gvisor",
      egressMode: "cilium",
      egressAllowFqdns: ["api.anthropic.com"],
    });

    expect(created.driver).toBe("sandbox");
    expect(created.config.provider).toBe("kubernetes");
    expect(created.config.backend).toBe("job");
    expect(created.config.runtimeClassName).toBe("gvisor");
    expect(created.metadata?.managedKubernetesSandbox).toBe(true);

    // Idempotent: second call refreshes config in place, no new row.
    const refreshed = await svc.ensureKubernetesEnvironment(companyId, {
      backend: "job",
      inCluster: true,
      egressMode: "cilium",
      egressAllowFqdns: ["api.anthropic.com", "api.openai.com"],
    });
    expect(refreshed.id).toBe(created.id);
    expect(refreshed.config.egressAllowFqdns).toEqual([
      "api.anthropic.com",
      "api.openai.com",
    ]);

    const found = await svc.findKubernetesEnvironment(companyId);
    expect(found?.id).toBe(created.id);

    const rows = await db
      .select()
      .from(environments)
      .where(eq(environments.driver, "sandbox"));
    expect(rows.filter((row) => row.driver === "sandbox")).toHaveLength(1);
  });

  it("deduplicates concurrent managed Kubernetes environment creation", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // No partial unique index covers sandbox drivers yet, so dedup is
    // post-insert convergence (prefer the oldest row, delete the loser).
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        svc.ensureKubernetesEnvironment(companyId, { inCluster: true, backend: "job" }),
      ),
    );

    expect(new Set(results.map((environment) => environment.id)).size).toBe(1);

    const rows = await db
      .select()
      .from(environments)
      .where(eq(environments.driver, "sandbox"));
    expect(rows).toHaveLength(1);
    expect((rows[0]?.metadata as Record<string, unknown>)?.managedKubernetesSandbox).toBe(true);
  });

  it("renames the managed sandbox in place without changing defaults, agent bindings, or leases", async () => {
    const companyId = await seedCompany();
    const input = {
      companyId,
      name: "Paperclip Computer",
      description: "Managed execution environment.",
      provider: "daytona",
      config: { snapshot: "managed-snapshot", cpu: 4, memory: 4 },
      platformFullyManaged: true,
    };
    const created = (await svc.ensureManagedSandboxEnvironment(input)).environment;
    const envVars = { PROJECT_MODE: "retained" };
    await db.update(environments).set({ envVars }).where(eq(environments.id, created.id));
    const [agent] = await db.insert(agents).values({
      companyId,
      name: "Sandbox agent",
      role: "engineer",
      adapterType: "codex_local",
      defaultEnvironmentId: created.id,
    }).returning();
    await db.insert(instanceSettings).values({ defaultEnvironmentId: created.id }).onConflictDoUpdate({
      target: instanceSettings.singletonKey,
      set: { defaultEnvironmentId: created.id },
    });
    const [lease] = await db.insert(environmentLeases).values({
      companyId,
      environmentId: created.id,
      provider: "daytona",
      providerLeaseId: "retained-sandbox-lease",
    }).returning();

    const renamed = await svc.ensureManagedSandboxEnvironment({ ...input, name: "Paperclip Sandbox" });
    expect(renamed.action).toBe("updated");
    expect(renamed.environment).toMatchObject({
      id: created.id,
      name: "Paperclip Sandbox",
      description: input.description,
      config: created.config,
      envVars,
    });
    const [savedAgent] = await db.select().from(agents).where(eq(agents.id, agent!.id));
    const [settings] = await db.select().from(instanceSettings);
    const [savedLease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease!.id));
    expect(savedAgent?.defaultEnvironmentId).toBe(created.id);
    expect(settings?.defaultEnvironmentId).toBe(created.id);
    expect(savedLease).toEqual(lease);
    expect(await db.select().from(environments)).toHaveLength(1);
    expect((await svc.ensureManagedSandboxEnvironment({ ...input, name: "Paperclip Sandbox" })).action).toBe("unchanged");
  });

  it("preserves task sessions across cosmetic managed sandbox reconciliation", async () => {
    const companyId = await seedCompany();
    const input = { companyId, name: "Managed computer", description: "Original description", provider: "daytona",
      config: { snapshot: "snapshot-a" }, platformFullyManaged: true };
    const created = (await svc.ensureManagedSandboxEnvironment(input)).environment;
    const revision = new Date("2026-01-01T00:00:00.000Z");
    await db.update(environments).set({ updatedAt: revision }).where(eq(environments.id, created.id));
    const metadata = (environment: typeof created) => buildEffectiveRunSessionConfigMetadata({
      adapterType: "paperclip_runner", effectiveAdapterConfig: { model: "model-a" },
      agentRuntimeConfig: {}, issueOverrides: null, workspaceConfig: null,
      environment: { selectedEnvironmentId: environment.id, selectedEnvironment: {
        id: environment.id, driver: environment.driver, config: environment.config,
        configRevisionAt: new Date(environment.updatedAt).toISOString(),
      } },
      environmentEnv: environment.envVars, projectEnv: null, routineEnv: null, runtimeSkills: [],
    });
    const before = await metadata({ ...created, updatedAt: revision });
    const taskSessionParams = attachPaperclipSessionMetadataToSessionParams({ sessionId: "saved-session" }, "model-a", before);
    const reconciled = await svc.ensureManagedSandboxEnvironment({ ...input, name: "Managed sandbox",
      description: "New description", extraMetadata: { platformLabel: "new label" } });
    expect(reconciled.action).toBe("updated");
    const freshness = resolveTaskSessionConfigFreshness({ hasTaskSession: true, configuredModel: "model-a",
      taskSessionParams, configMetadata: await metadata(reconciled.environment) });
    expect(freshness).toMatchObject({ reset: false, changedCategories: [] });
    expect(reconciled.environment.updatedAt).toEqual(revision);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId),
      eq(activityLog.action, "environment.managed_stock_updated")))).toHaveLength(1);
    const changed = await svc.ensureManagedSandboxEnvironment({ ...input, name: "Managed sandbox",
      description: "New description", extraMetadata: { platformLabel: "new label" }, config: { snapshot: "snapshot-b" } });
    expect(resolveTaskSessionConfigFreshness({ hasTaskSession: true, configuredModel: "model-a",
      taskSessionParams, configMetadata: await metadata(changed.environment) })).toMatchObject({
      reset: true, changedCategories: ["environment"],
    });
    expect(new Date(changed.environment.updatedAt).getTime()).toBeGreaterThan(revision.getTime());
  });

  it("ensures and refreshes a managed sandbox environment for an arbitrary provider", async () => {
    const companyId = await seedCompany();
    const createdResult = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed Daytona sandbox environment.",
      provider: "daytona",
      config: { target: "us" },
    });
    const created = createdResult.environment;
    expect(createdResult).toMatchObject({ action: "added", stockStatus: "missing" });

    expect(created.driver).toBe("sandbox");
    expect(created.name).toBe("Daytona");
    expect(created.config.provider).toBe("daytona");
    expect(created.config.target).toBe("us");
    expect(created.metadata?.managedByPaperclip).toBe(true);
    expect(created.metadata?.managedSandboxProvider).toBe("daytona");

    // A stock update advances config and name in place, and a description
    // omitted from the spec is cleared rather than pinned forever.
    const refreshedResult = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona (EU)",
      provider: "daytona",
      config: { target: "eu" },
    });
    const refreshed = refreshedResult.environment;
    expect(refreshedResult).toMatchObject({
      action: "updated",
      stockStatus: "stock_update_available",
    });
    expect(refreshed.id).toBe(created.id);
    expect(refreshed.name).toBe("Daytona (EU)");
    expect(refreshed.config.target).toBe("eu");
    expect(refreshed.description).toBeNull();

    const [binding] = await db
      .select()
      .from(builtInManagedResources)
      .where(and(
        eq(builtInManagedResources.companyId, companyId),
        eq(builtInManagedResources.resourceKind, "environment"),
      ));
    expect(binding).toMatchObject({
      resourceId: created.id,
      stockHash: refreshedResult.stockHash,
    });
    const activity = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId))
      .orderBy(activityLog.createdAt);
    expect(activity.map((entry) => entry.action)).toEqual([
      "environment.managed_stock_added",
      "environment.managed_stock_updated",
    ]);

    const rows = await db
      .select()
      .from(environments)
      .where(eq(environments.driver, "sandbox"));
    expect(rows).toHaveLength(1);
  });

  it("lists the companies that own a managed sandbox environment", async () => {
    const companyA = randomUUID();
    const companyB = randomUUID();
    await db.insert(companies).values([
      { id: companyA, name: "Company A", status: "active", issuePrefix: "CA", createdAt: new Date(), updatedAt: new Date() },
      { id: companyB, name: "Company B", status: "active", issuePrefix: "CB", createdAt: new Date(), updatedAt: new Date() },
    ]);
    // Two companies provision the same managed sandbox slot, so both bind to the
    // one environment row.
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId: companyA,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
    });
    const environmentId = created.environment.id;
    await svc.ensureManagedSandboxEnvironment({
      companyId: companyB,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
    });

    const owners = await svc.listBoundCompanyIds(environmentId);
    expect(owners.slice().sort()).toEqual([companyA, companyB].sort());

    // An operator-created environment has no managed binding, so it lists no
    // owner and stays instance-global.
    const unboundId = randomUUID();
    await db.insert(environments).values({
      id: unboundId,
      name: "Operator sandbox",
      driver: "sandbox",
      status: "active",
      config: { provider: "kubernetes" },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(await svc.listBoundCompanyIds(unboundId)).toEqual([]);
  });

  it("preserves tenant env vars across managed sandbox boot reconciles", async () => {
    // The cloud contract lets tenants add env vars — and only env vars —
    // to the managed sandbox environment. The provisioner reconciles
    // name/config/metadata/status on every boot; it must never touch the
    // tenant's env vars, or a redeploy would silently wipe them.
    const companyId = await seedCompany();
    const created = (await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
    })).environment;
    expect(created.envVars).toEqual({});

    await svc.update(created.id, { envVars: { MY_TOOL_TOKEN_REF: "binding-ref", PLAIN: "value" } });

    const reconciled = (await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona (EU)",
      provider: "daytona",
      config: { target: "eu" },
    })).environment;
    expect(reconciled.id).toBe(created.id);
    expect(reconciled.config.target).toBe("eu");
    expect(reconciled.envVars).toEqual({ MY_TOOL_TOKEN_REF: "binding-ref", PLAIN: "value" });
  });

  it("treats stock_current as an environment-row no-op and preserves user-owned fields", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed stock",
      provider: "daytona",
      config: { target: "us" },
      stockVersion: "v1",
    });
    const operatorUpdatedAt = new Date("2026-08-06T12:00:00.000Z");
    await db
      .update(environments)
      .set({
        envVars: { OPERATOR_FLAG: "kept" },
        metadata: {
          ...created.environment.metadata,
          operatorNote: "keep me",
        },
        updatedAt: operatorUpdatedAt,
      })
      .where(eq(environments.id, created.environment.id));
    const [bindingBefore] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    const activityBefore = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId));

    const reconciled = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed stock",
      provider: "daytona",
      config: { target: "us" },
      stockVersion: "v1",
    });
    const [bindingAfter] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));

    expect(reconciled).toMatchObject({
      action: "unchanged",
      stockStatus: "stock_current",
      updateAvailable: false,
    });
    expect(reconciled.environment.updatedAt).toEqual(operatorUpdatedAt);
    expect(reconciled.environment.envVars).toEqual({ OPERATOR_FLAG: "kept" });
    expect(reconciled.environment.metadata?.operatorNote).toBe("keep me");
    expect(bindingAfter?.updatedAt).toEqual(bindingBefore?.updatedAt);
    const activityAfter = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId));
    expect(activityAfter).toHaveLength(activityBefore.length);
  });

  it("classifies operator drift, preserves the row, and exposes the pending stock update", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed stock",
      provider: "daytona",
      config: { target: "us" },
      stockVersion: "v1",
    });
    const [bindingBefore] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    const operatorUpdatedAt = new Date("2026-08-06T12:01:00.000Z");
    await db
      .update(environments)
      .set({
        description: "Operator description",
        config: { provider: "daytona", target: "operator" },
        updatedAt: operatorUpdatedAt,
      })
      .where(eq(environments.id, created.environment.id));

    const reconciled = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona v2",
      description: "Managed stock v2",
      provider: "daytona",
      config: { target: "eu" },
      stockVersion: "v2",
    });
    const [bindingAfter] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));

    expect(reconciled).toMatchObject({
      action: "skipped",
      stockStatus: "operator_modified",
      updateAvailable: true,
    });
    expect(reconciled.environment).toMatchObject({
      name: "Daytona",
      description: "Operator description",
      config: { provider: "daytona", target: "operator" },
      updatedAt: operatorUpdatedAt,
    });
    expect(bindingAfter?.stockHash).toBe(bindingBefore?.stockHash);
    expect(bindingAfter?.stockVersion).toBe("v1");
    expect(reconciled.stockHash).not.toBe(bindingAfter?.stockHash);
    const activity = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId))
      .orderBy(activityLog.createdAt);
    expect(activity.at(-1)?.action).toBe("environment.managed_stock_skipped");
  });

  it("applies repeated managed-config snapshot updates before signup and binds the first company to current stock", async () => {
    const boot = async (version: string) => {
      const config = parseManagedConfigEnv({
        PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: version,
          features: {},
          plugins: { autoInstall: ["daytona"] },
          environments: [{ name: "Managed sandbox", provider: "daytona", config: { snapshot: version } }],
        }),
      });
      return applyManagedEnvironments(db, config, {
        env: {},
        resolveSandboxProviderDriver: async () => ({
          plugin: { id: "fixture-plugin", pluginKey: "sandbox-providers/daytona", status: "ready" },
        }),
        workerManager: { isRunning: () => true, getWorker: () => undefined },
      });
    };

    expect(await db.select().from(companies)).toHaveLength(0);
    expect(await boot("v1")).toMatchObject({ added: 1, failed: 0, skipped: 0 });
    const original = (await svc.findManagedSandboxEnvironment())!;
    await svc.update(original.id, {
      envVars: { FIXTURE_FLAG: "keep" },
      metadata: { ...original.metadata, operatorNote: "keep" },
    });
    for (const version of ["v2", "v3"]) {
      expect(await boot(version)).toMatchObject({ updated: 1, failed: 0, skipped: 0 });
      const current = (await svc.findManagedSandboxEnvironment())!;
      expect(current).toMatchObject({
        id: original.id,
        config: { provider: "daytona", snapshot: version },
        envVars: { FIXTURE_FLAG: "keep" },
        metadata: { operatorNote: "keep" },
      });
      expect(await boot(version)).toMatchObject({ unchanged: 1, failed: 0, skipped: 0 });
      expect((await svc.getById(original.id))?.updatedAt).toEqual(current.updatedAt);
      expect(await db.select().from(builtInManagedResources)).toHaveLength(0);
    }

    const companyId = await seedCompany();
    expect(await boot("v3")).toMatchObject({ unchanged: 1, failed: 0, skipped: 0 });
    const [binding] = await db.select().from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(binding).toMatchObject({ resourceId: original.id, stockVersion: "v3" });
    expect(binding?.defaultsJson.config).toEqual({ provider: "daytona", snapshot: "v3" });
    expect(await boot("v4")).toMatchObject({ updated: 1, failed: 0, skipped: 0 });
    const [advancedBinding] = await db.select().from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(advancedBinding).toMatchObject({ resourceId: original.id, stockVersion: "v4" });
    expect(advancedBinding?.stockHash).not.toBe(binding?.stockHash);
    expect((await svc.getById(original.id))?.config.snapshot).toBe("v4");
    expect(await db.select().from(environments)).toHaveLength(1);
  });

  it.each([false, true])("repairs legacy unbound managed stock only under the trusted platform contract (%s)", async (platformFullyManaged) => {
    const companyId = await seedCompany();
    const legacy = await svc.create({
      name: "Legacy managed sandbox",
      driver: "sandbox",
      status: "active",
      envVars: {},
      config: { provider: "daytona", snapshot: "old" },
      metadata: { managedByPaperclip: true, managedSandboxProvider: "daytona" },
    });
    const reconcile = () => svc.ensureManagedSandboxEnvironment({
      companyId,
      name: legacy.name,
      provider: "daytona",
      config: { snapshot: "current" },
      platformFullyManaged,
    });
    expect(await db.select().from(builtInManagedResources)).toHaveLength(0);
    const first = await reconcile();
    const repeated = await reconcile();
    expect(first.action).toBe(platformFullyManaged ? "updated" : "skipped");
    expect(repeated.action).toBe(platformFullyManaged ? "unchanged" : "skipped");
    expect(repeated.environment.id).toBe(legacy.id);
    expect(repeated.environment.config.snapshot).toBe(platformFullyManaged ? "current" : "old");
  });

  it("serializes platform stock updates and first-company binding initialization on the same row", async () => {
    const input = { name: "Managed sandbox", provider: "daytona", platformFullyManaged: true };
    const original = await svc.ensureManagedSandboxEnvironment({ ...input, config: { snapshot: "v1" } });
    for (const version of ["v2", "v3"]) {
      if (version === "v3") await seedCompany();
      const results = await Promise.all(Array.from({ length: 8 }, () =>
        svc.ensureManagedSandboxEnvironment({ ...input, config: { snapshot: version } }),
      ));
      expect(results.filter((result) => result.action === "updated")).toHaveLength(1);
      expect(results.filter((result) => result.action === "unchanged")).toHaveLength(7);
      expect(results.every((result) => result.environment.id === original.environment.id)).toBe(true);
      const bindings = await db.select().from(builtInManagedResources);
      expect(bindings).toHaveLength(version === "v3" ? 1 : 0);
      if (version === "v3") expect(bindings[0]?.stockHash).toBe(results[0]?.stockHash);
    }
    expect(await db.select().from(environments)).toHaveLength(1);
  });

  it("switches providers in the platform-owned slot before the first company exists", async () => {
    const original = await svc.ensureKubernetesEnvironment({ inCluster: true, backend: "job" });
    const switched = await svc.ensureManagedSandboxEnvironment({
      name: "Managed sandbox",
      provider: "daytona",
      config: { snapshot: "current" },
      platformFullyManaged: true,
    });
    expect(switched).toMatchObject({ action: "updated", environment: {
      id: original.id,
      config: { provider: "daytona", snapshot: "current" },
      metadata: { managedByPaperclip: true, managedSandboxProvider: "daytona" },
    } });
    expect(switched.environment.config.backend).toBeUndefined();
    expect(switched.environment.metadata?.managedKubernetesSandbox).toBeUndefined();
  });

  it.each([false, true])("preserves unbound archives for operator review regardless of token removal (%s)", async (reaffirm) => {
    const input = { name: "Managed sandbox", provider: "daytona", platformFullyManaged: true };
    const original = await svc.ensureManagedSandboxEnvironment({ ...input, config: { snapshot: "old" } });
    await svc.archiveManagedSandboxEnvironment({ provider: "daytona" });
    if (reaffirm) await svc.update(original.environment.id, { status: "archived" });
    const reconcile = () => svc.ensureManagedSandboxEnvironment({ ...input, config: { snapshot: "current" } });
    const first = await reconcile();
    expect(first.action).toBe("skipped");
    expect(first.environment.status).toBe("archived");
    expect(first.environment.config.snapshot).toBe("old");
    await seedCompany();
    expect((await reconcile()).action).toBe("skipped");
    expect((await reconcile()).environment.status).toBe("archived");
  });

  it("preserves a forged unbound archive through repeated reconciliation and later company bindings", async () => {
    const archived = await svc.create({
      name: "Managed sandbox",
      driver: "sandbox",
      status: "archived",
      envVars: { FIXTURE_FLAG: "keep" },
      config: { provider: "daytona", snapshot: "operator" },
      metadata: {
        managedByPaperclip: true,
        managedSandboxProvider: "daytona",
        _paperclipManagedArchiveToken: "forged-fixture-token",
      },
    });
    const reconcile = (snapshot: string) => svc.ensureManagedSandboxEnvironment({
      name: archived.name,
      provider: "daytona",
      config: { snapshot },
      platformFullyManaged: true,
    });
    for (const snapshot of ["v1", "v1", "v2"]) {
      expect(await reconcile(snapshot)).toMatchObject({
        action: "skipped", stockStatus: "operator_modified", updateAvailable: true,
        environment: { id: archived.id, status: "archived", config: archived.config, updatedAt: archived.updatedAt },
      });
    }
    expect(await db.select().from(builtInManagedResources)).toHaveLength(0);

    const companyId = await seedCompany();
    const tracked = await reconcile("v3");
    expect(tracked.action).toBe("skipped");
    const [binding] = await db.select().from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(binding).toMatchObject({ resourceId: archived.id, stockHash: tracked.stockHash });
    expect(binding?.defaultsJson.status).toBe("active");
    expect(binding?.defaultsJson._paperclipManagedArchiveToken).toBeUndefined();
    for (const snapshot of ["v3", "v4", "v4"]) {
      expect(await reconcile(snapshot)).toMatchObject({
        action: "skipped", stockStatus: "operator_modified", updateAvailable: true,
        environment: {
          id: archived.id, status: "archived", config: archived.config,
          envVars: archived.envVars, metadata: archived.metadata, updatedAt: archived.updatedAt,
        },
      });
    }
    const [unchangedBinding] = await db.select().from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(unchangedBinding).toEqual(binding);
  });

  it("reactivates drifted platform stock only with a corroborating archive binding", async () => {
    const companyId = await seedCompany();
    const input = { companyId, name: "Managed sandbox", provider: "daytona", platformFullyManaged: true };
    const original = await svc.ensureManagedSandboxEnvironment({ ...input, config: { snapshot: "old" } });
    await svc.update(original.environment.id, { config: { provider: "daytona", snapshot: "drifted" } });
    await svc.archiveManagedSandboxEnvironment({ provider: "daytona" });
    const [binding] = await db.select().from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(binding?.defaultsJson.status).toBe("archived");
    expect(binding?.defaultsJson._paperclipManagedArchiveToken).toBeTypeOf("string");
    const restored = await svc.ensureManagedSandboxEnvironment({ ...input, config: { snapshot: "current" } });
    expect(restored).toMatchObject({
      action: "updated", stockStatus: "stock_update_available", updateAvailable: false,
      environment: { id: original.environment.id, status: "active", config: { snapshot: "current" } },
    });
    expect(restored.environment.metadata?._paperclipManagedArchiveToken).toBeUndefined();
  });

  it("platformFullyManaged applies drift instead of preserving it, since no operator can edit this row", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed stock",
      provider: "daytona",
      config: { target: "us" },
      stockVersion: "v1",
      platformFullyManaged: true,
    });
    // Same drift shape as the plain "classifies operator drift" case above:
    // from the reconciler's point of view, a row whose content matches
    // neither the recorded binding hash nor the latest stock hash is
    // indistinguishable between "an operator edited it" and "two
    // platform-driven reconciliation passes disagreed" (e.g. a stock hash
    // recorded by an older app build). `platformFullyManaged` asserts the
    // caller's deployment rules out the former, so this must apply like any
    // other stock-outdated row rather than freeze the row and only bump the
    // binding's bookkeeping.
    await db
      .update(environments)
      .set({
        config: { provider: "daytona", target: "drifted" },
      })
      .where(eq(environments.id, created.environment.id));

    const reconciled = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona v2",
      description: "Managed stock v2",
      provider: "daytona",
      config: { target: "eu" },
      stockVersion: "v2",
      platformFullyManaged: true,
    });

    expect(reconciled).toMatchObject({
      action: "updated",
      stockStatus: "stock_update_available",
      updateAvailable: false,
    });
    expect(reconciled.environment).toMatchObject({
      name: "Daytona v2",
      description: "Managed stock v2",
      config: { provider: "daytona", target: "eu" },
    });
    const [bindingAfter] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(bindingAfter?.stockVersion).toBe("v2");
    expect(bindingAfter?.stockHash).toBe(reconciled.stockHash);
  });

  it("platformFullyManaged still preserves an operator-reaffirmed archive decision", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
      platformFullyManaged: true,
    });
    expect((await svc.archiveManagedSandboxEnvironment({ provider: "daytona" }))?.status)
      .toBe("archived");
    expect((await svc.update(created.environment.id, { status: "archived" }))?.status)
      .toBe("archived");

    const reconciled = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
      platformFullyManaged: true,
    });
    expect(reconciled).toMatchObject({
      action: "skipped",
      stockStatus: "operator_modified",
      updateAvailable: true,
      environment: { status: "archived" },
    });
  });

  it("reconciles one instance-wide Kubernetes row across boots and company bindings", async () => {
    const companyIds = [await seedCompany("First", "FIRST"), await seedCompany("Second", "SECOND")];
    const bootEnv = { PAPERCLIP_EXECUTION_MODE: "kubernetes", PAPERCLIP_K8S_BACKEND: "job" };
    await bootstrapExecutionPolicyFromEnv(db, bootEnv);
    const created = await svc.findKubernetesEnvironment();
    expect(created).not.toBeNull();
    await svc.update(created!.id, { config: { provider: "kubernetes", runtimeClassName: "operator" } });

    const changedEnv = { ...bootEnv, PAPERCLIP_K8S_RUNTIME_CLASS_NAME: "manifest" };
    await bootstrapExecutionPolicyFromEnv(db, changedEnv);
    expect((await svc.getById(created!.id))?.config.runtimeClassName).toBe("operator");

    const authoritativeEnv = { ...changedEnv, PAPERCLIP_K8S_CONFIG_AUTHORITATIVE: "true" };
    await bootstrapExecutionPolicyFromEnv(db, authoritativeEnv);
    const applied = await svc.getById(created!.id);
    expect(applied?.config).toEqual({ provider: "kubernetes", inCluster: false, backend: "job", runtimeClassName: "manifest" });
    const bindings = await db.select().from(builtInManagedResources);
    expect(bindings.map((binding) => binding.companyId).sort()).toEqual(companyIds.sort());
    expect(bindings.every((binding) => binding.resourceId === created!.id)).toBe(true);
    expect(await db.select().from(environments)).toHaveLength(1);

    await bootstrapExecutionPolicyFromEnv(db, authoritativeEnv);
    expect((await svc.getById(created!.id))?.updatedAt).toEqual(applied?.updatedAt);
  });

  it("refreshes every company binding after a scoped authoritative update", async () => {
    const companyIds = [await seedCompany("First", "FIRST"), await seedCompany("Second", "SECOND")];
    const bootEnv = { PAPERCLIP_EXECUTION_MODE: "kubernetes", PAPERCLIP_K8S_BACKEND: "job" };
    await bootstrapExecutionPolicyFromEnv(db, bootEnv);
    const created = await svc.findKubernetesEnvironment();
    expect(created).not.toBeNull();
    const beforeBindings = await db.select().from(builtInManagedResources);
    const beforeHashes = new Map(beforeBindings.map((binding) => [binding.companyId, binding.stockHash]));

    await svc.update(created!.id, { config: { provider: "kubernetes", runtimeClassName: "operator" } });
    const desiredConfig = {
      provider: "kubernetes",
      inCluster: false,
      backend: "job" as const,
      runtimeClassName: "manifest",
    };
    await svc.ensureKubernetesEnvironment(companyIds[0]!, desiredConfig, {
      applyOverOperatorEdits: true,
    });

    const bindings = await db.select().from(builtInManagedResources);
    expect(bindings).toHaveLength(2);
    for (const binding of bindings) {
      expect(binding.resourceId).toBe(created!.id);
      expect(binding.stockHash).not.toBe(beforeHashes.get(binding.companyId));
      expect(binding.defaultsJson).toMatchObject({ config: desiredConfig });
    }
    expect(new Set(bindings.map((binding) => binding.stockHash)).size).toBe(1);
  });

  it("refreshes other company bindings when a scoped pass finds the stock already installed", async () => {
    const companyIds = [await seedCompany("First", "FIRST"), await seedCompany("Second", "SECOND")];
    await bootstrapExecutionPolicyFromEnv(db, {
      PAPERCLIP_EXECUTION_MODE: "kubernetes",
      PAPERCLIP_K8S_BACKEND: "job",
    });
    const created = await svc.findKubernetesEnvironment();
    expect(created).not.toBeNull();
    const beforeBindings = await db.select().from(builtInManagedResources);
    const beforeHashes = new Map(beforeBindings.map((binding) => [binding.companyId, binding.stockHash]));

    const desiredConfig = { inCluster: false, backend: "job" as const, runtimeClassName: "manifest" };
    await db
      .update(environments)
      .set({ config: { provider: "kubernetes", ...desiredConfig } })
      .where(eq(environments.id, created!.id));
    await svc.ensureKubernetesEnvironment(companyIds[0]!, desiredConfig);

    const bindings = await db.select().from(builtInManagedResources);
    expect(bindings).toHaveLength(2);
    for (const binding of bindings) {
      expect(binding.resourceId).toBe(created!.id);
      expect(binding.stockHash).not.toBe(beforeHashes.get(binding.companyId));
      expect(binding.defaultsJson).toMatchObject({ config: { provider: "kubernetes", ...desiredConfig } });
    }
    expect(new Set(bindings.map((binding) => binding.stockHash)).size).toBe(1);
  });

  it.each([undefined, "any"])("retains persisted Kubernetes policy when bootstrap mode becomes %j", async (mode) => {
    await seedCompany();
    await bootstrapExecutionPolicyFromEnv(db, { PAPERCLIP_EXECUTION_MODE: "kubernetes" });
    const before = await db.select().from(instanceSettings);
    const environmentBefore = await db.select().from(environments);

    expect(await bootstrapExecutionPolicyFromEnv(db, {
      PAPERCLIP_EXECUTION_MODE: mode,
      PAPERCLIP_K8S_CONFIG_AUTHORITATIVE: "true",
    })).toBeNull();
    expect(await db.select().from(instanceSettings)).toEqual(before);
    expect(await db.select().from(environments)).toEqual(environmentBefore);
    const settings = instanceSettingsService(db);
    const local = { driver: "local", provider: null };
    expect(evaluateExecutionAllowlist(await settings.getGeneral(), local).allowed).toBe(false);

    await settings.updateGeneral({ executionMode: "any" });
    expect((await settings.getGeneral()).executionMode).toBe("any");
    expect(evaluateExecutionAllowlist(await settings.getGeneral(), local).allowed).toBe(true);
    expect(await db.select().from(environments)).toEqual(environmentBefore);
  });

  it("applies the desired config over operator drift when the caller declares it authoritative", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed stock",
      provider: "daytona",
      config: { target: "us" },
      stockVersion: "v1",
    });
    await db
      .update(environments)
      .set({
        name: "Operator name",
        description: "Operator description",
        config: { provider: "daytona", target: "operator", operatorOnly: true },
        envVars: { OPERATOR_FLAG: "kept" },
        metadata: { ...created.environment.metadata, managedSandboxProvider: "operator", operatorNote: "keep me" },
        updatedAt: new Date("2026-08-06T12:01:00.000Z"),
      })
      .where(eq(environments.id, created.environment.id));

    const reconciled = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed stock",
      provider: "daytona",
      config: { target: "eu" },
      stockVersion: "v2",
      applyOverOperatorEdits: true,
    });
    const [binding] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));

    expect(reconciled).toMatchObject({ action: "updated", stockStatus: "operator_modified", updateAvailable: false });
    expect(reconciled.environment).toMatchObject({
      name: "Daytona",
      description: "Managed stock",
      envVars: { OPERATOR_FLAG: "kept" },
      metadata: { managedSandboxProvider: "daytona", operatorNote: "keep me" },
    });
    expect(reconciled.environment.config).toEqual({ provider: "daytona", target: "eu" });
    expect(binding?.stockHash).toBe(reconciled.stockHash);
    expect(binding?.stockVersion).toBe("v2");
    expect(binding?.defaultsJson).toMatchObject({ config: reconciled.environment.config });
    expect(binding?.defaultsJson).not.toHaveProperty("envVars");
    expect(binding?.defaultsJson.metadata).not.toHaveProperty("operatorNote");

    const again = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed stock",
      provider: "daytona",
      config: { target: "eu" },
      stockVersion: "v2",
      applyOverOperatorEdits: true,
    });
    expect(again).toMatchObject({ action: "unchanged", stockStatus: "stock_current" });
  });

  it("applies the desired config over a row that predates stock tracking when the caller is authoritative", async () => {
    const companyId = await seedCompany();
    const now = new Date();
    const [legacy] = await db
      .insert(environments)
      .values({
        name: "Daytona",
        driver: "sandbox",
        status: "active",
        config: { provider: "daytona", target: "legacy" },
        envVars: {},
        metadata: { managedByPaperclip: true, managedSandboxProvider: "daytona" },
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const preserved = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "eu" },
    });
    expect(preserved).toMatchObject({ action: "skipped", stockStatus: "operator_modified" });
    expect(preserved.environment.config).toEqual({ provider: "daytona", target: "legacy" });

    const applied = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "eu" },
      applyOverOperatorEdits: true,
    });
    expect(applied.environment.id).toBe(legacy.id);
    expect(applied).toMatchObject({ action: "updated", stockStatus: "operator_modified", updateAvailable: false });
    expect(applied.environment.config).toEqual({ provider: "daytona", target: "eu" });
  });

  it("replaces Kubernetes operator config only with manifest ownership enabled", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureKubernetesEnvironment(companyId, { inCluster: true, backend: "job" });
    const operatorConfig = { provider: "kubernetes", inCluster: true, backend: "job", runtimeClassName: "operator" };
    await db
      .update(environments)
      .set({ config: operatorConfig })
      .where(eq(environments.id, created.id));

    const preserved = await svc.ensureKubernetesEnvironment(companyId, {
      inCluster: true,
      backend: "job",
      egressAllowFqdns: ["api.anthropic.com"],
    });
    expect(preserved.id).toBe(created.id);
    expect(preserved.config).toEqual(operatorConfig);

    const applied = await svc.ensureKubernetesEnvironment(
      companyId,
      { inCluster: true, backend: "job", egressAllowFqdns: ["api.anthropic.com"] },
      { applyOverOperatorEdits: true },
    );
    expect(applied.id).toBe(created.id);
    expect(applied.config).toEqual({
      provider: "kubernetes",
      inCluster: true,
      backend: "job",
      egressAllowFqdns: ["api.anthropic.com"],
    });
    expect(applied.metadata?.managedKubernetesSandbox).toBe(true);
  });

  it("leaves a manually archived row alone even when the caller is authoritative", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
      stockVersion: "v1",
    });
    await db
      .update(environments)
      .set({ status: "archived", config: { provider: "daytona", target: "operator" } })
      .where(eq(environments.id, created.environment.id));

    const reconciled = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "eu" },
      stockVersion: "v2",
      applyOverOperatorEdits: true,
    });

    expect(reconciled).toMatchObject({
      action: "skipped",
      stockStatus: "operator_modified",
      updateAvailable: true,
      environment: {
        status: "archived",
        config: { provider: "daytona", target: "operator" },
      },
    });
  });

  it("reactivates and updates a reconciler-archived row in one pass when the caller is authoritative", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
      stockVersion: "v1",
    });
    await db
      .update(environments)
      .set({ config: { provider: "daytona", target: "operator" } })
      .where(eq(environments.id, created.environment.id));
    expect((await svc.archiveManagedSandboxEnvironment({ provider: "daytona" }))?.status).toBe("archived");

    const reconciled = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "eu" },
      stockVersion: "v2",
      applyOverOperatorEdits: true,
    });

    expect(reconciled).toMatchObject({ action: "updated", updateAvailable: false });
    expect(reconciled.environment.status).toBe("active");
    expect(reconciled.environment.config).toEqual({ provider: "daytona", target: "eu" });
    expect(reconciled.environment.metadata).not.toHaveProperty("_paperclipManagedArchiveToken");
    const [binding] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(binding?.stockHash).toBe(reconciled.stockHash);
    expect(binding?.defaultsJson).toMatchObject({ status: "active", config: reconciled.environment.config });
    const activity = await db
      .select({ action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId))
      .orderBy(activityLog.createdAt);
    expect(activity.at(-1)).toMatchObject({
      action: "environment.managed_stock_updated",
      details: { stockStatus: "operator_modified", providerReactivated: true },
    });
  });

  it("adopts the managed slot on a provider switch and drops the stale kubernetes marker", async () => {
    const companyId = await seedCompany();
    const kubernetes = await svc.ensureKubernetesEnvironment(companyId, { inCluster: true, backend: "job" });
    expect(kubernetes.metadata?.managedKubernetesSandbox).toBe(true);

    const daytona = (await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
    })).environment;

    expect(daytona.id).toBe(kubernetes.id);
    expect(daytona.name).toBe("Daytona");
    expect(daytona.config.provider).toBe("daytona");
    expect(daytona.config.backend).toBeUndefined();
    expect(daytona.metadata?.managedSandboxProvider).toBe("daytona");
    expect(daytona.metadata?.managedKubernetesSandbox).toBeUndefined();
    expect(await svc.findKubernetesEnvironment()).toBeNull();

    // And back: the kubernetes wrapper re-adopts the same row.
    const restored = await svc.ensureKubernetesEnvironment(companyId, { inCluster: true, backend: "job" });
    expect(restored.id).toBe(kubernetes.id);
    expect(restored.metadata?.managedKubernetesSandbox).toBe(true);
  });

  it("archives the managed sandbox row only for its own provider and reactivates on ensure", async () => {
    const companyId = await seedCompany();
    // Nothing provisioned yet: archiving is a no-op.
    expect(await svc.archiveManagedSandboxEnvironment({ provider: "daytona" })).toBeNull();

    const created = (await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
    })).environment;
    expect(created.status).toBe("active");

    // Another provider's unavailability leaves this provider's row alone.
    expect(await svc.archiveManagedSandboxEnvironment({ provider: "kubernetes" })).toBeNull();

    const archived = await svc.archiveManagedSandboxEnvironment({ provider: "daytona" });
    expect(archived?.id).toBe(created.id);
    expect(archived?.status).toBe("archived");
    const archiveActivity = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityId, created.id),
      ))
      .orderBy(activityLog.createdAt);
    expect(archiveActivity.at(-1)?.action).toBe(
      "environment.managed_provider_unavailable_archived",
    );

    // Already archived: a repeat call is a no-op.
    expect(await svc.archiveManagedSandboxEnvironment({ provider: "daytona" })).toBeNull();

    // The next healthy boot's ensure re-activates the same row.
    const restored = (await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
    })).environment;
    expect(restored.id).toBe(created.id);
    expect(restored.status).toBe("active");
  });

  it("reactivates a reconciler-archived row without replacing operator drift", async () => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      description: "Managed stock",
      provider: "daytona",
      config: { target: "us" },
      stockVersion: "v1",
    });
    await db
      .update(environments)
      .set({
        description: "Operator description",
        config: { provider: "daytona", target: "operator" },
      })
      .where(eq(environments.id, created.environment.id));

    expect((await svc.archiveManagedSandboxEnvironment({ provider: "daytona" }))?.status)
      .toBe("archived");
    const [archivedBinding] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(archivedBinding?.defaultsJson).toMatchObject({
      description: "Managed stock",
      status: "archived",
    });

    const restored = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona v2",
      description: "Managed stock v2",
      provider: "daytona",
      config: { target: "eu" },
      stockVersion: "v2",
    });
    expect(restored).toMatchObject({
      action: "skipped",
      stockStatus: "operator_modified",
      updateAvailable: true,
      environment: {
        status: "active",
        name: "Daytona",
        description: "Operator description",
        config: { provider: "daytona", target: "operator" },
      },
    });
    const [reactivatedBinding] = await db
      .select()
      .from(builtInManagedResources)
      .where(eq(builtInManagedResources.companyId, companyId));
    expect(reactivatedBinding?.defaultsJson).toMatchObject({
      description: "Managed stock",
      status: "active",
    });
    expect(reactivatedBinding?.stockVersion).toBe("v1");
    expect(restored.stockHash).not.toBe(reactivatedBinding?.stockHash);
  });

  it.each([false, true])("preserves a later operator archive with manifest ownership %j", async (applyOverOperatorEdits) => {
    const companyId = await seedCompany();
    const created = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
    });
    expect((await svc.archiveManagedSandboxEnvironment({ provider: "daytona" }))?.status)
      .toBe("archived");
    const operatorArchived = await svc.update(created.environment.id, { status: "archived" });
    expect(operatorArchived?.status).toBe("archived");
    expect(operatorArchived?.metadata).not.toHaveProperty("_paperclipManagedArchiveToken");

    const reconciled = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
      applyOverOperatorEdits,
    });
    expect(reconciled).toMatchObject({
      action: "skipped",
      stockStatus: "operator_modified",
      updateAvailable: true,
      environment: { status: "archived" },
    });
    expect(reconciled.environment.updatedAt).toEqual(operatorArchived?.updatedAt);
    const nextBoot = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "eu" },
      applyOverOperatorEdits,
    });
    expect(nextBoot).toMatchObject({
      action: "skipped",
      environment: { status: "archived", config: { provider: "daytona", target: "us" } },
    });
  });

  it("preserves an existing unmanaged sandbox row holding the desired name", async () => {
    const companyId = await seedCompany();
    const handMade = await svc.create({
      name: "Daytona",
      driver: "sandbox",
      status: "active",
      envVars: {},
      config: { provider: "daytona", target: "us" },
    });
    expect(handMade.metadata?.managedByPaperclip).toBeUndefined();

    const reconciliation = await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "eu" },
    });
    expect(reconciliation).toMatchObject({
      action: "skipped",
      stockStatus: "operator_modified",
      updateAvailable: true,
    });
    expect(reconciliation.environment.id).toBe(handMade.id);
    expect(reconciliation.environment.config.target).toBe("us");
    expect(reconciliation.environment.metadata?.managedByPaperclip).toBeUndefined();

    const rows = await db
      .select()
      .from(environments)
      .where(eq(environments.driver, "sandbox"));
    expect(rows).toHaveLength(1);
  });

  it("manifest ownership never adopts an unbound same-name sandbox row", async () => {
    const companyId = await seedCompany();
    const handMade = await svc.create({
      name: "Daytona",
      driver: "sandbox",
      status: "active",
      envVars: {},
      config: { provider: "daytona", target: "us" },
    });

    // The first pass binds the skipped row; that binding must not grant
    // ownership to the next pass.
    for (let pass = 0; pass < 2; pass += 1) {
      const reconciliation = await svc.ensureManagedSandboxEnvironment({
        companyId,
        name: "Daytona",
        provider: "daytona",
        config: { target: "eu" },
        applyOverOperatorEdits: true,
      });
      expect(reconciliation).toMatchObject({
        action: "skipped",
        stockStatus: "operator_modified",
        updateAvailable: true,
      });
      expect(reconciliation.environment.id).toBe(handMade.id);
      expect(reconciliation.environment.config.target).toBe("us");
      expect(reconciliation.environment.metadata?.managedByPaperclip).toBeUndefined();
    }
  });

  it.each([false, true])("platformFullyManaged never adopts an unmarked same-name sandbox row (%s)", async (hasCompany) => {
    const companyId = hasCompany ? await seedCompany() : undefined;
    const handMade = await svc.create({
      name: "Daytona",
      driver: "sandbox",
      status: "active",
      envVars: {},
      config: { provider: "daytona", target: "us" },
    });
    expect(handMade.metadata?.managedByPaperclip).toBeUndefined();

    const input = {
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "eu" },
      platformFullyManaged: true,
    };
    await svc.ensureManagedSandboxEnvironment(input);
    const reconciliation = await svc.ensureManagedSandboxEnvironment(input);
    expect(reconciliation).toMatchObject({
      action: "skipped",
      stockStatus: "operator_modified",
      updateAvailable: true,
    });
    expect(reconciliation.environment.id).toBe(handMade.id);
    expect(reconciliation.environment.config.target).toBe("us");
    expect(reconciliation.environment.metadata?.managedByPaperclip).toBeUndefined();

    const rows = await db
      .select()
      .from(environments)
      .where(eq(environments.driver, "sandbox"));
    expect(rows).toHaveLength(1);
  });

  it("keeps the current name when the desired name belongs to another row", async () => {
    const companyId = await seedCompany();
    await svc.create({
      name: "Daytona",
      driver: "ssh",
      status: "active",
      envVars: {},
      config: {
        host: "fixture.example.test",
        port: 22,
        username: "fixture",
        remoteWorkspacePath: "/srv/paperclip",
      },
    });
    const kubernetes = await svc.ensureKubernetesEnvironment(companyId, { inCluster: true });

    // The managed slot is adopted, but the rename would collide with the ssh
    // row on environments_name_idx; the ensure keeps the existing name.
    const adopted = (await svc.ensureManagedSandboxEnvironment({
      companyId,
      name: "Daytona",
      provider: "daytona",
      config: { target: "us" },
    })).environment;
    expect(adopted.id).toBe(kubernetes.id);
    expect(adopted.name).toBe(kubernetes.name);
    expect(adopted.config.provider).toBe("daytona");
  });

  it("returns a conflict when creating a second environment with the same name", async () => {
    await seedEnvironment();

    await svc.create({
      name: "Shared Fixture",
      driver: "ssh",
      status: "active",
      envVars: {},
      config: {
        host: "fixture.example.test",
        port: 22,
        username: "fixture",
        remoteWorkspacePath: "/srv/paperclip",
      },
    });

    await expect(svc.create({
      name: "Shared Fixture",
      driver: "sandbox",
      status: "active",
      envVars: {},
      config: {
        provider: "fake-plugin",
        image: "fake:test",
        reuseLease: false,
      },
    })).rejects.toMatchObject({
      status: 409,
      message: 'An environment named "Shared Fixture" already exists for this instance.',
    });
  });

  it("returns a conflict when renaming an environment to an existing name", async () => {
    const { environmentId } = await seedEnvironment();
    const otherEnvironmentId = randomUUID();
    const now = new Date();

    await db.insert(environments).values({
      id: otherEnvironmentId,
      name: "Other Fixture",
      driver: "sandbox",
      status: "active",
      config: {
        provider: "fake-plugin",
        image: "fake:test",
        reuseLease: false,
      },
      createdAt: now,
      updatedAt: now,
    });

    await expect(svc.update(otherEnvironmentId, {
      name: "Lease Fixture",
    })).rejects.toMatchObject({
      status: 409,
      message: 'An environment named "Lease Fixture" already exists for this instance.',
    });

    const original = await svc.getById(environmentId);
    expect(original?.name).toBe("Lease Fixture");
  });

  it("rejects a second managed-sandbox row for the same company at the DB level", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const now = new Date();
    await db.insert(environments).values({
      name: "First",
      driver: "sandbox",
      status: "active",
      config: { provider: "kubernetes" },
      metadata: { managedByPaperclip: true, managedKubernetesSandbox: true },
      createdAt: now,
      updatedAt: now,
    });

    // Partial unique index environments_company_managed_sandbox_idx rejects a
    // second row matching driver='sandbox' AND managedByPaperclip=true for the
    // same company. This is the DB-level invariant that replaced the previous
    // application-side post-insert convergence loop.
    const secondInsert = db.insert(environments).values({
      name: "Second",
      driver: "sandbox",
      status: "active",
      config: { provider: "kubernetes" },
      metadata: { managedByPaperclip: true, managedKubernetesSandbox: true },
      createdAt: new Date(now.getTime() + 1),
      updatedAt: new Date(now.getTime() + 1),
    });
    let raisedConstraint: string | null = null;
    try {
      await secondInsert;
    } catch (error) {
      raisedConstraint =
        (error as { constraint_name?: string; cause?: { constraint_name?: string } })
          ?.constraint_name ??
        (error as { cause?: { constraint_name?: string } })?.cause?.constraint_name ??
        "unknown";
    }
    expect(raisedConstraint).toBe("environments_managed_sandbox_idx");

    // Index does NOT cover tenant-created sandbox rows (no managedByPaperclip
    // marker) — operators must be able to keep multiple tenant sandbox envs.
    await db.insert(environments).values({
      name: "Tenant Sandbox",
      driver: "sandbox",
      status: "active",
      config: { provider: "fake" },
      metadata: { tenant: true },
      createdAt: new Date(now.getTime() + 2),
      updatedAt: new Date(now.getTime() + 2),
    });

    const rows = await db
      .select()
      .from(environments)
      .where(eq(environments.driver, "sandbox"));
    expect(rows).toHaveLength(2);
  });

  it("does not treat a non-kubernetes sandbox environment as the managed k8s env", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await svc.create(companyId, {
      name: "Fake Sandbox",
      driver: "sandbox",
      status: "active",
      envVars: {},
      config: { provider: "fake", image: "busybox", reuseLease: false },
    });

    expect(await svc.findKubernetesEnvironment(companyId)).toBeNull();
  });

  it("ignores a config.provider=kubernetes sandbox env without the managed marker", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // A tenant-created sandbox env with config.provider "kubernetes" but WITHOUT
    // the managed metadata marker must NOT be treated as the managed k8s env,
    // otherwise it would bypass the operator gVisor runtimeClass / Cilium egress.
    await svc.create(companyId, {
      name: "Tenant K8s Sandbox",
      driver: "sandbox",
      status: "active",
      envVars: {},
      config: { provider: "kubernetes", reuseLease: false },
    });

    expect(await svc.findKubernetesEnvironment(companyId)).toBeNull();

    // The managed env (created via ensureKubernetesEnvironment) carries the
    // marker and is the only one found.
    const managed = await svc.ensureKubernetesEnvironment(companyId, {
      backend: "job",
      inCluster: true,
      runtimeClassName: "gvisor",
    });
    const found = await svc.findKubernetesEnvironment(companyId);
    expect(found?.id).toBe(managed.id);
  });

  it("allows multiple SSH environments for the same company", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const first = await svc.create(companyId, {
      name: "Production SSH",
      driver: "ssh",
      status: "active",
      envVars: {},
      config: { host: "prod.example.com", username: "deploy" },
    });
    const second = await svc.create(companyId, {
      name: "Staging SSH",
      driver: "ssh",
      status: "active",
      envVars: {},
      config: { host: "staging.example.com", username: "deploy" },
    });

    expect(first.id).not.toBe(second.id);

    const rows = await db.select().from(environments);
    expect(rows.filter((row) => row.driver === "ssh")).toHaveLength(2);
  });

  describe("acquireLease company-binding guard", () => {
    async function seedSandboxEnvironment(name = "Managed Sandbox") {
      const companyId = randomUUID();
      const environmentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name,
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(environments).values({
        id: environmentId,
        name,
        driver: "sandbox",
        status: "active",
        config: { provider: "daytona" },
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return { companyId, environmentId };
    }

    async function bindEnvironmentToCompany(environmentId: string, companyId: string) {
      await db.insert(builtInManagedResources).values({
        companyId,
        bundleKey: "managed-environment",
        resourceKind: "environment",
        resourceKey: "managed-sandbox",
        resourceId: environmentId,
        stockVersion: "1",
        stockHash: "hash",
      });
    }

    it("rejects an acquire when a bind lands after the route check", async () => {
      const { companyId, environmentId } = await seedSandboxEnvironment();
      // The other company owns a managed binding that a reconciliation committed
      // after the route guard read an empty binding list.
      const otherCompanyId = randomUUID();
      await db.insert(companies).values({
        id: otherCompanyId,
        name: "Other Co",
        issuePrefix: "OTA",
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await bindEnvironmentToCompany(environmentId, otherCompanyId);

      await expect(
        svc.acquireLease({ companyId, environmentId, assertCompanyBinding: true }),
      ).rejects.toMatchObject({
        status: 403,
        details: { code: "environment_company_mismatch" },
      });
      // The insert never ran, so the caller holds no lease.
      const leaseRows = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.environmentId, environmentId));
      expect(leaseRows).toHaveLength(0);
    });

    it("acquires when the environment is unbound (instance-global)", async () => {
      const { companyId, environmentId } = await seedSandboxEnvironment("Unbound Sandbox");

      const lease = await svc.acquireLease({ companyId, environmentId, assertCompanyBinding: true });
      expect(lease.status).toBe("active");
      expect(lease.companyId).toBe(companyId);
    });

    it("acquires when the environment is bound to the caller company", async () => {
      const { companyId, environmentId } = await seedSandboxEnvironment("Own Sandbox");
      await bindEnvironmentToCompany(environmentId, companyId);

      const lease = await svc.acquireLease({ companyId, environmentId, assertCompanyBinding: true });
      expect(lease.status).toBe("active");
    });

    it("does not check the binding for callers that omit the flag", async () => {
      const { companyId, environmentId } = await seedSandboxEnvironment("Legacy Path Sandbox");
      const otherCompanyId = randomUUID();
      await db.insert(companies).values({
        id: otherCompanyId,
        name: "Other Co 2",
        issuePrefix: "OTB",
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await bindEnvironmentToCompany(environmentId, otherCompanyId);

      // The heartbeat run path does not set the flag, so the binding check does
      // not run and the lease acquires as before.
      const lease = await svc.acquireLease({ companyId, environmentId });
      expect(lease.status).toBe("active");
    });
  });
});

import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  agentApiKeys, agents, companies, controllerInstances,
  environments, environmentLeases, executionWorkspaces, executionWorkspaceSnapshots,
  heartbeatRuns, issues, projects, projectWorkspaces, workspaceOperations, executionWorkspaceRuntimeLeases,
} from "@paperclipai/db";
import { currentControllerBootId } from "../services/controller-process-identity.js";
import { readIdleSleepSafety } from "../services/idle-sleep-safety.js";
import {
  createIdleSleepDurableWorkHarness,
  emptyLocal,
  getIdleSleepPostgresSupport,
  none,
  now,
  owned,
  ownerId,
  present,
  unknown,
} from "./helpers/idle-sleep-safety-harness.js";

const support = await getIdleSleepPostgresSupport();
if (!support.supported) console.warn(`Skipping idle sleep Postgres tests: ${support.reason}`);
(support.supported ? describe : describe.skip)("idle sleep durable work: workspaces and peers", () => {
  const harness = createIdleSleepDurableWorkHarness("idle-sleep-safety-ws-");
  const { read, seed } = harness;

  async function seedRetainedWorkspace(change: Partial<typeof executionWorkspaces.$inferInsert> = {}) {
    const { companyId } = await seed();
    const [project] = await harness.db.insert(projects).values({ companyId, name: "Fixture project" }).returning();
    const [workspace] = await harness.db.insert(executionWorkspaces).values({
      companyId, projectId: project!.id, name: "Fixture workspace", mode: "isolated_workspace",
      strategyType: "git_worktree", status: "active", providerType: "git_worktree",
      cwd: "/tmp/fixture-retained-worktree", providerRef: "/tmp/fixture-retained-worktree",
      ...change,
    }).returning();
    return workspace!;
  }

  async function seedSavedRemoteWorkspace() {
    const snapshotId = randomUUID();
    const workspace = await seedRetainedWorkspace({ providerType: "cloud_sandbox", metadata: {
      remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 2, snapshotId,
        source: { kind: "empty" }, dirty: false, writerRunId: null, location: null },
    } });
    const [operation] = await harness.db.insert(workspaceOperations).values({
      companyId: workspace.companyId, executionWorkspaceId: workspace.id,
      phase: "remote_workspace_snapshot", status: "succeeded", finishedAt: new Date(now),
    }).returning();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", randomBytes(32), iv);
    const ciphertext = Buffer.concat([cipher.update("fixture snapshot key"), cipher.final()]);
    const key = { scheme: "local_encrypted_v1", iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
    const [snapshot] = await harness.db.insert(executionWorkspaceSnapshots).values({
      id: snapshotId, companyId: workspace.companyId, executionWorkspaceId: workspace.id,
      sourceOperationId: operation!.id, epoch: 1, generation: 1, status: "committed",
      objectKey: `${workspace.companyId}/workspace-snapshots/${workspace.id}/${snapshotId}/fixture`,
      sha256: "a".repeat(64), manifestDigest: "b".repeat(64), byteSize: 4096,
      key,
    }).returning();
    return { workspace, snapshot: snapshot!, operation: operation! };
  }

  it("permits a saved remote workspace without deleting files or inventing cleanup receipts", async () => {
    const { workspace, snapshot, operation } = await seedSavedRemoteWorkspace();
    expect(await read()).toEqual(none);
    expect(await harness.db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).toEqual([workspace]);
    expect(await harness.db.select().from(executionWorkspaceSnapshots).where(eq(executionWorkspaceSnapshots.id, snapshot.id))).toEqual([snapshot]);
    expect(await harness.db.select().from(workspaceOperations).where(eq(workspaceOperations.id, operation.id))).toEqual([operation]);
  });

  async function seedReleasedRemoteLocation() {
    const saved = await seedSavedRemoteWorkspace();
    const { workspace } = saved;
    const [run] = await harness.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, workspace.companyId));
    await harness.db.update(heartbeatRuns).set({ finishedAt: new Date(now) }).where(eq(heartbeatRuns.id, run!.id));
    const [environment] = await harness.db.insert(environments).values({ name: "Remote fixture", driver: "sandbox" }).returning();
    const leaseId = randomUUID(), providerLeaseId = "fixture-remote-allocation", remoteCwd = "/remote/fixture";
    const receipt = { schema: "paperclip.remote-termination.v1", companyId: workspace.companyId,
      runId: run!.id, leaseId, provider: "fixture-remote", providerLeaseId, state: "stopped", confirmedAt: new Date(now).toISOString() };
    const [lease] = await harness.db.insert(environmentLeases).values({
      id: leaseId, companyId: workspace.companyId, environmentId: environment!.id,
      executionWorkspaceId: workspace.id, heartbeatRunId: run!.id,
      provider: "fixture-remote", providerLeaseId, status: "released", cleanupStatus: "success", releasedAt: new Date(now),
      metadata: { remoteCwd, remoteExecutionTermination: receipt },
    }).returning();
    const authority = workspace.metadata!.remoteWorkspace as Record<string, unknown>;
    const metadata = { ...workspace.metadata, remoteWorkspace: { ...authority,
      location: { environmentId: environment!.id, leaseId, providerLeaseId, remoteCwd } } };
    await harness.db.update(executionWorkspaces).set({ metadata }).where(eq(executionWorkspaces.id, workspace.id));
    return { ...saved, workspace: { ...workspace, metadata }, lease: lease!, run: run!, receipt };
  }

  it.each(["stopped", "destroyed"])("permits a saved remote location with its exact released %s receipt", async state => {
    const f = await seedReleasedRemoteLocation();
    await harness.db.update(environmentLeases).set({ metadata: { ...f.lease.metadata,
      remoteExecutionTermination: { ...f.receipt, state } } }).where(eq(environmentLeases.id, f.lease.id));
    expect(await read()).toEqual(none);
    expect((await harness.db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, f.workspace.id)))[0]?.metadata).toEqual(f.workspace.metadata);
  });

  it.each([
    { dirty: true }, { dirty: "false" }, { writerRunId: randomUUID() }, { snapshotId: null },
    { schema: "future.workspace.v1" }, { epoch: 0 }, { epoch: "2" }, { epoch: 1.5 },
    { epoch: 9007199254740992 }, { location: [] }, { futureWorker: true }, { source: { kind: "future" } },
  ])("keeps a remote workspace with unproved authority awake: %j", async change => {
    const { workspace } = await seedSavedRemoteWorkspace();
    await harness.db.update(executionWorkspaces).set({ metadata: { ...workspace.metadata,
      remoteWorkspace: { ...(workspace.metadata!.remoteWorkspace as Record<string, unknown>), ...change } } })
      .where(eq(executionWorkspaces.id, workspace.id));
    expect(await read()).toEqual(present);
  });

  it.each([
    { status: "pending" }, { status: "uploaded" }, { status: "deleted" },
    { companyId: randomUUID() }, { executionWorkspaceId: randomUUID() }, { sourceOperationId: randomUUID() },
    { format: "future.archive.v1" }, { epoch: 3 }, { generation: 0 }, { objectKey: "foreign/object" },
    { sha256: null }, { manifestDigest: null }, { byteSize: 1 }, { key: null },
    { deleteAfter: new Date(now) }, { lastError: "save_unconfirmed" },
  ] satisfies Array<Partial<typeof executionWorkspaceSnapshots.$inferInsert>>)(
    "keeps a remote workspace with an unproved snapshot awake: %j", async change => {
      const { snapshot } = await seedSavedRemoteWorkspace();
      await harness.db.update(executionWorkspaceSnapshots).set(change).where(eq(executionWorkspaceSnapshots.id, snapshot.id));
      expect(await read()).toEqual(present);
    },
  );

  it.each([
    { status: "running" }, { status: "failed" }, { finishedAt: null }, { phase: "future_save" },
    { heartbeatRunId: randomUUID() },
  ])("keeps a remote workspace with an unproved save operation awake: %j", async change => {
    const { operation } = await seedSavedRemoteWorkspace();
    const patch: Partial<typeof workspaceOperations.$inferInsert> = { ...change };
    if (change.heartbeatRunId) {
      const [run] = await harness.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, operation.companyId));
      patch.heartbeatRunId = run!.id;
    }
    await harness.db.update(workspaceOperations).set(patch).where(eq(workspaceOperations.id, operation.id));
    expect(await read()).toEqual(present);
  });

  it.each(["active", "unreleased", "cleanup_failed", "missing_receipt", "wrong_receipt", "wrong_directory", "unfinished_run", "pending_export"])(
    "keeps a saved remote location awake with %s evidence", async kind => {
      const f = await seedReleasedRemoteLocation();
      if (kind === "active") await harness.db.update(environmentLeases).set({ status: "active" }).where(eq(environmentLeases.id, f.lease.id));
      if (kind === "unreleased") await harness.db.update(environmentLeases).set({ releasedAt: null }).where(eq(environmentLeases.id, f.lease.id));
      if (kind === "cleanup_failed") await harness.db.update(environmentLeases).set({ cleanupStatus: "failed" }).where(eq(environmentLeases.id, f.lease.id));
      if (kind === "unfinished_run") await harness.db.update(heartbeatRuns).set({ finishedAt: null }).where(eq(heartbeatRuns.id, f.run.id));
      if (kind === "missing_receipt") await harness.db.update(environmentLeases).set({ metadata: { remoteCwd: "/remote/fixture" } }).where(eq(environmentLeases.id, f.lease.id));
      if (kind === "wrong_receipt") await harness.db.update(environmentLeases).set({ metadata: { ...f.lease.metadata,
        remoteExecutionTermination: { ...f.receipt, leaseId: randomUUID() } } }).where(eq(environmentLeases.id, f.lease.id));
      if (kind === "wrong_directory") await harness.db.update(environmentLeases).set({ metadata: { ...f.lease.metadata, remoteCwd: "/remote/other" } }).where(eq(environmentLeases.id, f.lease.id));
      if (kind === "pending_export") await harness.db.update(environmentLeases).set({ metadata: { ...f.lease.metadata, nativeWorkspaceExportResume: {} } }).where(eq(environmentLeases.id, f.lease.id));
      expect(await read()).toEqual(present);
    },
  );

  it("requires the snapshot source run to finish even when its terminal label is already set", async () => {
    const { workspace, snapshot, operation } = await seedSavedRemoteWorkspace();
    const [run] = await harness.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, workspace.companyId));
    await harness.db.update(executionWorkspaceSnapshots).set({ sourceRunId: run!.id }).where(eq(executionWorkspaceSnapshots.id, snapshot.id));
    await harness.db.update(workspaceOperations).set({ heartbeatRunId: run!.id }).where(eq(workspaceOperations.id, operation.id));
    expect(await read()).toEqual(present);
    await harness.db.update(heartbeatRuns).set({ finishedAt: new Date(now) }).where(eq(heartbeatRuns.id, run!.id));
    expect(await read()).toEqual(none);
  });

  it("requires the exact source operation company and workspace", async () => {
    const saved = await seedSavedRemoteWorkspace();
    const other = await seedSavedRemoteWorkspace();
    await harness.db.update(workspaceOperations).set({ companyId: other.workspace.companyId })
      .where(eq(workspaceOperations.id, saved.operation.id));
    expect(await read()).toEqual(present);
    await harness.db.update(workspaceOperations).set({ companyId: saved.workspace.companyId, executionWorkspaceId: other.workspace.id })
      .where(eq(workspaceOperations.id, saved.operation.id));
    expect(await read()).toEqual(present);
  });

  it("accepts exact host cleanup proof for a released allocation without a run", async () => {
    const f = await seedReleasedRemoteLocation();
    const [stamp] = await harness.db.execute<{ value: string }>(sql`SELECT to_char(updated_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US') AS value FROM environment_leases WHERE id = ${f.lease.id}`);
    const proof = { schema: "paperclip.cleanup-verification.v1", kind: "lease", resourceId: f.lease.id,
      companyId: f.workspace.companyId, environmentId: f.lease.environmentId,
      provider: f.lease.provider, providerLeaseId: f.lease.providerLeaseId, heartbeatRunId: null,
      state: "destroyed", rowUpdatedAt: stamp!.value };
    await harness.db.update(environmentLeases).set({ heartbeatRunId: null, metadata: {
      remoteCwd: "/remote/fixture", paperclipCleanupVerification: proof } }).where(eq(environmentLeases.id, f.lease.id));
    expect(await read()).toEqual(none);
    await harness.db.update(environmentLeases).set({ metadata: { remoteCwd: "/remote/fixture",
      paperclipCleanupVerification: { ...proof, rowUpdatedAt: "not-current" } } }).where(eq(environmentLeases.id, f.lease.id));
    expect(await read()).toEqual(present);
  });

  async function seedUnusedRemoteReservation(pristine = false) {
    const saved = await seedSavedRemoteWorkspace();
    const { workspace } = saved;
    const [run] = await harness.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, workspace.companyId));
    await harness.db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(now), runtimeMode: "legacy",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } }).where(eq(heartbeatRuns.id, run!.id));
    const authority = workspace.metadata!.remoteWorkspace as Record<string, unknown>;
    const metadata = { ...workspace.metadata, remoteWorkspace: { ...authority,
      writerRunId: run!.id, ...(pristine ? { snapshotId: null } : {}) } };
    await harness.db.update(executionWorkspaces).set({ metadata }).where(eq(executionWorkspaces.id, workspace.id));
    if (pristine) {
      await harness.db.delete(executionWorkspaceSnapshots).where(eq(executionWorkspaceSnapshots.id, saved.snapshot.id));
      await harness.db.delete(workspaceOperations).where(eq(workspaceOperations.id, saved.operation.id));
    }
    return { ...saved, workspace: { ...workspace, metadata }, run: run! };
  }

  it.each([false, true])("permits a proved unused reservation after bootstrap ended, pristine=%s", async pristine => {
    const f = await seedUnusedRemoteReservation(pristine);
    expect(await read()).toEqual(none);
    expect((await harness.db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, f.workspace.id)))[0]?.metadata).toEqual(f.workspace.metadata);
  });

  it.each(["started", "unknown_start", "unfinished", "retry", "controller", "wrong_kind", "succeeded"])(
    "keeps an unused-looking reservation awake with %s evidence", async kind => {
      const f = await seedUnusedRemoteReservation(true);
      if (kind === "started" || kind === "unknown_start" || kind === "wrong_kind") {
        await harness.db.update(heartbeatRuns).set({ resultJson: { executionRecovery: {
          kind: kind === "wrong_kind" ? "unknown" : "bootstrap",
          providerWorkStarted: kind === "started" ? true : kind === "unknown_start" ? "false" : false,
        } } }).where(eq(heartbeatRuns.id, f.run.id));
      }
      if (kind === "succeeded") await harness.db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.run.id));
      if (kind === "unfinished") await harness.db.update(heartbeatRuns).set({ finishedAt: null }).where(eq(heartbeatRuns.id, f.run.id));
      if (kind === "retry") await harness.db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.UTC(2099, 0, 1)) }).where(eq(heartbeatRuns.id, f.run.id));
      if (kind === "controller") await harness.db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(Date.UTC(2099, 0, 1)) }).where(eq(heartbeatRuns.id, f.run.id));
      expect(await read()).toEqual(present);
    },
  );

  it("keeps a pristine-looking reservation with retained recovery files awake", async () => {
    const f = await seedUnusedRemoteReservation(true);
    await harness.db.update(executionWorkspaces).set({ metadata: { ...f.workspace.metadata,
      remoteWorkspaceRecoveredFiles: [] } }).where(eq(executionWorkspaces.id, f.workspace.id));
    expect(await read()).toEqual(present);
  });

  it("requires release proof for every allocation of an unused writer", async () => {
    const f = await seedReleasedRemoteLocation();
    await harness.db.update(heartbeatRuns).set({ status: "failed", runtimeMode: "legacy",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } }).where(eq(heartbeatRuns.id, f.run.id));
    await harness.db.update(executionWorkspaces).set({ metadata: { ...f.workspace.metadata, remoteWorkspace: {
      ...(f.workspace.metadata.remoteWorkspace as Record<string, unknown>), writerRunId: f.run.id,
    } } }).where(eq(executionWorkspaces.id, f.workspace.id));
    expect(await read()).toEqual(none);
    const [otherLease] = await harness.db.insert(environmentLeases).values({ companyId: f.workspace.companyId,
      environmentId: f.lease.environmentId, heartbeatRunId: f.run.id, provider: "fixture-remote",
      providerLeaseId: "fixture-other-allocation", status: "released", cleanupStatus: "success", releasedAt: new Date(now),
    }).returning();
    expect(await read()).toEqual(present);
    await harness.db.delete(environmentLeases).where(eq(environmentLeases.id, otherLease!.id));
    expect(await read()).toEqual(none);
  });

  it.each(["saved", "pristine"])("accepts a known git source recipe with %s remote state", async kind => {
    const f = await seedUnusedRemoteReservation(kind === "pristine");
    const authority = f.workspace.metadata.remoteWorkspace as Record<string, unknown>;
    await harness.db.update(executionWorkspaces).set({ metadata: { ...f.workspace.metadata,
      remoteWorkspace: { ...authority, source: { kind: "git", repoUrl: "fixture-repository", ref: null } } } })
      .where(eq(executionWorkspaces.id, f.workspace.id));
    expect(await read()).toEqual(none);
    await harness.db.update(executionWorkspaces).set({ metadata: { ...f.workspace.metadata,
      remoteWorkspace: { ...authority, source: { kind: "git" } } } }).where(eq(executionWorkspaces.id, f.workspace.id));
    expect(await read()).toEqual(present);
  });

  it("does not ignore a foreign allocation bound to an unused writer", async () => {
    const f = await seedUnusedRemoteReservation(true);
    const other = await seed();
    const [environment] = await harness.db.insert(environments).values({ name: "Foreign fixture", driver: "sandbox" }).returning();
    await harness.db.insert(environmentLeases).values({ companyId: other.companyId, environmentId: environment!.id,
      heartbeatRunId: f.run.id, provider: "fixture-remote", providerLeaseId: "foreign-allocation",
      status: "released", cleanupStatus: "success", releasedAt: new Date(now) });
    expect(await read()).toEqual(present);
  });

  it("keeps a saved archive with an empty key object awake", async () => {
    const { snapshot } = await seedSavedRemoteWorkspace();
    await harness.db.update(executionWorkspaceSnapshots).set({ key: {} }).where(eq(executionWorkspaceSnapshots.id, snapshot.id));
    expect(await read()).toEqual(present);
  });

  it.each([
    { scheme: "future_encryption" }, { iv: null }, { iv: "" }, { iv: "not-base64" },
    { tag: null }, { tag: "" }, { tag: "too-short" },
    { ciphertext: null }, { ciphertext: "" }, { ciphertext: "not-base64" },
  ])("keeps a saved archive with malformed encryption material awake: %j", async change => {
    const { snapshot } = await seedSavedRemoteWorkspace();
    await harness.db.update(executionWorkspaceSnapshots).set({ key: { ...snapshot.key, ...change } })
      .where(eq(executionWorkspaceSnapshots.id, snapshot.id));
    expect(await read()).toEqual(present);
  });

  it.each(["local_fs", "git_worktree"].flatMap(providerType =>
    ["active", "idle", "in_review", "archived"].map(status => ({ providerType, status }))))(
    "permits a passive local directory without removing retained data: %j", async ({ providerType, status }) => {
      const metadata = { config: {
        environmentId: randomUUID(), provisionCommand: null, runtimeProvisionCommand: null,
        teardownCommand: null, cleanupCommand: null, workspaceRuntime: null,
        desiredState: null, serviceStates: null,
      }, retainedFixture: true };
      const strategyType = providerType === "local_fs" ? "project_primary" : "git_worktree";
      const workspace = await seedRetainedWorkspace({ providerType, strategyType, status, metadata, cleanupEligibleAt: new Date(Date.UTC(2099, 0, 1)) });
      expect(await read()).toEqual(none);
      expect(await harness.db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id)))
        .toMatchObject([{ status, metadata, cwd: workspace.cwd, cleanupEligibleAt: workspace.cleanupEligibleAt }]);
    },
  );

  it.each([null, {}, { config: null }, { config: {} }, { config: { desiredState: "stopped", serviceStates: {} } }])(
    "permits passive local configuration: %j", async metadata => {
      await seedRetainedWorkspace({ metadata });
      expect(await read()).toEqual(none);
    },
  );

  it.each([
    { providerType: "cloud_sandbox" }, { providerType: "future_provider" },
    { strategyType: "adapter_managed" }, { strategyType: "future_strategy" },
    { mode: "future_mode" },
    { providerRef: "another-resource" }, { status: "cleanup_failed" }, { status: "future_state" },
    { cleanupEligibleAt: new Date(now) }, { metadata: { reopenPendingConsumption: true } },
    { metadata: { reopenPendingConsumption: "unknown" } },
    { metadata: { config: [] } }, { metadata: { config: "malformed" } },
    { metadata: { config: { workspaceRuntime: {} } } },
    { metadata: { config: { workspaceRuntime: { services: [] } } } },
    { metadata: { config: { desiredState: "running" } } },
    { metadata: { config: { desiredState: "manual" } } },
    { metadata: { config: { serviceStates: { web: "stopped" } } } },
    { metadata: { config: { provisionCommand: "echo fixture" } } },
    { metadata: { config: { runtimeProvisionCommand: "echo fixture" } } },
    { metadata: { config: { teardownCommand: "echo fixture" } } },
    { metadata: { config: { cleanupCommand: "echo fixture" } } },
    { metadata: { config: { futureWorker: true } } },
  ])("retains a directory with work or unfamiliar state: %j", async change => {
    await seedRetainedWorkspace(change);
    expect(await read()).toEqual(present);
  });

  it("fails closed for malformed directory metadata", async () => {
    const workspace = await seedRetainedWorkspace();
    await harness.db.execute(sql`UPDATE execution_workspaces SET metadata = '[]'::jsonb WHERE id = ${workspace.id}`);
    expect(await read()).toEqual(present);
  });

  it("retains a shared directory that can inherit project runtime configuration", async () => {
    const workspace = await seedRetainedWorkspace();
    const [projectWorkspace] = await harness.db.insert(projectWorkspaces).values({
      companyId: workspace.companyId, projectId: workspace.projectId!, name: "Shared fixture",
      metadata: { runtimeConfig: { workspaceRuntime: { services: [] } } },
    }).returning();
    await harness.db.update(executionWorkspaces).set({ mode: "shared_workspace", projectWorkspaceId: projectWorkspace!.id })
      .where(eq(executionWorkspaces.id, workspace.id));
    expect(await read()).toEqual(present);
  });

  it("retains a local directory with an unfinished operation", async () => {
    const workspace = await seedRetainedWorkspace();
    await harness.db.insert(workspaceOperations).values({ companyId: workspace.companyId, executionWorkspaceId: workspace.id, phase: "cleanup", status: "running" });
    expect(await read()).toEqual(present);
  });

  it("retains a local directory with a runtime owner", async () => {
    const workspace = await seedRetainedWorkspace();
    await harness.db.insert(executionWorkspaceRuntimeLeases).values({
      companyId: workspace.companyId, executionWorkspaceId: workspace.id,
      ownerKey: "fixture-owner", lastAction: "use", expiresAt: new Date(Date.UTC(2099, 0, 1)),
    });
    expect(await read()).toEqual(present);
  });

  it("blocks externally usable agent keys until revoked", async () => {
    const { companyId, agentId } = await seed();
    const [key] = await harness.db.insert(agentApiKeys).values({ companyId, agentId, name: "Fixture", keyHash: "fixture-not-a-key" }).returning();
    expect(await read()).toEqual(present);
    await harness.db.update(agentApiKeys).set({ revokedAt: new Date(now) }).where(eq(agentApiKeys.id, key!.id));
    expect(await read()).toEqual(none);
  });

  it("checks every company in the instance", async () => {
    await seed();
    const otherId = randomUUID();
    await harness.db.insert(companies).values({ id: otherId, name: "Other company", issuePrefix: "OTHER" });
    await harness.db.insert(issues).values({ companyId: otherId, title: "Pending work", status: "todo" });
    expect(await read()).toEqual(present);
  });

  it("blocks enabled plugins even without declared jobs or webhooks", async () => {
    await harness.db.execute(sql`INSERT INTO plugins (plugin_key, package_name, version, manifest_json)
      VALUES ('demo.on-demand', 'demo-plugin', '1.0.0', '{}'::jsonb)`);
    expect(await read()).toEqual(present);
    await harness.db.execute(sql`UPDATE plugins SET status = 'disabled'`);
    expect(await read()).toEqual(none);
  });

  it("accepts only exact worker drain receipts and still checks durable work", async () => {
    const [{ id }] = await harness.db.execute<{ id: string }>(sql`INSERT INTO plugins (plugin_key, package_name, version, manifest_json)
      VALUES ('demo.idle', 'demo-idle', '1.0.0', '{}'::jsonb) RETURNING id`);
    const inspect = vi.fn(async () => ({ backgroundWork: "none" as const, pluginIds: [id!] }));
    const scan = () => readIdleSleepSafety(harness.db, owned, () => now, ownerId, emptyLocal, inspect);
    expect(await scan()).toEqual(none);
    expect(inspect).toHaveBeenCalledWith({ ownerId, expiresAt: owned().expiresAt!.getTime() });
    await harness.db.execute(sql`INSERT INTO plugins (plugin_key, package_name, version, manifest_json)
      VALUES ('demo.unknown', 'demo-unknown', '1.0.0', '{}'::jsonb)`);
    expect(await scan()).toEqual(present);
    await harness.db.execute(sql`UPDATE plugins SET status = 'disabled' WHERE plugin_key = 'demo.unknown'`);
    const { companyId } = await seed();
    await harness.db.insert(issues).values({ companyId, title: "Still pending", status: "todo" });
    expect(await scan()).toEqual(present);
  });

  it("blocks sleep while a peer controller instance holds an active work lease", async () => {
    await harness.db.insert(controllerInstances).values({
      bootId: `peer-active-${randomUUID()}`,
      processSpace: "shared-container-space",
      pid: 9001,
      leaseExpiresAt: sql`now() + interval '90 seconds'`,
    });
    try {
      expect(await read()).toEqual(present);
      const diagnosed = await readIdleSleepSafety(
        harness.db, owned, () => now, ownerId, emptyLocal, undefined, undefined, false, false, { collectDiagnostics: true },
      );
      expect(diagnosed.backgroundWork).toBe("present");
      expect(diagnosed.diagnostics?.complete).toBe(true);
      expect(diagnosed.diagnostics?.checks).toContainEqual({
        reason: "controller_instances.peer_active_lease",
        state: "present",
      });
    } finally {
      await harness.db.delete(controllerInstances);
    }
  });

  it("allows sleep for the current boot and for idle, expired, stopped, or fenced peer controller rows", async () => {
    await harness.db.insert(controllerInstances).values([
      // Current boot with a live work lease must not self-deadlock its own drain inspection.
      {
        bootId: currentControllerBootId(),
        processSpace: "shared-container-space",
        pid: process.pid,
        leaseExpiresAt: sql`now() + interval '90 seconds'`,
      },
      // Idle sibling boot registered by run-start-handover (lease_expires_at = now(), future dispatch lease).
      {
        bootId: `peer-idle-handover-${randomUUID()}`,
        processSpace: "shared-container-space",
        pid: 9002,
        leaseExpiresAt: sql`now()`,
        dispatchingAt: sql`now()`,
        dispatchLeaseExpiresAt: sql`now() + interval '20 seconds'`,
      },
      // Sibling boot whose work settled and lease lapsed.
      {
        bootId: `peer-expired-${randomUUID()}`,
        processSpace: "shared-container-space",
        pid: 9003,
        leaseExpiresAt: sql`now() - interval '1 second'`,
      },
      // Cleanly stopped sibling boot whose previous lease TTL has not elapsed yet.
      {
        bootId: `peer-stopped-${randomUUID()}`,
        processSpace: "shared-container-space",
        pid: 9004,
        leaseExpiresAt: sql`now() + interval '90 seconds'`,
        stoppedAt: sql`now()`,
      },
      // Fenced sibling boot whose previous lease TTL has not elapsed yet.
      {
        bootId: `peer-fenced-${randomUUID()}`,
        processSpace: "shared-container-space",
        pid: 9005,
        leaseExpiresAt: sql`now() + interval '90 seconds'`,
        fencedAt: sql`now()`,
        fencedByEpoch: 999,
      },
    ]);
    try {
      expect(await read()).toEqual(none);
      const diagnosed = await readIdleSleepSafety(
        harness.db, owned, () => now, ownerId, emptyLocal, undefined, undefined, false, false, { collectDiagnostics: true },
      );
      expect(diagnosed.backgroundWork).toBe("none");
      expect(diagnosed.diagnostics?.complete).toBe(true);
      expect(diagnosed.diagnostics?.checks).toContainEqual({
        reason: "controller_instances.peer_active_lease",
        state: "none",
      });
    } finally {
      await harness.db.delete(controllerInstances);
    }
  });

  it("fails closed when the installed schema is older than the report", async () => {
    await harness.db.execute(sql`ALTER TABLE heartbeat_runs RENAME COLUMN cost_accounting_pending TO hidden_pending`);
    try { expect(await read()).toEqual(unknown); }
    finally { await harness.db.execute(sql`ALTER TABLE heartbeat_runs RENAME COLUMN hidden_pending TO cost_accounting_pending`); }
  });
});

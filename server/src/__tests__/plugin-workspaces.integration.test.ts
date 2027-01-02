import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES, PluginWorkspaceOperationError, workspaceOperationErrorData } from "@paperclipai/plugin-sdk";
import { isPluginWorkspaceReplay } from "../services/plugin-workspace-replay-context.js";
import { createPluginWorkspaceFixture } from "./helpers/plugin-workspaces.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  createDb,
  subscribeDatabaseWork,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  issueWorkProducts,
  plugins,
  pluginCompanySettings,
  workspaceOperations,
} from "@paperclipai/db";
import {
  callWorkspaceProvider,
  preparePluginWorkspace,
  inspectPluginWorkspace,
  finalizePluginWorkspace,
  removePluginWorkspace,
  type WorkspaceWorkers,
} from "../services/plugin-workspaces.js";
import { verifyRetryWorkspace } from "../services/fresh-workspace-continuation.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { environmentService } from "../services/environments.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { selectHeartbeatEnvironment } from "../services/heartbeat/environment-selection.js";
import { agents, projects } from "@paperclipai/db";
import { WorkspaceProviderFailureError } from "../services/workspace-provider-failure.js";
import { findPluginWorkerUnavailableError, PluginWorkerUnavailableError } from "../services/plugin-worker-unavailable-error.js";
import { pluginRegistryService } from "../services/plugin-registry.js";
import { projectService } from "../services/projects.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { withExecutionWorkspaceLifecycleLock } from "../services/execution-workspace-lifecycle-lock.js";
import { continuesAutomatically } from "../services/continuation-cause.js";
import { NON_RETRYABLE_PREFLIGHT_FAILURE_CODES } from "../services/heartbeat/run-lifecycle.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)(
  "plugin workspace ownership",
  () => {
    let db: ReturnType<typeof createDb>,
      stopDb: (() => Promise<void>) | undefined;
    beforeAll(async () => {
      const started =
        await startEmbeddedPostgresTestDatabase("plugin-workspaces");
      db = createDb(started.connectionString, { maxConnections: 1 });
      stopDb = started.cleanup;
    });
    afterAll(async () => {
      await db?.$client.end();
      await stopDb?.();
    });
    const fixture = (companyId?: string) =>
      createPluginWorkspaceFixture(db, companyId);
    const collidingReservation = async () => {
      const f = await fixture();
      const original = (await preparePluginWorkspace(db, f.workers, f.input))!;
      const { workspaceProvider: _binding, workspaceProviderBaseSha: _base, ...metadata } = original.metadata!;
      const [stuck] = await db.insert(executionWorkspaces).values({
        companyId: f.companyId, projectId: f.input.projectId, projectWorkspaceId: f.input.projectWorkspaceId,
        sourceIssueId: f.issueId, mode: original.mode, strategyType: original.strategyType,
        name: original.name, branchName: original.branchName, repoUrl: original.repoUrl, baseRef: original.baseRef,
        providerType: "plugin", metadata,
      }).returning();
      await db.update(issues).set({ executionWorkspaceId: stuck.id }).where(eq(issues.id, f.issueId));
      return { f, original, stuck };
    };
    it.each(["ready", "lost_reply", "unconfirmed", "transport", "worker_lookup", "live_writer", "older_retained", "unsupported"] as const)(
      "verifies the same checkout before choosing a fresh retry (%s)", async (state) => {
        const f = await fixture();
        const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
        if (state !== "unsupported") await db.update(plugins).set({ manifestJson: {
          ...plugin.manifestJson, workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, workspaceVerificationVersion: 1 },
        } }).where(eq(plugins.id, f.pluginId));
        if (state === "lost_reply") {
          f.lose();
          await expect(preparePluginWorkspace(db, f.workers, f.input)).rejects.toThrow();
        } else {
          await preparePluginWorkspace(db, f.workers, f.input);
        }
        const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
        const workspaceId = task.executionWorkspaceId!;
        await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
        if (state !== "lost_reply") await db.insert(environmentLeases).values({
          companyId: f.companyId, issueId: f.issueId, heartbeatRunId: f.runId,
          provider: "plugin:test:tasks", executionWorkspaceId: workspaceId, leasePolicy: "ephemeral",
          status: state === "live_writer" ? "active" : "released",
          releasedAt: state === "live_writer" ? null : new Date(),
        });
        if (state === "older_retained") {
          const [older] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.input.agentId,
            issueId: f.issueId, status: "succeeded", finishedAt: new Date() }).returning();
          await db.insert(environmentLeases).values({
            companyId: f.companyId, issueId: f.issueId, heartbeatRunId: older.id,
            provider: "plugin:test:tasks", executionWorkspaceId: workspaceId, leasePolicy: "reuse_by_environment",
            status: "retained", releasedAt: null,
          });
        }
        const retryIntentId = randomUUID();
        const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.input.agentId,
          issueId: f.issueId, status: "running", contextSnapshot: { taskRetryRequestId: retryIntentId },
        }).returning();
        const fresh = { mode: "fresh_isolated_workspace" as const, retryIntentId, sourceRunId: f.runId, retainedSourceIds: [] };
        const call = vi.fn<WorkspaceWorkers["call"]>(async (...args) => {
          const result = await f.workers.call(...args) as { kind: string };
          if (state === "transport") throw new Error("connection closed");
          if (state === "unconfirmed") throw new JsonRpcCallError({
            code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
            message: "checkout incomplete",
            data: workspaceOperationErrorData(new PluginWorkspaceOperationError("binding_mismatch")),
          });
          return { ...result, created: false };
        });
        const workers: WorkspaceWorkers = {
          getWorker: (pluginId) => {
            if (state === "worker_lookup") throw new Error("worker lookup timed out");
            const worker = f.workers.getWorker(pluginId);
            return worker && { ...worker, supportedMethods: ["workspaceOperation", "workspacePrepare"] };
          },
          call,
        };
        const verificationStarted = Date.now();
        const result = verifyRetryWorkspace(db, workers, retry, f.issueId, null, fresh);
        if (state === "transport" || state === "worker_lookup") {
          if (state === "transport") await expect(result).rejects.toMatchObject({ kind: "transport", retryable: true });
          else await expect(result).rejects.toThrow("worker lookup timed out");
          return;
        }
        const verified = state === "ready" || state === "lost_reply";
        expect(await result).toEqual(verified
          ? { mode: "reuse_issue_workspace", retryIntentId, sourceRunId: f.runId, workspaceId, cwd: null }
          : fresh);
        expect(f.calls.slice(1)).toHaveLength(["live_writer", "older_retained", "unsupported"].includes(state) ? 0 : 1);
        if (f.calls.length > 1) {
          expect(call).toHaveBeenCalledExactlyOnceWith(f.pluginId, "workspaceOperation", expect.objectContaining({
            executionWorkspaceId: workspaceId, runId: retry.id, operation: expect.objectContaining({ verifyExisting: true }),
          }), 65_000);
          const deadline = Date.parse(f.calls[1].deadline);
          expect(deadline).toBeGreaterThanOrEqual(verificationStarted + 60_000);
          expect(deadline).toBeLessThanOrEqual(Date.now() + 60_000);
        }
        const [retained] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspaceId));
        expect(retained.providerRef).toBe(`checkout:${workspaceId}`);
      });

    it("sends the run's own-driver environment only to a provider that declares it", async () => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      const declare = (workspaceEnvironmentVersion?: 1) => db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", configSchema: { type: "object" }, supportsTasks: true }],
        workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, workspaceVerificationVersion: 1,
          ...(workspaceEnvironmentVersion ? { workspaceEnvironmentVersion } : {}) },
      } }).where(eq(plugins.id, f.pluginId));
      await declare(1);
      const [row] = await db.insert(environments).values({ name: `Snapshot tasks ${f.pluginId}`, driver: "plugin", status: "active",
        config: { pluginKey: plugin.pluginKey, driverKey: "tasks", driverConfig: { snapshot: "base", cpu: 2 } } }).returning();
      const environment = { ...row, driver: "plugin" as const };
      const expected = { id: row.id, driverKey: "tasks", config: { snapshot: "base", cpu: 2 } };

      const prepared = await preparePluginWorkspace(db, f.workers, { ...f.input, environment });
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0].environment).toEqual(expected);
      // Retry verification of the retained checkout carries the same environment.
      await preparePluginWorkspace(db, f.workers, { ...f.input, environment, existingWorkspaceId: prepared!.id, verifyExisting: true });
      expect(f.calls[1]).toMatchObject({ environment: expected, operation: { verifyExisting: true } });

      const operation = f.calls[0].operation;
      const send = async (selected: Parameters<typeof callWorkspaceProvider>[2]["environment"]) => {
        await callWorkspaceProvider(db, f.workers, { workspace: prepared!, runId: f.runId, agentId: f.input.agentId,
          environment: selected, operation });
        return f.calls.at(-1)!;
      };
      const withEnvironment = await send(environment);
      expect(withEnvironment.environment).toEqual(expected);
      const without = await send(undefined);
      expect(without).not.toHaveProperty("environment");
      // The environment is context only; the operation identity does not change.
      expect(withEnvironment.operationId).toBe(without.operationId);
      expect(await send({ ...environment, config: { pluginKey: plugin.pluginKey, driverKey: "tasks" } }))
        .toMatchObject({ environment: { id: row.id, driverKey: "tasks", config: {} } });
      for (const omitted of [
        { ...environment, config: { ...environment.config, pluginKey: "other.plugin" } },
        { ...environment, config: { pluginKey: plugin.pluginKey, driverConfig: { snapshot: "base" } } },
        { id: row.id, driver: "local" as const, config: {} },
        { id: row.id, driver: "sandbox" as const, config: { provider: "e2b", pluginKey: plugin.pluginKey, driverKey: "tasks" } },
        null,
      ]) {
        const request = await send(omitted);
        expect(request).not.toHaveProperty("environment");
        expect(request.operationId).toBe(without.operationId);
      }

      await declare();
      const undeclared = await send(environment);
      expect(undeclared).not.toHaveProperty("environment");
      expect(undeclared.operationId).toBe(without.operationId);
    });

    it("polls bounded requests using the provider's advertised preparation deadline", async () => {
      const f = await fixture();
      const deadline = new Date(Date.now() + 30_000).toISOString();
      const phases: string[] = [];
      const workers = {
        getWorker: () => ({ supportedMethods: ["workspaceOperation", "workspacePrepare"] }),
        call: async (pluginId: string, method: string, params: any, timeout: number) => {
          expect(method).toBe("workspacePrepare");
          expect(timeout).toBeLessThanOrEqual(15_000);
          phases.push(params.phase);
          if (params.phase === "submit") return { kind: "pending", deadline };
          expect(params.deadline).toBe(deadline);
          if (phases.length === 2) throw new Error("lost status reply");
          const { phase: _phase, ...original } = params;
          return f.workers.call(pluginId, "workspaceOperation", original);
        },
      } as unknown as WorkspaceWorkers;
      expect(await preparePluginWorkspace(db, workers, f.input)).toBeTruthy();
      expect(phases).toEqual(["submit", "poll", "poll"]);
      expect(f.calls).toHaveLength(1);
    });

    it("stops preparation at the provider deadline before issuing a poll", async () => {
      const f = await fixture();
      const workers = {
        getWorker: () => ({ supportedMethods: ["workspaceOperation", "workspacePrepare"] }),
        call: async (_pluginId: string, method: string, params: { phase: string }) => {
          expect(method).toBe("workspacePrepare");
          expect(params.phase).toBe("submit");
          return { kind: "pending", deadline: new Date(Date.now() - 1).toISOString() };
        },
      } as unknown as WorkspaceWorkers;
      await expect(preparePluginWorkspace(db, workers, f.input)).rejects.toMatchObject({
        kind: "provider", reason: "deadline_exceeded", retryable: true,
      });
    });

    it("rejects an oversized provider deadline before it can retain the workspace lifecycle lock", async () => {
      const f = await fixture();
      const workers = {
        getWorker: () => ({ supportedMethods: ["workspaceOperation", "workspacePrepare"] }),
        call: async (_pluginId: string, method: string, params: { phase: string }) => {
          expect(method).toBe("workspacePrepare");
          expect(params.phase).toBe("submit");
          return { kind: "pending", deadline: "2099-01-01T00:00:00Z" };
        },
      } as unknown as WorkspaceWorkers;
      await expect(preparePluginWorkspace(db, workers, f.input)).rejects.toMatchObject({
        kind: "provider", reason: "unsupported_operation", retryable: false,
      });
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(task?.executionWorkspaceId).toBeTruthy();
      expect(await preparePluginWorkspace(db, f.workers, { ...f.input, existingWorkspaceId: task!.executionWorkspaceId })).toBeTruthy();
    });

    it.each([
      ["missing", undefined],
      ["stopped", { status: "stopped", supportedMethods: [] }],
      ["starting", { status: "starting", supportedMethods: [] }],
    ] as const)("retries preparation when the ready provider's worker is %s, before sending a request", async (_state, worker) => {
      const f = await fixture();
      const workers = { getWorker: () => worker, call: f.workers.call.bind(f.workers) } as unknown as WorkspaceWorkers;
      const failure = await preparePluginWorkspace(db, workers, f.input).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(WorkspaceProviderFailureError);
      expect((failure as WorkspaceProviderFailureError).summary()).toEqual({ kind: "worker_unavailable", reason: null, retryable: true });
      expect(findPluginWorkerUnavailableError(failure)).toBeInstanceOf(PluginWorkerUnavailableError);
      expect(f.calls).toHaveLength(0);
    });
    it("keeps a running worker without workspace operations an unavailable provider", async () => {
      const f = await fixture();
      const workers = { getWorker: () => ({ status: "running", supportedMethods: [] }), call: f.workers.call.bind(f.workers) } as unknown as WorkspaceWorkers;
      const failure = await preparePluginWorkspace(db, workers, f.input).then(() => null, (error: unknown) => error);
      expect(failure).not.toBeInstanceOf(WorkspaceProviderFailureError);
      expect((failure as Error).message).toBe("The workspace storage plugin is unavailable");
      expect(f.calls).toHaveLength(0);
    });
    it.each([1, undefined])("gates recovery hints by provider capability (%s)", async (version) => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, recoveryPullRequestVersion: version as 1 | undefined } } }).where(eq(plugins.id, f.pluginId));
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      const recoveryPullRequest = { number: 42, headSha: "a".repeat(40) };
      await inspectPluginWorkspace(db, f.workers, workspace!, recoveryPullRequest);
      expect(f.calls.at(-1).operation.recoveryPullRequest).toEqual(version === 1 ? recoveryPullRequest : undefined);
      let freshInspectionCompleted = false;
      await expect(removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40), recoveryPullRequest, async () => {
        freshInspectionCompleted = f.calls.at(-1).operation.kind === "inspect";
        throw new Error("delivery changed");
      })).rejects.toThrow("delivery changed");
      expect(freshInspectionCompleted).toBe(true);
      const [unchanged] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      expect(unchanged.metadata?.workspaceProviderRemoval).toBeUndefined();
      f.loseRemoval();
      await expect(removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40), recoveryPullRequest)).rejects.toThrow();
      const [pending] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      expect((pending.metadata?.workspaceProviderRemoval as { operation: { recoveryPullRequest?: unknown } }).operation.recoveryPullRequest)
        .toEqual(version === 1 ? recoveryPullRequest : undefined);
      await removePluginWorkspace(db, f.workers, pending, "a".repeat(40), recoveryPullRequest, async () => { throw new Error("must not reauthorize pending removal"); });
      expect(f.calls.at(-1).operation.recoveryPullRequest).toEqual(version === 1 ? recoveryPullRequest : undefined);
    });
    it.each([1, undefined])("replays a lost removal acknowledgement unchanged after capability flip (%s)", async (version) => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      const setCapability = (recoveryPullRequestVersion: 1 | undefined) => db.update(plugins).set({ manifestJson: {
        ...plugin.manifestJson, workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, recoveryPullRequestVersion },
      } }).where(eq(plugins.id, f.pluginId));
      await setCapability(version as 1 | undefined);
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      f.loseRemoval();
      await expect(removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40), { number: 42, headSha: "a".repeat(40) })).rejects.toThrow();
      const first = f.calls.at(-1);
      await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, f.pluginId));
      const count = f.calls.length;
      await expect(removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40))).rejects.toThrow("unavailable");
      expect(f.calls).toHaveLength(count);
      await db.update(plugins).set({ status: "ready" }).where(eq(plugins.id, f.pluginId));
      await setCapability(version === 1 ? undefined : 1);
      const [pending] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      await removePluginWorkspace(db, f.workers, pending, "a".repeat(40));
      expect(f.calls.at(-1).operation).toEqual(first.operation);
      expect(f.calls.at(-1).operationId).toBe(first.operationId);
      expect(pending.metadata?.workspaceProviderRemoval).toMatchObject({ operation: first.operation, operationId: first.operationId });
      const [removed] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      expect(removed.metadata?.workspaceProviderRemoved).toBe(true);
    });
    it.each(["legacy", "ambiguous", "mismatched"] as const)("fails closed for uncertain removal identities (%s)", async (identity) => {
      const hint = identity !== "legacy";
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, recoveryPullRequestVersion: 1 } } }).where(eq(plugins.id, f.pluginId));
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      f.loseRemoval();
      await expect(removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40), hint ? { number: 42, headSha: "a".repeat(40) } : undefined)).rejects.toThrow();
      const first = f.calls.at(-1);
      const [pending] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      const intent = pending.metadata!.workspaceProviderRemoval as Record<string, unknown>;
      if (identity === "mismatched") intent.operationId = "0".repeat(64);
      else delete intent.operationId;
      await db.update(executionWorkspaces).set({ metadata: { ...pending.metadata, workspaceProviderRemoval: intent } }).where(eq(executionWorkspaces.id, pending.id));
      if (hint) {
        const count = f.calls.length;
        await expect(removePluginWorkspace(db, f.workers, pending, "a".repeat(40))).rejects.toThrow(identity === "ambiguous" ? "identity is ambiguous" : "identity does not match");
        expect(f.calls).toHaveLength(count);
      } else {
        await removePluginWorkspace(db, f.workers, pending, "a".repeat(40));
        expect(f.calls.at(-1).operationId).toBe(first.operationId);
        expect(f.calls.at(-1).operation).toEqual(first.operation);
      }
    });
    it.each(["refs/heads/main", null, undefined])("persists the actual prepared destination (%s)", async (destinationRef) => {
      const f = await fixture();
      const workers: WorkspaceWorkers = { ...f.workers, call: async (...args: Parameters<typeof f.workers.call>) => {
        const result = await f.workers.call(...args) as { kind?: string };
        return result.kind === "prepared" ? { ...result, ...(destinationRef !== undefined ? { destinationRef } : {}) } : result;
      } };
      const workspace = await preparePluginWorkspace(db, workers, f.input);
      expect(workspace!.metadata?.workspaceProviderDestinationRef).toBe(destinationRef);
    });
    it.each([true, undefined])("wakes parked cleanup when a provider upgrade enables ancestry (%s)", async (supportsMergeAncestry) => {
      const f = await fixture();
      await preparePluginWorkspace(db, f.workers, f.input);
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, supportsMergeAncestry: false } } }).where(eq(plugins.id, f.pluginId));
      await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issueId));
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.runId));
      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
        workspaceReaperCooldownDays: 0,
        pluginWorkspaceIdleExpirationMs: null,
      });
      await svc.sweepTerminalWorkspaces(100);
      expect(await svc.nextTerminalWorkspaceSweepAt()).toBeNull();
      expect(f.calls.some(call => call.operation.kind === "inspect")).toBe(false);
      const events: string[] = [];
      const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, (event, hints) => {
        events.push(event);
        if (event === "settled") svc.terminalWorkspaceWorkSettled(hints);
      });
      try {
        await pluginRegistryService(db).update(f.pluginId, { manifest: { ...plugin.manifestJson,
          workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, supportsMergeAncestry } } });
        expect(events).toEqual(["intent", "settled"]);
      } finally { unsubscribe(); }
      await svc.sweepTerminalWorkspaces(100);
      expect(f.calls.some(call => call.operation.kind === "inspect")).toBe(true);
      expect(f.calls.some(call => call.operation.kind === "remove")).toBe(true);
    });
    it("wakes cleanup only for provider contract changes and activation", async () => {
      const f = await fixture();
      const registry = pluginRegistryService(db);
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      const events: string[] = [];
      const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, event => events.push(event));
      try {
        await registry.update(f.pluginId, { manifest: { ...plugin.manifestJson, description: "Updated description" } });
        await registry.updateStatus(f.pluginId, { status: "disabled" });
        expect(events).toEqual([]);
        await registry.updateStatus(f.pluginId, { status: "ready" });
        expect(events.splice(0)).toEqual(["intent", "settled"]);
        await registry.updateStatus(f.pluginId, { status: "ready" });
        await registry.upsertCompanySettings(f.pluginId, f.companyId, { enabled: false, settingsJson: {} });
        expect(events).toEqual([]);
        await registry.upsertCompanySettings(f.pluginId, f.companyId, { enabled: true, settingsJson: {} });
        expect(events.splice(0)).toEqual(["intent", "settled"]);
        await registry.upsertCompanySettings(f.pluginId, f.companyId, { enabled: true, settingsJson: {} });
        expect(events).toEqual([]);
        await db.transaction(async tx => {
          await pluginRegistryService(tx as unknown as typeof db).update(f.pluginId, {
            manifest: { ...plugin.manifestJson, workspaceProvider: undefined },
          });
          expect(events).toEqual(["intent"]);
        });
        expect(events.splice(0)).toEqual(["intent", "settled"]);
        await registry.updateStatus(f.pluginId, { status: "disabled" });
        await registry.updateStatus(f.pluginId, { status: "ready" });
        await registry.update(f.pluginId, { manifest: { ...plugin.manifestJson, workspaceProvider: undefined, description: "Other plugin" } });
        expect(events).toEqual([]);
      } finally { unsubscribe(); }
    });
    it("keeps storage idle without a settled completion HEAD, even with a recorded PR", async () => {
      const f = await fixture();
      await preparePluginWorkspace(db, f.workers, f.input);
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, supportsMergeAncestry: false } } }).where(eq(plugins.id, f.pluginId));
      await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issueId));
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.runId));
      await db.insert(issueWorkProducts).values({ companyId: f.companyId, issueId: f.issueId,
        type: "pull_request", provider: "github", title: "Work", status: "active",
        url: "https://github.com/example/repo/pull/1" });
      const options = {
        pluginWorkerManager: f.workers,
        workspaceReaperCooldownDays: 0,
        pluginWorkspaceIdleExpirationMs: null,
        resolveWorkspaceDelivery: async () => { throw new Error("No delivery lookup without a completion HEAD"); },
      };
      const svc = executionWorkspaceService(db, options);
      await svc.sweepTerminalWorkspaces(100);
      expect(f.calls.some(call => call.operation.kind === "inspect")).toBe(false);
      expect(await svc.nextTerminalWorkspaceSweepAt()).toBeNull();
      svc.terminalWorkspaceWorkSettled(new Set([`issue:${randomUUID()}`]));
      await svc.sweepTerminalWorkspaces(100);
      expect(await svc.nextTerminalWorkspaceSweepAt()).toBeNull();
      await executionWorkspaceService(db, options).sweepTerminalWorkspaces(100);
      expect(f.calls.some(call => call.operation.kind === "inspect")).toBe(false);
    });
    it("uses bounded finalization only for opted-in providers, preserving maintenance inspection", async () => {
      const f = await fixture();
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
      const context = { runId: f.runId, agentId: f.input.agentId };
      expect((await finalizePluginWorkspace(db, f.workers, workspace, context)).kind).toBe("inspection");
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, finalizationVersion: 1 } } }).where(eq(plugins.id, f.pluginId));
      const completionIds: string[] = [];
      const call = f.workers.call.bind(f.workers);
      f.workers.call = async (...args) => {
        const p = args[2] as any;
        if (p.operation.kind !== "finalize") return call(...args);
        expect(p.agentId).toBe(context.agentId);
        completionIds.push(p.operationId);
        expect(Date.parse(p.deadline) - Date.now()).toBeLessThanOrEqual(30_000);
        expect(args[3]).toBe(40_000);
        return { kind: "finalized", branchName: workspace.branchName, headSha: "a".repeat(40) };
      };
      expect((await finalizePluginWorkspace(db, f.workers, workspace, context)).kind).toBe("finalized");
      await finalizePluginWorkspace(db, f.workers, workspace, context);
      await finalizePluginWorkspace(db, f.workers, workspace, { ...context, runId: randomUUID() });
      expect(completionIds[1]).toBe(completionIds[0]);
      expect(completionIds[2]).not.toBe(completionIds[0]);
      expect((await inspectPluginWorkspace(db, f.workers, workspace)).kind).toBe("inspection");
      f.workers.call = async () => { throw new Error("sync failed"); };
      await expect(finalizePluginWorkspace(db, f.workers, workspace, context)).rejects.toThrow("incomplete");
    });
    it("keeps the single-connection pool responsive while provider preparation holds its lifecycle lock", async () => {
      const f = await fixture();
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      const call = f.workers.call.bind(f.workers);
      f.workers.call = async (...args) => {
        if ((args[2] as any).operation.kind === "prepare") {
          entered();
          await resume;
        }
        return call(...args);
      };
      const preparing = preparePluginWorkspace(db, f.workers, f.input);
      await started;
      try {
        await expect(
          projectService(db).updateWorkspace(
            f.input.projectId,
            f.input.projectWorkspaceId,
            { repoRef: "next" },
          ),
        ).rejects.toThrow("Workspace lifecycle is busy");
        expect(await db.execute(sql`select 1 as usable`)).toMatchObject([
          { usable: 1 },
        ]);
      } finally {
        release();
      }
      const workspace = await preparing;
      await expect(
        inspectPluginWorkspace(db, f.workers, workspace!),
      ).resolves.toMatchObject({ kind: "inspection" });
    });
    it("preserves a scheduled selection through the first provider binding and next admission", async () => {
      const f = await fixture();
      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
      });
      const actor = {
        type: "board" as const,
        source: "local_implicit" as const,
        isInstanceAdmin: true,
      };
      const request = {
        companyId: f.companyId,
        issueId: f.issueId,
        actor,
        selection: { kind: "task_directory" as const },
        expectedBindingRevision: 0,
        requestKey: "during-prepare",
      };
      await svc.selectTaskWorkspace(request);
      await preparePluginWorkspace(db, f.workers, f.input);
      expect(
        await svc.inspectTaskWorkspace(f.companyId, f.issueId, actor),
      ).toMatchObject({
        bindingRevision: 2,
        pendingSelection: {
          expectedBindingRevision: 2,
          intent: { request: { expectedBindingRevision: 0 } },
        },
      });
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded" })
        .where(eq(heartbeatRuns.id, f.runId));
      expect(
        await svc.applyPendingTaskWorkspaceSelection({
          companyId: f.companyId,
          issueId: f.issueId,
          runId: randomUUID(),
          actor,
        }),
      ).toBe(true);
      expect(await svc.selectTaskWorkspace(request)).toMatchObject({
        kind: "applied",
      });
    });
    it("does not retire reusable storage for rejected or normalized unchanged source edits", async () => {
      const f = await fixture(),
        workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      await removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40));
      expect(
        await projectService(db).updateWorkspace(
          f.input.projectId,
          f.input.projectWorkspaceId,
          { repoRef: "   " },
        ),
      ).toMatchObject({ repoRef: null });
      expect(
        await projectService(db).updateWorkspace(
          f.input.projectId,
          f.input.projectWorkspaceId,
          { repoUrl: null },
        ),
      ).toBeNull();
      const [row] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(row.metadata?.workspaceProviderRetired).not.toBe(true);
      expect(
        await executionWorkspaceService(db, {
          pluginWorkerManager: f.workers,
        }).reopenClosedIsolatedExecutionWorkspaceForIssue({
          workspaceId: workspace!.id,
          issue: {
            id: f.issueId,
            companyId: f.companyId,
            projectId: f.input.projectId,
          },
          actor: { actorType: "user", agentId: null },
          authorizationActor: {
            type: "board",
            source: "local_implicit",
            isInstanceAdmin: true,
          },
        }),
      ).toMatchObject({ ok: true, reopened: true });
    });
    it("uses new inspection identities even when the provider caches operation results", async () => {
      const f = await fixture(),
        workspace = await preparePluginWorkspace(db, f.workers, f.input);
      const call = f.workers.call.bind(f.workers),
        cache = new Map<string, unknown>();
      f.workers.call = async (...args) => {
        const params = args[2] as any;
        if (cache.has(params.operationId))
          return cache.get(params.operationId) as any;
        const result = await call(...args);
        cache.set(params.operationId, result);
        return result;
      };
      expect(
        await inspectPluginWorkspace(db, f.workers, workspace!),
      ).toMatchObject({ hasDirtyTrackedFiles: false });
      f.dirty();
      expect(
        await inspectPluginWorkspace(db, f.workers, workspace!),
      ).toMatchObject({ hasDirtyTrackedFiles: true });
      expect(cache.size).toBe(2);
    });
    it("retries closed storage cleanup when the pre-delete inspection failed before recording removal", async () => {
      const f = await fixture(),
        workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(issues)
        .set({ status: "done", completedAt: new Date() })
        .where(eq(issues.id, f.issueId));
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded" })
        .where(eq(heartbeatRuns.id, f.runId));
      const call = f.workers.call.bind(f.workers);
      let inspections = 0;
      const workers = {
        getWorker: (id: string) =>
          id === f.pluginId
            ? { supportedMethods: ["workspaceOperation"] }
            : undefined,
        call: async (...args: Parameters<WorkspaceWorkers["call"]>) => {
          if (
            (args[2] as any).operation.kind === "inspect" &&
            ++inspections === 2
          )
            throw new Error("temporary inspection outage");
          return call(...args);
        },
      } as unknown as WorkspaceWorkers;
      let clock = Date.now();
      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: workers,
        workspaceReaperCooldownDays: 0,
        now: () => new Date(clock),
      });
      const sweep = () => svc.sweepTerminalWorkspaces(100);
      expect(await sweep()).toMatchObject({ cleanupFailed: 1 });
      const [failed] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(failed.status).toBe("cleanup_failed");
      expect(failed.cleanupReason).toMatch(/^issue_terminal \| /);
      expect(failed.metadata?.workspaceProviderRemoval).toBeUndefined();
      expect(failed.metadata?.terminalCleanupRetry).toMatchObject({ failures: 1, failure: { kind: "transport" },
        retryAt: new Date(clock + 300_000).toISOString() });
      expect(await sweep()).toMatchObject({ skippedBackoff: 1 });
      clock += 300_000;
      await sweep();
      const [removed] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(removed.metadata?.workspaceProviderRemoved).toBe(true);
      expect(removed.status).toBe("archived");
      // The settled row still says the terminal reaper closed it. Reopening
      // the task relies on this to restore the workspace before preparation.
      expect(removed.cleanupReason).toBe("issue_terminal");
      expect(removed.metadata).not.toHaveProperty("terminalCleanupRetry");
    });
    it("settles a manually closed workspace's retried removal without marking it terminal-reaped", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      f.loseRemoval();
      await db
        .update(executionWorkspaces)
        .set({ status: "cleanup_failed", closedAt: new Date(), cleanupReason: "storage provider timed out" })
        .where(eq(executionWorkspaces.id, workspace!.id));
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.runId));
      const [closed] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      await expect(removePluginWorkspace(db, f.workers, closed!, "a".repeat(40))).rejects.toThrow("incomplete");
      const [pending] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      await removePluginWorkspace(db, f.workers, pending!, "a".repeat(40));
      const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      expect(row).toMatchObject({ status: "archived", cleanupReason: null, metadata: { workspaceProviderRemoved: true } });
    });
    it("prepares a durable reference without a local checkout or agent allocation", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      expect(workspace).toMatchObject({
        providerType: "plugin",
        cwd: null,
        status: "active",
      });
      expect(f.calls[0].operation.source).not.toHaveProperty("cwd");
      const [task] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      expect(task.executionWorkspaceId).toBe(workspace!.id);
      expect(
        await inspectPluginWorkspace(db, f.workers, workspace!),
      ).toMatchObject({ remotelyRecoverable: true });
    });
    it("retains the reservation and retries the same operation after a lost response", async () => {
      const f = await fixture();
      f.lose();
      await expect(
        preparePluginWorkspace(db, f.workers, f.input),
      ).rejects.toThrow("incomplete");
      const [task] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      const result = await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId: task.executionWorkspaceId,
      });
      expect(result!.id).toBe(task.executionWorkspaceId);
      expect(f.calls[1].operationId).toBe(f.calls[0].operationId);
    });
    it("replaces an unfinished reservation that reuses an older checkout's branch", async () => {
      const { f, original, stuck } = await collidingReservation();
      const [before] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      const replacement = (await preparePluginWorkspace(db, f.workers, { ...f.input, existingWorkspaceId: stuck.id }))!;
      expect(replacement.id).not.toBe(stuck.id);
      expect(replacement.branchName).toBe(`work-${replacement.id.slice(0, 8)}`);
      expect(f.calls.at(-1)).toMatchObject({ executionWorkspaceId: replacement.id,
        operation: { branchName: replacement.branchName, existing: null } });
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(task.executionWorkspaceId).toBe(replacement.id);
      expect(task.workspaceBindingRevision).toBe(before.workspaceBindingRevision + 1);
      const [retired] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, stuck.id));
      expect(retired).toMatchObject({ status: "archived", providerRef: null,
        metadata: { lifecycleGeneration: 1, workspaceProviderRemoval: {
          generation: 1, operation: { kind: "remove", binding: null, expectedHeadSha: null },
        } } });
      expect(f.calls.some(call => call.executionWorkspaceId === stuck.id)).toBe(false);
      const [kept] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, original.id));
      expect(kept).toEqual(original);
      await db.update(issues).set({ executionRunId: f.runId }).where(eq(issues.id, f.issueId));
      const cleanup = executionWorkspaceService(db, { pluginWorkerManager: f.workers });
      await cleanup.sweepTerminalWorkspaces(100, undefined, { compact: false,
        targets: { workspaceIds: [stuck.id], issueIds: [] } });
      expect(f.calls.at(-1)).toMatchObject({ executionWorkspaceId: stuck.id,
        operation: { kind: "remove", binding: null, expectedHeadSha: null } });
      const [removed] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, stuck.id));
      expect(removed.metadata).toMatchObject({ workspaceProviderRemoved: true, workspaceProviderRemoval: null });
      const [running] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(running).toMatchObject({ status: "in_progress", executionRunId: f.runId, executionWorkspaceId: replacement.id });
      const calls = f.calls.length;
      await cleanup.sweepTerminalWorkspaces(100, undefined, { compact: false,
        targets: { workspaceIds: [stuck.id], issueIds: [] } });
      expect(f.calls).toHaveLength(calls);
    });
    it.each(["task_binding", "live_lease", "running_operation"] as const)(
      "keeps a committed reservation removal while storage is in use (%s)", async state => {
        const { f, stuck } = await collidingReservation();
        const replacement = (await preparePluginWorkspace(db, f.workers, { ...f.input, existingWorkspaceId: stuck.id }))!;
        let release: () => Promise<unknown>;
        if (state === "task_binding") {
          await db.update(issues).set({ executionWorkspaceId: stuck.id }).where(eq(issues.id, f.issueId));
          release = () => db.update(issues).set({ executionWorkspaceId: replacement.id }).where(eq(issues.id, f.issueId));
        } else if (state === "live_lease") {
          const [lease] = await db.insert(environmentLeases).values({ companyId: f.companyId, issueId: f.issueId,
            heartbeatRunId: f.runId, provider: "plugin:test:tasks", executionWorkspaceId: stuck.id,
            leasePolicy: "ephemeral", status: "active",
          }).returning();
          release = () => db.update(environmentLeases).set({ status: "released", releasedAt: new Date() })
            .where(eq(environmentLeases.id, lease.id));
        } else {
          const [operation] = await db.insert(workspaceOperations).values({ companyId: f.companyId,
            executionWorkspaceId: stuck.id, heartbeatRunId: f.runId, phase: "prepare", status: "running",
          }).returning();
          release = () => db.update(workspaceOperations).set({ status: "succeeded", finishedAt: new Date() })
            .where(eq(workspaceOperations.id, operation.id));
        }
        const calls = f.calls.length;
        const cleanup = executionWorkspaceService(db, { pluginWorkerManager: f.workers });
        const sweep = () => cleanup.sweepTerminalWorkspaces(100, undefined, { compact: false,
          targets: { workspaceIds: [stuck.id], issueIds: [] } });
        await sweep();
        expect(f.calls).toHaveLength(calls);
        const [pending] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, stuck.id));
        expect(pending.metadata!.workspaceProviderRemoval).toBeTruthy();
        await release();
        await sweep();
        expect(f.calls.at(-1)).toMatchObject({ executionWorkspaceId: stuck.id, operation: { kind: "remove", binding: null } });
      });
    it("replays a failed reservation removal with the same identity after backoff", async () => {
      const { f, stuck } = await collidingReservation();
      await preparePluginWorkspace(db, f.workers, { ...f.input, existingWorkspaceId: stuck.id });
      let nowMs = Date.now();
      const cleanup = executionWorkspaceService(db, { pluginWorkerManager: f.workers, now: () => new Date(nowMs) });
      const sweep = () => cleanup.sweepTerminalWorkspaces(100, undefined, { compact: false,
        targets: { workspaceIds: [stuck.id], issueIds: [] } });
      f.loseRemoval();
      expect((await sweep()).cleanupFailed).toBe(1);
      const lost = f.calls.at(-1), calls = f.calls.length;
      const [pending] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, stuck.id));
      const retry = pending.metadata!.terminalCleanupRetry as { retryAt: string };
      expect(pending.metadata!.workspaceProviderRemoval).toBeTruthy();
      expect((await sweep()).skippedBackoff).toBe(1);
      expect(f.calls).toHaveLength(calls);
      nowMs = Date.parse(retry.retryAt) + 1;
      expect((await sweep()).archived).toBe(1);
      expect(f.calls.at(-1)).toMatchObject({ operationId: lost.operationId, operation: lost.operation });
      const [removed] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, stuck.id));
      expect(removed.metadata).toMatchObject({ workspaceProviderRemoved: true, workspaceProviderRemoval: null });
      expect(removed.metadata).not.toHaveProperty("terminalCleanupRetry");
    });
    it.each(["prepared", "existing_branch", "live_lease", "cleanup_failed", "running_operation", "other_task", "detached_review", "verification", "other_project"] as const)(
      "retains a colliding reservation when replacement is unsafe or inapplicable (%s)", async state => {
        const { f, original, stuck } = await collidingReservation();
        if (state === "prepared") await db.update(executionWorkspaces).set({ providerRef: `checkout:${stuck.id}`,
          metadata: { ...stuck.metadata, workspaceProvider: { ...original.metadata!.workspaceProvider as object,
            executionWorkspaceId: stuck.id, workspaceRef: `checkout:${stuck.id}` } },
        }).where(eq(executionWorkspaces.id, stuck.id));
        if (state === "existing_branch") await db.update(executionWorkspaces).set({
          metadata: { ...stuck.metadata, workspaceProviderBranchMode: "existing" },
        }).where(eq(executionWorkspaces.id, stuck.id));
        if (state === "live_lease" || state === "cleanup_failed") await db.insert(environmentLeases).values({
          companyId: f.companyId, issueId: f.issueId, heartbeatRunId: f.runId, provider: "plugin:test:tasks",
          executionWorkspaceId: stuck.id, leasePolicy: "ephemeral", status: state === "live_lease" ? "active" : "released",
          releasedAt: state === "live_lease" ? null : new Date(), cleanupStatus: state === "cleanup_failed" ? "failed" : null,
        });
        if (state === "running_operation") await db.insert(workspaceOperations).values({
          companyId: f.companyId, executionWorkspaceId: stuck.id, heartbeatRunId: f.runId, phase: "prepare", status: "running",
        });
        if (state === "other_task") await db.insert(issues).values({ companyId: f.companyId, projectId: f.input.projectId,
          title: "Another task retains the workspace", executionWorkspaceId: stuck.id,
        });
        if (state === "other_project") {
          const other = await fixture(f.companyId);
          await db.update(executionWorkspaces).set({ projectId: other.input.projectId }).where(eq(executionWorkspaces.id, original.id));
        }
        if (state === "verification") {
          const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
          await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
            workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, workspaceVerificationVersion: 1 },
          } }).where(eq(plugins.id, f.pluginId));
        }
        await preparePluginWorkspace(db, f.workers, { ...f.input, existingWorkspaceId: stuck.id,
          ...(state === "detached_review" ? { bindIssueWorkspace: false } : {}),
          ...(state === "verification" ? { verifyExisting: true as const } : {}),
        });
        const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
        expect(task.executionWorkspaceId).toBe(stuck.id);
        const [retained] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, stuck.id));
        expect(retained.metadata).not.toHaveProperty("workspaceProviderRemoval");
        expect(f.calls.at(-1).executionWorkspaceId).toBe(stuck.id);
      });
    it("retries the replacement reservation after its preparation reply is lost", async () => {
      const { f, stuck } = await collidingReservation();
      f.lose();
      await expect(preparePluginWorkspace(db, f.workers, { ...f.input, existingWorkspaceId: stuck.id }))
        .rejects.toThrow("incomplete");
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(task.executionWorkspaceId).not.toBe(stuck.id);
      const lost = f.calls.at(-1);
      const retried = await preparePluginWorkspace(db, f.workers, { ...f.input, existingWorkspaceId: task.executionWorkspaceId });
      expect(retried!.id).toBe(task.executionWorkspaceId);
      expect(f.calls.at(-1).operationId).toBe(lost.operationId);
      expect(f.calls.at(-1).operation).toEqual(lost.operation);
      const [after] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(after.workspaceBindingRevision).toBe(task.workspaceBindingRevision);
    });
    it("reconciles a lost preparation result after the task run stops", async () => {
      const f = await fixture();
      f.lose();
      await expect(
        preparePluginWorkspace(db, f.workers, f.input),
      ).rejects.toThrow("incomplete");
      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled" })
        .where(eq(heartbeatRuns.id, f.runId));
      const [task] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      const [reservation] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, task.executionWorkspaceId!));
      expect(reservation.providerRef).toBeNull();
      await expect(
        inspectPluginWorkspace(db, f.workers, reservation),
      ).resolves.toMatchObject({ remotelyRecoverable: true });
      expect(f.calls[1]).toMatchObject({
        runId: f.runId,
        agentId: f.input.agentId,
        operation: { kind: "prepare" },
      });
      expect(f.calls[1].operationId).toBe(f.calls[0].operationId);
      const [recorded] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, reservation.id));
      expect(recorded.providerRef).not.toBeNull();
    });
    it.each(["inspect", "retry", "replacement"] as const)("recovers a lost Launcher prepare through %s", async (recovery) => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", configSchema: { type: "object" },
          supportsTasks: true, sessionHandoffVersion: 1 }],
      } }).where(eq(plugins.id, f.pluginId));
      const [environment] = await db.insert(environments).values({ name: `Workspace Launcher ${f.pluginId}`, driver: "plugin",
        status: "active", config: { pluginKey: plugin.pluginKey, driverKey: "tasks" } }).returning();
      const taskLease = { environmentId: environment.id, driverKey: "tasks", providerLeaseId: randomUUID() };
      const leaseId = randomUUID();
      const input = { ...f.input, environment: { ...environment, driver: "plugin" as const },
        acquireTaskLease: async () => ({ leaseId, taskLease }) };
      let deleted = false;
      const replacementTaskLease = { ...taskLease, providerLeaseId: randomUUID() };
      const replacementWorkers = { ...f.workers, call: vi.fn<WorkspaceWorkers["call"]>(async (...args) => {
        const request = args[2] as (typeof f.calls)[number];
        if (deleted && request.taskLease?.providerLeaseId === taskLease.providerLeaseId)
          throw new Error("Previous Launcher allocation is gone");
        const result = await f.workers.call(...args) as { kind: string };
        if (!deleted) throw new Error("Lost committed preparation result");
        return { ...result, created: false } as never;
      }) };
      if (recovery !== "replacement") f.lose();
      await expect(preparePluginWorkspace(db, recovery === "replacement" ? replacementWorkers : f.workers, input)).rejects.toThrow("incomplete");
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      const [reservation] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, task.executionWorkspaceId!));
      expect(reservation.providerRef).toBeNull();
      expect(reservation.metadata?.workspaceProviderPreparationPlacement).toMatchObject({
        generation: 0, runId: f.runId, agentId: f.input.agentId, taskLease,
      });
      if (recovery === "inspect") {
        await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.runId));
        const workers = { ...f.workers, call: vi.fn<WorkspaceWorkers["call"]>(async (...args) => {
          const request = args[2] as (typeof f.calls)[number];
          expect(isPluginWorkspaceReplay({
            pluginId: f.pluginId, companyId: f.companyId, projectId: f.input.projectId,
            projectWorkspaceId: f.input.projectWorkspaceId, executionWorkspaceId: reservation.id,
          })).toBe(request.operation.kind === "prepare");
          return f.workers.call(...args);
        }) };
        await expect(inspectPluginWorkspace(db, workers, reservation)).resolves.toMatchObject({ remotelyRecoverable: true });
      } else if (recovery === "retry") {
        await expect(preparePluginWorkspace(db, f.workers, { ...input, existingWorkspaceId: reservation.id })).resolves.toMatchObject({ id: reservation.id });
      } else {
        await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, f.runId));
        const [nextRun] = await db.insert(heartbeatRuns).values({
          companyId: f.companyId, issueId: f.issueId, agentId: f.input.agentId, status: "running",
        }).returning();
        deleted = true;
        await expect(preparePluginWorkspace(db, replacementWorkers, {
          ...input, runId: nextRun.id, existingWorkspaceId: reservation.id,
          acquireTaskLease: async () => ({ leaseId: randomUUID(), taskLease: replacementTaskLease }),
        })).resolves.toMatchObject({ id: reservation.id });
        expect(replacementWorkers.call).toHaveBeenCalledTimes(2);
        expect(f.calls[1]).toMatchObject({ runId: nextRun.id, agentId: f.input.agentId, taskLease: replacementTaskLease });
        expect(f.calls[1].operationId).not.toBe(f.calls[0].operationId);
      }
      if (recovery !== "replacement") expect(f.calls[1]).toMatchObject({
        runId: f.runId, agentId: f.input.agentId, taskLease, operationId: f.calls[0].operationId,
      });
      expect(f.calls[1].operation).toEqual(f.calls[0].operation);
      const [prepared] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, reservation.id));
      expect(prepared.providerRef).not.toBeNull();
      expect(prepared.metadata?.workspaceProviderPreparationPlacement).toBeUndefined();
    });
    it("refuses to prepare a workspace whose lifecycle changed after placement with a stable conflict code", async () => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", configSchema: { type: "object" },
          supportsTasks: true, sessionHandoffVersion: 1 }],
      } }).where(eq(plugins.id, f.pluginId));
      const [environment] = await db.insert(environments).values({ name: `Workspace Launcher ${f.pluginId}`, driver: "plugin",
        status: "active", config: { pluginKey: plugin.pluginKey, driverKey: "tasks" } }).returning();
      const taskLease = { environmentId: environment.id, driverKey: "tasks", providerLeaseId: randomUUID() };
      await expect(preparePluginWorkspace(db, f.workers, { ...f.input, environment: { ...environment, driver: "plugin" as const },
        acquireTaskLease: async (workspace) => {
          await db.update(executionWorkspaces).set({ metadata: sql`coalesce(${executionWorkspaces.metadata}, '{}'::jsonb) || '{"lifecycleGeneration":1}'::jsonb` })
            .where(eq(executionWorkspaces.id, workspace.id));
          return { leaseId: randomUUID(), taskLease };
        } })).rejects.toMatchObject({ status: 409, message: "Workspace lifecycle changed; reopen before preparing",
        details: { code: "plugin_workspace_lifecycle_changed" } });
      expect(f.calls).toHaveLength(0);
    });
    it("reconciles an unfinished reservation before applying PR-only cleanup eligibility", async () => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, supportsMergeAncestry: false } } }).where(eq(plugins.id, f.pluginId));
      f.lose();
      await expect(preparePluginWorkspace(db, f.workers, f.input)).rejects.toThrow("incomplete");
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issueId));
      f.dirty();
      await executionWorkspaceService(db, { pluginWorkerManager: f.workers, workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces(100);
      expect(f.calls.filter(call => call.operation.kind === "prepare")).toHaveLength(2);
      expect(f.calls.filter(call => call.operation.kind === "inspect")).toHaveLength(1);
      expect(f.calls.some(call => call.operation.kind === "remove")).toBe(false);
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, task.executionWorkspaceId!));
      expect(workspace.providerRef).not.toBeNull();
    });
    it("fails closed for a disabled plugin, stopped run, and cross-company source", async () => {
      const f = await fixture();
      await db.insert(pluginCompanySettings).values({
        pluginId: f.pluginId,
        companyId: f.companyId,
        enabled: false,
      });
      await expect(
        preparePluginWorkspace(db, f.workers, f.input),
      ).rejects.toThrow("unavailable");
      await db
        .update(pluginCompanySettings)
        .set({ enabled: true })
        .where(eq(pluginCompanySettings.pluginId, f.pluginId));
      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled" })
        .where(eq(heartbeatRuns.id, f.runId));
      await expect(
        preparePluginWorkspace(db, f.workers, f.input),
      ).rejects.toThrow();
      expect(f.calls).toHaveLength(0);
      await expect(
        preparePluginWorkspace(db, f.workers, {
          ...f.input,
          companyId: randomUUID(),
        }),
      ).resolves.toBeNull();
    });
    it("keeps source ownership immutable and preserves bindings through metadata edits", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      const svc = projectService(db);
      await expect(
        svc.update(f.input.projectId, {
          executionWorkspacePolicy: { storageProviderPluginId: null },
        }),
      ).rejects.toMatchObject({ status: 409, details: { code: "project_storage_locked" } });
      await expect(
        svc.updateWorkspace(f.input.projectId, f.input.projectWorkspaceId, {
          repoUrl: "https://github.com/example/other.git",
        }),
      ).rejects.toThrow("repository source");
      await expect(
        svc.removeWorkspace(f.input.projectId, f.input.projectWorkspaceId),
      ).rejects.toThrow("repository source");
      const placement = { generation: 0, runId: f.runId, agentId: f.input.agentId,
        taskLease: { environmentId: randomUUID(), driverKey: "tasks", providerLeaseId: randomUUID() } };
      await db.update(executionWorkspaces).set({
        metadata: { ...workspace!.metadata, workspaceProviderPreparationPlacement: placement },
      }).where(eq(executionWorkspaces.id, workspace!.id));
      const execution = executionWorkspaceService(db);
      const updated = await execution.update(workspace!.id, {
        metadata: {
          note: "caller edit",
          workspaceProvider: { workspaceRef: "foreign" },
          workspaceProviderPreparationPlacement: { ...placement, runId: randomUUID() },
        },
      });
      expect(updated!.metadata?.workspaceProviderPreparationPlacement).toBeUndefined();
      const [saved] = await db.select({ metadata: executionWorkspaces.metadata })
        .from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
      expect(saved.metadata?.workspaceProviderPreparationPlacement).toEqual(placement);
      expect(updated!.metadata?.workspaceProvider).toEqual(
        workspace!.metadata?.workspaceProvider,
      );
      await expect(
        execution.update(workspace!.id, { providerType: "local_fs" }),
      ).rejects.toThrow("storage plugin");
    });
    it("describes provider removal without promising host cleanup commands", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(issues)
        .set({ status: "done" })
        .where(eq(issues.id, f.issueId));
      const readiness = await executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
      }).getCloseReadiness(workspace!.id);
      expect(readiness!.plannedActions).toContainEqual(
        expect.objectContaining({
          kind: "remove_provider_workspace",
          command: null,
        }),
      );
      expect(
        readiness!.plannedActions.some(
          (action) => action.kind === "git_branch_delete",
        ),
      ).toBe(false);
    });
    it("reopens through the same provider without requiring a live run or a host checkout", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded" })
        .where(eq(heartbeatRuns.id, f.runId));
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      const result = await executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
      }).reopenClosedIsolatedExecutionWorkspaceForIssue({
        workspaceId: workspace!.id,
        issue: {
          id: f.issueId,
          companyId: f.companyId,
          projectId: f.input.projectId,
        },
        actor: { actorType: "user", agentId: null },
        authorizationActor: {
          type: "board",
          source: "local_implicit",
          isInstanceAdmin: true,
        },
      });
      expect(result).toMatchObject({
        ok: true,
        reopened: true,
        generation: 1,
        workspace: { cwd: null, providerType: "plugin" },
      });
      expect(f.calls.at(-1)).toMatchObject({
        runId: null,
        agentId: null,
        operation: { kind: "prepare", branchMode: "existing" },
      });
      expect(f.calls.at(-1).operation.existing.workspaceRef).toBe(
        workspace!.providerRef,
      );
    });
    it("keeps a relocated restoration reference consistent through subsequent removal", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded" })
        .where(eq(heartbeatRuns.id, f.runId));
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      await removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40));
      f.relocate();
      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
      });
      const result = await svc.reopenClosedIsolatedExecutionWorkspaceForIssue({
        workspaceId: workspace!.id,
        issue: {
          id: f.issueId,
          companyId: f.companyId,
          projectId: f.input.projectId,
        },
        actor: { actorType: "user", agentId: null },
        authorizationActor: {
          type: "board",
          source: "local_implicit",
          isInstanceAdmin: true,
        },
      });
      expect(result).toMatchObject({ ok: true, reopened: true });
      const [restored] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(restored.providerRef).toBe(`${workspace!.providerRef}:restored`);
      expect(restored.metadata?.workspaceProvider).toMatchObject({
        workspaceRef: restored.providerRef,
      });
      await removePluginWorkspace(db, f.workers, restored, "a".repeat(40));
      expect(f.calls.at(-1).operation).toMatchObject({
        kind: "remove",
        binding: { workspaceRef: restored.providerRef },
      });
    });
    it("reads workspace metadata without provider inspection", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(issues)
        .set({ status: "done" })
        .where(eq(issues.id, f.issueId));
      f.workers.call = async () => { throw new Error("Storage unavailable"); };
      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
        inspectGitCloseReadiness: async () => {
          throw new Error("Host inspection must not run for provider storage");
        },
      });
      expect(await svc.getById(workspace!.id)).toMatchObject({
        deliveryState: "unknown",
      });
      expect(await svc.getById(workspace!.id)).toMatchObject({
        deliveryState: "unknown",
      });
      expect(
        f.calls.filter((call) => call.operation.kind === "inspect"),
      ).toHaveLength(0);
    });
    it("replays a durable removal after a lost result without inspecting the missing checkout", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      f.loseRemoval();
      await expect(
        removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40)),
      ).rejects.toThrow("incomplete");
      const inspections = f.calls.filter(
        (call) => call.operation.kind === "inspect",
      ).length;
      await removePluginWorkspace(db, f.workers, workspace!, null);
      expect(
        f.calls.filter((call) => call.operation.kind === "inspect"),
      ).toHaveLength(inspections);
      const removals = f.calls.filter(
        (call) => call.operation.kind === "remove",
      );
      expect(removals).toHaveLength(2);
      expect(removals[0].operationId).toBe(removals[1].operationId);
      const [row] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(row.metadata).toMatchObject({
        workspaceProviderRemoved: true,
        workspaceProviderRemoval: null,
      });
    });
    it("retires cleaned historical bindings when the storage source changes and refuses later reopen", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      await removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40));
      await expect(
        projectService(db).updateWorkspace(
          f.input.projectId,
          f.input.projectWorkspaceId,
          { repoUrl: "https://github.com/example/new.git" },
        ),
      ).resolves.not.toBeNull();
      const before = f.calls.length;
      const result = await executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
      }).reopenClosedIsolatedExecutionWorkspaceForIssue({
        workspaceId: workspace!.id,
        issue: {
          id: f.issueId,
          companyId: f.companyId,
          projectId: f.input.projectId,
        },
        actor: { actorType: "user", agentId: null },
        authorizationActor: {
          type: "board",
          source: "local_implicit",
          isInstanceAdmin: true,
        },
      });
      expect(result).toMatchObject({ ok: false, code: "not_reopenable" });
      expect(f.calls).toHaveLength(before);
      await expect(
        projectService(db).update(f.input.projectId, {
          executionWorkspacePolicy: {},
        }),
      ).resolves.not.toBeNull();
      await expect(
        projectService(db).removeWorkspace(
          f.input.projectId,
          f.input.projectWorkspaceId,
        ),
      ).resolves.not.toBeNull();
    });
    it("keeps sweeping later workspaces when one storage plugin is unavailable", async () => {
      const first = await fixture(),
        second = await fixture();
      await preparePluginWorkspace(db, first.workers, first.input);
      await preparePluginWorkspace(db, second.workers, second.input);
      await db.insert(pluginCompanySettings).values({
        pluginId: first.pluginId,
        companyId: first.companyId,
        enabled: false,
      });
      for (const f of [first, second])
        await db
          .update(issues)
          .set({ status: "done", completedAt: new Date() })
          .where(eq(issues.id, f.issueId));
      const workers = {
        getWorker: (id: string) =>
          ([first.pluginId, second.pluginId] as string[]).includes(id)
            ? { supportedMethods: ["workspaceOperation"] }
            : undefined,
        call: (id: string, ...args: unknown[]) =>
          (id === first.pluginId ? first.workers : second.workers).call(
            id,
            ...(args as [any, any, any]),
          ),
      } as unknown as WorkspaceWorkers;
      await expect(
        executionWorkspaceService(db, {
          pluginWorkerManager: workers,
          workspaceReaperCooldownDays: 0,
        }).sweepTerminalWorkspaces(100),
      ).resolves.toBeDefined();
      expect(
        second.calls.some((call) => call.operation.kind === "inspect"),
      ).toBe(true);
    });
    it("retries an ambiguous deletion through the existing terminal sweep", async () => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({ manifestJson: { ...plugin.manifestJson,
        workspaceProvider: { ...plugin.manifestJson.workspaceProvider!, supportsMergeAncestry: false } } }).where(eq(plugins.id, f.pluginId));
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      f.loseRemoval();
      await db
        .update(executionWorkspaces)
        .set({ status: "cleanup_failed", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      await db
        .update(issues)
        .set({ status: "done", completedAt: new Date() })
        .where(eq(issues.id, f.issueId));
      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled" })
        .where(eq(heartbeatRuns.id, f.runId));
      await expect(
        removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40)),
      ).rejects.toThrow("incomplete");
      const workers = {
        getWorker: (id: string) =>
          id === f.pluginId
            ? { supportedMethods: ["workspaceOperation"] }
            : undefined,
        call: f.workers.call.bind(f.workers),
      } as unknown as WorkspaceWorkers;
      await executionWorkspaceService(db, {
        pluginWorkerManager: workers,
        workspaceReaperCooldownDays: 0,
      }).sweepTerminalWorkspaces(100);
      const [row] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(row).toMatchObject({
        status: "archived",
        metadata: {
          workspaceProviderRemoved: true,
          workspaceProviderRemoval: null,
        },
      });
      expect(
        f.calls.filter((call) => call.operation.kind === "remove"),
      ).toHaveLength(2);
    });
    it("keeps restoration intent durable when reopening loses the provider response", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      await removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40));
      f.lose();
      const request = {
        workspaceId: workspace!.id,
        issue: {
          id: f.issueId,
          companyId: f.companyId,
          projectId: f.input.projectId,
        },
        actor: { actorType: "user", agentId: null },
        authorizationActor: {
          type: "board" as const,
          source: "local_implicit" as const,
          isInstanceAdmin: true,
        },
      };
      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
      });
      expect(
        await svc.reopenClosedIsolatedExecutionWorkspaceForIssue(request),
      ).toMatchObject({ ok: false, code: "rebuild_failed" });
      const [pending] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(pending.metadata).toMatchObject({
        workspaceProviderRemoved: false,
        workspaceProviderRestoration: { generation: 1 },
      });
      await expect(
        projectService(db).updateWorkspace(
          f.input.projectId,
          f.input.projectWorkspaceId,
          { repoRef: "new" },
        ),
      ).rejects.toThrow("storage owner");
      expect(
        await svc.reopenClosedIsolatedExecutionWorkspaceForIssue(request),
      ).toMatchObject({ ok: true, generation: 1 });
    });
    it("reconciles a remotely completed restoration before reaping and never reuses an older removal receipt", async () => {
      const f = await fixture();
      const call = f.workers.call.bind(f.workers),
        cache = new Map<string, unknown>();
      let loseRestoreReply = false;
      f.workers.call = async (...args) => {
        const params = args[2] as any;
        if (params.operation.kind === "inspect") return call(...args);
        if (cache.has(params.operationId))
          return cache.get(params.operationId) as any;
        const result = await call(...args);
        cache.set(params.operationId, result);
        if (
          loseRestoreReply &&
          params.operation.kind === "prepare" &&
          params.operation.existing
        ) {
          loseRestoreReply = false;
          throw new Error("lost completed restoration reply");
        }
        return result;
      };
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded" })
        .where(eq(heartbeatRuns.id, f.runId));
      await db
        .update(issues)
        .set({ status: "done", completedAt: new Date() })
        .where(eq(issues.id, f.issueId));
      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
        workspaceReaperCooldownDays: 0,
      });
      await svc.archiveWorkspaceUnderLifecycleLock({
        id: workspace!.id,
        patch: {},
        closedAt: new Date(),
      });
      const read = () =>
        db
          .select()
          .from(executionWorkspaces)
          .where(eq(executionWorkspaces.id, workspace!.id))
          .then((rows) => rows[0]!);
      await removePluginWorkspace(db, f.workers, await read(), "a".repeat(40));
      const firstRemoval = f.calls.find(
        (call) => call.operation.kind === "remove",
      );
      loseRestoreReply = true;
      const restoreEvents: string[] = [];
      const stopRestoreEvents = subscribeDatabaseWork(
        db,
        DELIVERY_QUEUES.terminalWorkspaces,
        (event, hints) => {
          if (hints?.has(`workspace:${workspace!.id}`))
            restoreEvents.push(event);
        },
      );
      try {
        expect(
          await svc.reopenClosedIsolatedExecutionWorkspaceForIssue({
            workspaceId: workspace!.id,
            issue: {
              id: f.issueId,
              companyId: f.companyId,
              projectId: f.input.projectId,
            },
            actor: { actorType: "user", agentId: null },
            authorizationActor: {
              type: "board",
              source: "local_implicit",
              isInstanceAdmin: true,
            },
          }),
        ).toMatchObject({ ok: false, code: "rebuild_failed" });
      } finally {
        stopRestoreEvents();
      }
      expect(restoreEvents).toEqual(["intent", "settled"]);
      const pending = await read();
      expect(pending.metadata?.workspaceProviderRestoration).toMatchObject({
        generation: firstRemoval.generation + 1,
      });
      await expect(
        removePluginWorkspace(db, f.workers, pending, "a".repeat(40)),
      ).rejects.toThrow("restoration");
      const settled: Array<ReturnType<typeof read>> = [];
      const events: string[] = [];
      const unsubscribe = subscribeDatabaseWork(
        db,
        DELIVERY_QUEUES.terminalWorkspaces,
        (event, hints) => {
          if (!hints?.has(`workspace:${workspace!.id}`)) return;
          events.push(event);
          if (event === "settled") settled.push(read());
        },
      );
      try {
        await svc.sweepTerminalWorkspaces(100);
      } finally {
        unsubscribe();
      }
      expect(events).toEqual(["intent", "settled"]);
      expect(await settled[0]).toMatchObject({
        metadata: {
          workspaceProviderRestoration: null,
          lifecycleGeneration: firstRemoval.generation + 1,
          workspaceProviderRemoved: false,
        },
      });
      const recovered = await read();
      expect(recovered.metadata).toMatchObject({
        workspaceProviderRemoved: false,
        workspaceProviderRestoration: null,
        lifecycleGeneration: firstRemoval.generation + 1,
      });
      await expect(
        projectService(db).updateWorkspace(
          f.input.projectId,
          f.input.projectWorkspaceId,
          { repoRef: "after-recovery" },
        ),
      ).rejects.toThrow("storage owner");
      await svc.sweepTerminalWorkspaces(100);
      expect((await read()).metadata?.workspaceProviderRemoved).toBe(true);
      const removals = f.calls.filter(
        (call) => call.operation.kind === "remove",
      );
      expect(removals).toHaveLength(2);
      expect(removals[1].generation).toBe(firstRemoval.generation + 1);
      expect(removals[1].operationId).not.toBe(firstRemoval.operationId);
    });
    it("rejects unsupported provider modes before making a reservation", async () => {
      const f = await fixture();
      await expect(
        preparePluginWorkspace(db, f.workers, {
          ...f.input,
          mode: "shared_workspace",
          strategy: "project_primary",
        }),
      ).rejects.toThrow("does not support");
      const [task] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      expect(task.executionWorkspaceId).toBeNull();
      expect(f.calls).toHaveLength(0);
    });
    it("checks the saved mode when project defaults change on a reused workspace", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      const reused = await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId: workspace!.id,
        mode: "shared_workspace",
        strategy: "project_primary",
      });
      expect(reused!.id).toBe(workspace!.id);
      expect(f.calls.at(-1).operation).toMatchObject({
        mode: "isolated_workspace",
        strategy: "git_worktree",
      });
    });
    it("preserves a saved null branch when reuse defaults change", async () => {
      const f = await fixture();
      const [plugin] = await db
        .select()
        .from(plugins)
        .where(eq(plugins.id, f.pluginId));
      await db
        .update(plugins)
        .set({
          manifestJson: {
            ...plugin.manifestJson,
            workspaceProvider: {
              modes: ["shared_workspace", "isolated_workspace"],
              strategies: ["project_primary", "git_worktree"],
            },
          },
        })
        .where(eq(plugins.id, f.pluginId));
      const workspace = await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        mode: "shared_workspace",
        strategy: "project_primary",
        branchName: null,
      });
      expect(workspace!.branchName).toBeNull();
      await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId: workspace!.id,
        branchName: "new-default",
      });
      expect(f.calls.at(-1).operation).toMatchObject({
        mode: "shared_workspace",
        strategy: "project_primary",
        branchName: null,
      });
    });
    it("does not share inspection results across opaque references owned by different providers", async () => {
      const first = await fixture(),
        second = await fixture(first.companyId);
      for (const f of [first, second]) {
        const workers = {
          getWorker: f.workers.getWorker.bind(f.workers),
          call: async (...args: any[]) => {
            const result = await (f.workers.call as any)(...args);
            return result.kind === "prepared"
              ? {
                  ...result,
                  binding: { ...result.binding, workspaceRef: "opaque" },
                }
              : result;
          },
        } as unknown as WorkspaceWorkers;
        await preparePluginWorkspace(db, workers, f.input);
        await db
          .update(issues)
          .set({ status: "done", completedAt: new Date() })
          .where(eq(issues.id, f.issueId));
        await db
          .update(heartbeatRuns)
          .set({ status: "cancelled" })
          .where(eq(heartbeatRuns.id, f.runId));
      }
      second.dirty();
      const workers = {
        getWorker: (id: string) =>
          ([first.pluginId, second.pluginId] as string[]).includes(id)
            ? { supportedMethods: ["workspaceOperation"] }
            : undefined,
        call: (id: string, ...args: any[]) =>
          (
            (id === first.pluginId ? first.workers : second.workers).call as any
          )(id, ...args),
      } as unknown as WorkspaceWorkers;
      await executionWorkspaceService(db, {
        pluginWorkerManager: workers,
        workspaceReaperCooldownDays: 0,
      }).sweepTerminalWorkspaces(100);
      const [task] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, second.issueId));
      const [retained] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, task.executionWorkspaceId!));
      expect(retained.status).toBe("active");
      expect(
        second.calls.some((call) => call.operation.kind === "inspect"),
      ).toBe(true);
    });
    it("never removes a checkout with local-only changes", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      f.dirty();
      await expect(
        removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40)),
      ).rejects.toThrow("local changes");
      expect(f.calls.some((call) => call.operation.kind === "remove")).toBe(
        false,
      );
    });
    it("detaches a removed plugin workspace on reopen when the provider rejects agentless prepare with unsupported_operation", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded" })
        .where(eq(heartbeatRuns.id, f.runId));
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      await removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40));
      const agentRequiredWorkers: WorkspaceWorkers = {
        getWorker: f.workers.getWorker,
        call: async (pluginId, method, params, timeoutMs) => {
          const req = params as { agentId?: string | null; operation?: { kind?: string } };
          if (req.operation?.kind === "prepare" && !req.agentId) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "Workspace preparation requires a selected agent",
              data: workspaceOperationErrorData(
                new PluginWorkspaceOperationError("unsupported_operation"),
              ),
            });
          }
          return f.workers.call(pluginId, method, params, timeoutMs);
        },
      };
      const [beforeIssue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      const result = await executionWorkspaceService(db, {
        pluginWorkerManager: agentRequiredWorkers,
      }).reopenClosedIsolatedExecutionWorkspaceForIssue({
        workspaceId: workspace!.id,
        issue: {
          id: f.issueId,
          companyId: f.companyId,
          projectId: f.input.projectId,
        },
        actor: { actorType: "user", agentId: null },
        authorizationActor: {
          type: "board",
          source: "local_implicit",
          isInstanceAdmin: true,
        },
      });
      expect(result).toMatchObject({
        ok: true,
        reopened: false,
        detached: true,
      });
      const [afterWorkspace] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(afterWorkspace.status).toBe("archived");
      expect(afterWorkspace.metadata).toMatchObject({
        workspaceProviderRemoved: true,
        workspaceProviderRestoration: null,
      });
      const [afterIssue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      expect(afterIssue.executionWorkspaceId).toBeNull();
      expect(afterIssue.workspaceBindingRevision).toBe(
        beforeIssue.workspaceBindingRevision + 1,
      );
      const [nextRun] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: f.companyId,
          agentId: f.input.agentId,
          issueId: f.issueId,
          status: "running",
        })
        .returning();
      const replacement = await preparePluginWorkspace(db, agentRequiredWorkers, {
        ...f.input,
        runId: nextRun.id,
        existingWorkspaceId: null,
      });
      expect(replacement).toBeTruthy();
      expect(replacement!.id).not.toBe(workspace!.id);
    });
    it("defers restoration to the next run when a live archived plugin workspace rejects agentless prepare with unsupported_operation", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded" })
        .where(eq(heartbeatRuns.id, f.runId));
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      const agentRequiredWorkers: WorkspaceWorkers = {
        getWorker: f.workers.getWorker,
        call: async (pluginId, method, params, timeoutMs) => {
          const req = params as { agentId?: string | null; operation?: { kind?: string } };
          if (req.operation?.kind === "prepare" && !req.agentId) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "Workspace preparation requires a selected agent",
              data: workspaceOperationErrorData(
                new PluginWorkspaceOperationError("unsupported_operation"),
              ),
            });
          }
          return f.workers.call(pluginId, method, params, timeoutMs);
        },
      };
      const result = await executionWorkspaceService(db, {
        pluginWorkerManager: agentRequiredWorkers,
      }).reopenClosedIsolatedExecutionWorkspaceForIssue({
        workspaceId: workspace!.id,
        issue: {
          id: f.issueId,
          companyId: f.companyId,
          projectId: f.input.projectId,
        },
        actor: { actorType: "user", agentId: null },
        authorizationActor: {
          type: "board",
          source: "local_implicit",
          isInstanceAdmin: true,
        },
      });
      expect(result).toMatchObject({
        ok: true,
        reopened: true,
        generation: 1,
      });
      const [afterWorkspace] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(afterWorkspace.status).toBe("active");
      expect(afterWorkspace.metadata).toMatchObject({
        workspaceProviderRemoved: false,
        workspaceProviderRestoration: null,
        lifecycleGeneration: 1,
        reopenPendingConsumption: true,
      });
      const [afterIssue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      expect(afterIssue.executionWorkspaceId).toBe(workspace!.id);
    });
    it("self-heals a pre-poisoned pending restoration on reopen and terminal sweep when the provider rejects agentless prepare", async () => {
      const f = await fixture();
      const workspace = await preparePluginWorkspace(db, f.workers, f.input);
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded" })
        .where(eq(heartbeatRuns.id, f.runId));
      await db
        .update(issues)
        .set({ status: "done", completedAt: new Date() })
        .where(eq(issues.id, f.issueId));
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace!.id));
      await removePluginWorkspace(db, f.workers, workspace!, "a".repeat(40));
      const [removedRow] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      // Simulate the pre-fix poisoned state left by an earlier failed reopen attempt.
      const poisonedMetadata = {
        ...removedRow.metadata,
        workspaceProviderRemoved: false,
        workspaceProviderRestoration: {
          generation: ((removedRow.metadata?.lifecycleGeneration as number) ?? 0) + 1,
          operation: {
            kind: "prepare",
            source: removedRow.metadata?.workspaceProviderSource,
            mode: removedRow.mode,
            strategy: removedRow.strategyType,
            branchName: removedRow.branchName,
            branchMode: "existing",
            baseRef: removedRow.baseRef,
            existing: removedRow.metadata?.workspaceProvider,
          },
        },
      };
      await db
        .update(executionWorkspaces)
        .set({ metadata: poisonedMetadata })
        .where(eq(executionWorkspaces.id, workspace!.id));
      const tombstonedWorkers: WorkspaceWorkers = {
        getWorker: f.workers.getWorker,
        call: async (pluginId, method, params, timeoutMs) => {
          const req = params as { agentId?: string | null; operation?: { kind?: string } };
          if (req.operation?.kind === "prepare" && !req.agentId) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
              message: "Workspace preparation requires a selected agent",
              data: workspaceOperationErrorData(
                new PluginWorkspaceOperationError("unsupported_operation"),
              ),
            });
          }
          if (req.operation?.kind === "inspect") {
            return {
              kind: "inspection",
              headSha: null,
              branchName: null,
              hasDirtyTrackedFiles: false,
              hasUntrackedFiles: false,
              hasLocalOnlyData: false,
              isMergedIntoBase: null,
              remotelyRecoverable: true,
            };
          }
          if (req.operation?.kind === "remove") {
            return { kind: "removed" };
          }
          return f.workers.call(pluginId, method, params, timeoutMs);
        },
      };
      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: tombstonedWorkers,
        workspaceReaperCooldownDays: 0,
      });
      // First verify sweepTerminalWorkspaces self-heals the poisoned row.
      await svc.sweepTerminalWorkspaces(100);
      const [healedBySweep] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(healedBySweep.metadata).toMatchObject({
        workspaceProviderRemoved: true,
        workspaceProviderRestoration: null,
      });
      // Now re-poison and verify reopenClosedIsolatedExecutionWorkspaceForIssue also self-heals & detaches.
      await db
        .update(executionWorkspaces)
        .set({ metadata: poisonedMetadata })
        .where(eq(executionWorkspaces.id, workspace!.id));
      const reopened = await svc.reopenClosedIsolatedExecutionWorkspaceForIssue({
        workspaceId: workspace!.id,
        issue: {
          id: f.issueId,
          companyId: f.companyId,
          projectId: f.input.projectId,
        },
        actor: { actorType: "user", agentId: null },
        authorizationActor: {
          type: "board",
          source: "local_implicit",
          isInstanceAdmin: true,
        },
      });
      expect(reopened).toMatchObject({
        ok: true,
        reopened: false,
        detached: true,
      });
      const [healedByReopen] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(healedByReopen.metadata).toMatchObject({
        workspaceProviderRemoved: true,
        workspaceProviderRestoration: null,
      });
      const [detachedIssue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      expect(detachedIssue.executionWorkspaceId).toBeNull();
    });

    it("disambiguates create branchName when an archived, active, or unmaterialized workspace in the same project already uses it", async () => {
      const f = await fixture();
      const baseBranch = "TASK-101-long-issue-title-branch-name-padded-to-exact-maximum-sanitized-length-for-collision-disambiguation-regression-0";
      expect(baseBranch).toHaveLength(120);

      // 1. First reservation gets the requested branchName verbatim.
      const first = await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        branchName: baseBranch,
        branchMode: "create",
      });
      expect(first!.branchName).toBe(baseBranch);
      expect(first!.name).toBe(baseBranch);
      expect(f.calls.at(-1).operation.branchName).toBe(baseBranch);

      // 2. Archive & remove the first workspace and detach it from the issue (reopen flow).
      await db
        .update(executionWorkspaces)
        .set({
          status: "archived",
          closedAt: new Date(),
          cleanupReason: "issue_terminal",
          metadata: { ...first!.metadata, workspaceProviderRemoved: true },
        })
        .where(eq(executionWorkspaces.id, first!.id));
      await db
        .update(issues)
        .set({ executionWorkspaceId: null })
        .where(eq(issues.id, f.issueId));

      const second = await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        branchName: baseBranch,
        branchMode: "create",
      });
      expect(second!.id).not.toBe(first!.id);
      expect(second!.branchName).not.toBe(baseBranch);
      expect(second!.branchName).toMatch(new RegExp(`-${second!.id.slice(0, 8)}$`));
      expect(second!.branchName!.length).toBeLessThanOrEqual(120);
      expect(second!.name).toBe(second!.branchName);
      expect(f.calls.at(-1).operation.branchName).toBe(second!.branchName);

      // 3. Re-preparing an existing workspace keeps its persisted branchName unchanged.
      const reused = await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId: second!.id,
        branchName: baseBranch,
        branchMode: "create",
      });
      expect(reused!.branchName).toBe(second!.branchName);

      // 4. An unmaterialized prior reservation (providerRef: null) also forces disambiguation
      //    so fresh-continuation recovery after a remote branch_already_exists refusal picks a new name.
      await db
        .update(issues)
        .set({ executionWorkspaceId: null })
        .where(eq(issues.id, f.issueId));
      const collidingBranch = "TASK-102-reopened-collision";
      const [unmaterialized] = await db
        .insert(executionWorkspaces)
        .values({
          companyId: f.companyId,
          projectId: f.input.projectId,
          projectWorkspaceId: f.input.projectWorkspaceId,
          sourceIssueId: f.issueId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: collidingBranch,
          providerType: "plugin",
          providerRef: null,
          branchName: collidingBranch,
          status: "idle",
          metadata: { workspaceProviderOwner: f.pluginId, workspaceProviderBranchMode: "create" },
        })
        .returning();
      const third = await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        branchName: collidingBranch,
        branchMode: "create",
      });
      expect(third!.id).not.toBe(unmaterialized!.id);
      expect(third!.branchName).toBe(`${collidingBranch}-${third!.id.slice(0, 8)}`);
      expect(f.calls.at(-1).operation.branchName).toBe(third!.branchName);
    });

    it("keeps requested branchName unchanged for existing branchMode or collisions in another project", async () => {
      const f1 = await fixture();
      const sharedBranch = "TASK-103-shared-name";
      const first = await preparePluginWorkspace(db, f1.workers, {
        ...f1.input,
        branchName: sharedBranch,
        branchMode: "create",
      });
      expect(first!.branchName).toBe(sharedBranch);

      // Different project in the same company has its own repository volume, so no disambiguation.
      const f2 = await fixture(f1.companyId);
      const otherProject = await preparePluginWorkspace(db, f2.workers, {
        ...f2.input,
        branchName: sharedBranch,
        branchMode: "create",
      });
      expect(otherProject!.branchName).toBe(sharedBranch);

      // Same project with branchMode: "existing" intentionally targets the existing branch.
      await db
        .update(issues)
        .set({ executionWorkspaceId: null })
        .where(eq(issues.id, f1.issueId));
      const existingBranchWs = await preparePluginWorkspace(db, f1.workers, {
        ...f1.input,
        branchName: sharedBranch,
        branchMode: "existing",
      });
      expect(existingBranchWs!.branchName).toBe(sharedBranch);
      expect(f1.calls.at(-1).operation.branchName).toBe(sharedBranch);
      expect(f1.calls.at(-1).operation.branchMode).toBe("existing");
    });

    it("reopens an archived plugin workspace with cleanupReason=null during heartbeat selection so prepare does not 409, while retired workspaces stay closed", async () => {
      const f = await fixture();
      const first = (await preparePluginWorkspace(db, f.workers, f.input))!;
      expect(first.status).toBe("active");

      // Archive with cleanupReason: null while keeping the issue bound (reuse_existing).
      await db
        .update(executionWorkspaces)
        .set({ status: "archived", closedAt: new Date(), cleanupReason: null })
        .where(eq(executionWorkspaces.id, first.id));

      const [agentRow] = await db.select().from(agents).where(eq(agents.id, f.input.agentId));
      const [runRow] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const [issueRow] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      const [projectRow] = await db.select().from(projects).where(eq(projects.id, f.input.projectId));

      const runSelection = () =>
        selectHeartbeatEnvironment(db, {
          run: {
            id: runRow!.id,
            runtimeMode: "legacy",
            runnerProfileJson: null,
            scheduledRetryReason: null,
            scheduledRetryAttempt: 0,
            contextSnapshot: {},
          },
          agent: {
            id: agentRow!.id,
            companyId: agentRow!.companyId,
            adapterType: agentRow!.adapterType,
            adapterConfig: {},
            defaultEnvironmentId: agentRow!.defaultEnvironmentId,
          },
          task: {
            freshWorkspace: null,
            issueRef: {
              id: issueRow!.id,
              projectWorkspaceId: issueRow!.projectWorkspaceId,
              executionWorkspaceId: issueRow!.executionWorkspaceId,
              executionWorkspacePreference: issueRow!.executionWorkspacePreference,
            },
            issueContext: {
              assigneeAgentId: issueRow!.assigneeAgentId,
              executionWorkspaceSettings: issueRow!.executionWorkspaceSettings,
            },
            issueId: issueRow!.id,
            context: { issueId: issueRow!.id },
            executionProjectId: projectRow!.id,
            workspaceProjectContext: { hasWorkspace: true },
            boundSourceWorkspace: null,
            hasSelectedWorkspaceSource: true,
            taskWorkspaceIntent: issueRow!.workspaceSelection,
            responsibleUserId: null,
          },
          policy: {
            trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
            requestedExecutionWorkspaceMode: "isolated_workspace",
            isolatedWorkspacesEnabled: true,
            projectExecutionWorkspacePolicy: projectRow!.executionWorkspacePolicy as never,
            issueExecutionWorkspaceSettings: null,
          },
          config: {
            config: {},
            sourceWorkspaceConfig: {},
            issueAssigneeOverrides: null,
          },
          services: {
            executionWorkspacesSvc: executionWorkspaceService(db, { pluginWorkerManager: f.workers }),
            environmentsSvc: environmentService(db),
            instanceSettings: instanceSettingsService(db),
            findSharedWorkspaceHolder: async () => null,
            findExecutionWorkspaceHolder: async () => null,
          },
        });

      const selection = await runSelection();
      expect(selection.reusableExistingExecutionWorkspace).toMatchObject({
        id: first.id,
        status: "active",
      });
      const prepared = await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId:
          selection.reusableExistingExecutionWorkspace?.id ?? issueRow!.executionWorkspaceId,
      });
      expect(prepared).toMatchObject({ id: first.id, status: "active" });

      // Negative safety case: a retired archived workspace must NOT be reopened and must fail closed.
      await db
        .update(executionWorkspaces)
        .set({
          status: "archived",
          closedAt: new Date(),
          cleanupReason: null,
          metadata: { ...prepared!.metadata, workspaceProviderRetired: true },
        })
        .where(eq(executionWorkspaces.id, first.id));

      const retiredSelection = await runSelection();
      expect(retiredSelection.reusableExistingExecutionWorkspace).toBeNull();
      await expect(
        preparePluginWorkspace(db, f.workers, {
          ...f.input,
          existingWorkspaceId:
            retiredSelection.reusableExistingExecutionWorkspace?.id ?? issueRow!.executionWorkspaceId,
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: "Workspace storage is retired or awaiting cleanup",
        details: { code: "task_workspace_binding_unavailable" },
      });
    });

    it.each([
      {
        label: "archived and removed workspace",
        status: "archived" as const,
        removed: true,
        restoring: false,
      },
      {
        label: "archived workspace without provider removal",
        status: "archived" as const,
        removed: false,
        restoring: false,
      },
      {
        label: "cleanup_failed workspace",
        status: "cleanup_failed" as const,
        removed: false,
        restoring: false,
      },
      {
        label: "active workspace marked removed",
        status: "active" as const,
        removed: true,
        restoring: false,
      },
      {
        label: "restoration-pending workspace",
        status: "archived" as const,
        removed: false,
        restoring: true,
      },
    ])("refuses to prepare an already-$label before lease placement with permanent task_workspace_binding_unavailable instead of retryable plugin_workspace_lifecycle_changed", async ({
      status,
      removed,
      restoring,
    }) => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({
        manifestJson: {
          ...plugin.manifestJson,
          capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
          environmentDrivers: [
            {
              driverKey: "tasks",
              displayName: "Tasks",
              configSchema: { type: "object" },
              supportsTasks: true,
              sessionHandoffVersion: 1,
            },
          ],
          workspaceProvider: {
            ...plugin.manifestJson.workspaceProvider!,
            workspaceVerificationVersion: 1,
          },
        },
      }).where(eq(plugins.id, f.pluginId));
      const [environmentRow] = await db.insert(environments).values({
        name: `Workspace Launcher ${f.pluginId}`,
        driver: "plugin",
        status: "active",
        config: { pluginKey: plugin.pluginKey, driverKey: "tasks" },
      }).returning();
      const environment = { ...environmentRow, driver: "plugin" as const };
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;

      if (removed && status === "archived") {
        await db
          .update(executionWorkspaces)
          .set({ status: "archived", closedAt: new Date(), cleanupReason: "manual_archive" })
          .where(eq(executionWorkspaces.id, workspace.id));
        await removePluginWorkspace(db, f.workers, workspace, "a".repeat(40));
      } else {
        await db
          .update(executionWorkspaces)
          .set({
            status,
            closedAt: status === "active" ? null : new Date(),
            cleanupReason: status === "active" ? null : "manual_archive",
            metadata: {
              ...workspace.metadata,
              workspaceProviderRemoved: removed,
              ...(restoring ? { workspaceProviderRestoration: { generation: 1 } } : {}),
            },
          })
          .where(eq(executionWorkspaces.id, workspace.id));
      }

      const [beforeReject] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace.id));
      const callsAfterClose = f.calls.length;
      const acquireTaskLease = vi.fn(async () => ({
        leaseId: randomUUID(),
        taskLease: {
          environmentId: environment.id,
          driverKey: "tasks",
          providerLeaseId: randomUUID(),
        },
      }));

      await expect(
        preparePluginWorkspace(db, f.workers, {
          ...f.input,
          environment,
          existingWorkspaceId: workspace.id,
          acquireTaskLease,
        }),
      ).rejects.toMatchObject({
        status: 422,
        details: { code: "task_workspace_binding_unavailable" },
      });

      expect(acquireTaskLease).not.toHaveBeenCalled();
      expect(f.calls.slice(callsAfterClose)).toHaveLength(0);
      const [afterReject] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace.id));
      expect(afterReject).toEqual(beforeReject);
      expect(NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has("task_workspace_binding_unavailable")).toBe(true);
      expect(
        continuesAutomatically({
          status: "failed",
          errorCode: "task_workspace_binding_unavailable",
          retryOfRunId: null,
          scheduledRetryReason: null,
          contextSnapshot: null,
          resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
        }),
      ).toBe(false);

      // verifyExisting returns null cleanly so retry fallback can allocate a fresh workspace.
      await expect(
        preparePluginWorkspace(db, f.workers, {
          ...f.input,
          environment,
          existingWorkspaceId: workspace.id,
          verifyExisting: true,
        }),
      ).resolves.toBeNull();
    });

    it.each(["retired", "removal_pending"] as const)(
      "returns null under verifyExisting when a plugin workspace is %s",
      async (state) => {
        const f = await fixture();
        const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
        await db.update(plugins).set({
          manifestJson: {
            ...plugin.manifestJson,
            workspaceProvider: {
              ...plugin.manifestJson.workspaceProvider!,
              workspaceVerificationVersion: 1,
            },
          },
        }).where(eq(plugins.id, f.pluginId));
        const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
        await db
          .update(executionWorkspaces)
          .set({
            status: "archived",
            closedAt: new Date(),
            metadata: {
              ...workspace.metadata,
              ...(state === "retired"
                ? { workspaceProviderRetired: true }
                : { workspaceProviderRemoval: { generation: 0 } }),
            },
          })
          .where(eq(executionWorkspaces.id, workspace.id));

        await expect(
          preparePluginWorkspace(db, f.workers, {
            ...f.input,
            existingWorkspaceId: workspace.id,
            verifyExisting: true,
          }),
        ).resolves.toBeNull();
      },
    );

    it("refuses inside prepare() with plugin_workspace_lifecycle_changed if workspaceProviderRemoved becomes true after placement", async () => {
      const f = await fixture();
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, f.pluginId));
      await db.update(plugins).set({
        manifestJson: {
          ...plugin.manifestJson,
          capabilities: [...plugin.manifestJson.capabilities, "environment.drivers.register"],
          environmentDrivers: [
            {
              driverKey: "tasks",
              displayName: "Tasks",
              configSchema: { type: "object" },
              supportsTasks: true,
              sessionHandoffVersion: 1,
            },
          ],
        },
      }).where(eq(plugins.id, f.pluginId));
      const [environmentRow] = await db.insert(environments).values({
        name: `Workspace Launcher ${f.pluginId}`,
        driver: "plugin",
        status: "active",
        config: { pluginKey: plugin.pluginKey, driverKey: "tasks" },
      }).returning();
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
      const callsBefore = f.calls.length;
      const taskLease = { environmentId: environmentRow.id, driverKey: "tasks", providerLeaseId: randomUUID() };

      await expect(
        preparePluginWorkspace(db, f.workers, {
          ...f.input,
          environment: { ...environmentRow, driver: "plugin" as const },
          existingWorkspaceId: workspace.id,
          acquireTaskLease: async () => {
            await db
              .update(executionWorkspaces)
              .set({
                metadata: sql`coalesce(${executionWorkspaces.metadata}, '{}'::jsonb) || '{"workspaceProviderRemoved":true}'::jsonb`,
              })
              .where(eq(executionWorkspaces.id, workspace.id));
            return { leaseId: randomUUID(), taskLease };
          },
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: "Workspace lifecycle changed; reopen before preparing",
        details: { code: "plugin_workspace_lifecycle_changed" },
      });
      expect(f.calls.slice(callsBefore)).toHaveLength(0);
    });

    it("re-checks under the lifecycle lock and succeeds when a concurrent reopen completes before placement", async () => {
      const f = await fixture();
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
      await db
        .update(executionWorkspaces)
        .set({
          status: "archived",
          closedAt: new Date(),
          cleanupReason: "manual_archive",
          metadata: {
            ...workspace.metadata,
            workspaceProviderRemoved: true,
          },
        })
        .where(eq(executionWorkspaces.id, workspace.id));

      let markReopenLockHeld!: () => void;
      const reopenLockHeld = new Promise<void>((resolve) => {
        markReopenLockHeld = resolve;
      });
      let releaseConcurrentReopen!: () => void;
      const concurrentReopen = withExecutionWorkspaceLifecycleLock(db, workspace.id, async (tx) => {
        markReopenLockHeld();
        await new Promise<void>((resolve) => {
          releaseConcurrentReopen = resolve;
        });
        await tx
          .update(executionWorkspaces)
          .set({
            status: "active",
            closedAt: null,
            cleanupReason: null,
            metadata: {
              ...workspace.metadata,
              workspaceProviderRemoved: false,
              lifecycleGeneration: 1,
            },
          })
          .where(eq(executionWorkspaces.id, workspace.id));
      });

      await reopenLockHeld;
      const preparing = preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId: workspace.id,
      });
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [waiter] = await db.execute(sql`
          select count(*)::int as count
          from pg_locks
          where locktype = 'advisory'
            and not granted
            and (((classid::bigint << 32) | (objid::bigint & x'ffffffff'::bigint))
              = hashtextextended(${`execution_workspace_lifecycle:${workspace.id}`}, 0))
        `);
        if (Number(waiter?.count ?? 0) > 0) break;
        if (attempt === 199) {
          releaseConcurrentReopen();
          throw new Error("preparePluginWorkspace did not contend on the workspace lifecycle lock");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      releaseConcurrentReopen();
      await concurrentReopen;

      const prepared = await preparing;
      expect(prepared).toMatchObject({
        id: workspace.id,
        status: "active",
        metadata: expect.objectContaining({
          workspaceProviderRemoved: false,
          lifecycleGeneration: 1,
        }),
      });
    });

    it("idle-expires a 7d+ clean plugin workspace on a non-terminal issue and restores it on reopen", async () => {
      const f = await fixture();
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
      const baseNow = Date.now();
      const eightDaysAgo = new Date(baseNow - 8 * 24 * 60 * 60 * 1000);
      await db
        .update(executionWorkspaces)
        .set({ lastUsedAt: eightDaysAgo, updatedAt: eightDaysAgo })
        .where(eq(executionWorkspaces.id, workspace.id));

      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
        now: () => new Date(baseNow),
      });
      const sweep = await svc.sweepTerminalWorkspaces(100, undefined, {
        targets: { workspaceIds: [workspace.id], issueIds: [] },
      });
      expect(sweep).toMatchObject({ eligible: 1, archived: 1, cleanupFailed: 0 });
      expect(f.calls.some((call) => call.operation.kind === "inspect")).toBe(true);
      expect(f.calls.some((call) => call.operation.kind === "remove")).toBe(true);

      const [archived] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace.id));
      expect(archived.status).toBe("archived");
      expect(archived.cleanupReason).toBe("idle_expired");
      expect(archived.metadata?.workspaceProviderRemoved).toBe(true);

      // Reopening the idle-expired plugin workspace cleanly restores it from its recorded branch/source.
      f.relocate();
      const reopened = await svc.reopenClosedIsolatedExecutionWorkspaceForIssue({
        workspaceId: workspace.id,
        issue: { id: f.issueId, companyId: f.companyId, projectId: f.input.projectId },
        actor: { agentId: f.input.agentId, actorType: "agent" },
        authorizationActor: {
          type: "board",
          source: "local_implicit",
          userId: "local-board",
          companyIds: [f.companyId],
          isInstanceAdmin: true,
        },
      });
      expect(reopened).toMatchObject({ ok: true, reopened: true });
      const [restored] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace.id));
      expect(restored.status).toBe("active");
      expect(restored.cleanupReason).toBeNull();
      expect(restored.providerRef).toBe(`checkout:${workspace.id}:restored`);
      expect(restored.metadata?.workspaceProviderRemoved).toBe(false);

      // Verify selectHeartbeatEnvironment also auto-reopens an idle_expired plugin workspace.
      await db
        .update(executionWorkspaces)
        .set({
          status: "archived",
          closedAt: new Date(baseNow),
          cleanupReason: "idle_expired",
          metadata: { ...restored.metadata, workspaceProviderRemoved: true },
        })
        .where(eq(executionWorkspaces.id, workspace.id));
      const [agentRow] = await db.select().from(agents).where(eq(agents.id, f.input.agentId));
      const [issueRow] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      const [projectRow] = await db.select().from(projects).where(eq(projects.id, f.input.projectId!));
      const [nextRun] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: f.companyId,
          agentId: f.input.agentId,
          issueId: f.issueId,
          invocationSource: "manual",
          status: "running",
        })
        .returning();
      const selection = await selectHeartbeatEnvironment(db, {
        run: {
          id: nextRun.id,
          runtimeMode: "legacy",
          runnerProfileJson: null,
          scheduledRetryReason: null,
          scheduledRetryAttempt: 0,
          contextSnapshot: {},
        },
        agent: {
          id: agentRow.id,
          companyId: agentRow.companyId,
          adapterType: agentRow.adapterType,
          adapterConfig: {},
          defaultEnvironmentId: agentRow.defaultEnvironmentId,
        },
        task: {
          freshWorkspace: null,
          issueRef: {
            id: issueRow.id,
            projectWorkspaceId: issueRow.projectWorkspaceId,
            executionWorkspaceId: issueRow.executionWorkspaceId,
            executionWorkspacePreference: issueRow.executionWorkspacePreference,
          },
          issueContext: {
            assigneeAgentId: issueRow.assigneeAgentId,
            executionWorkspaceSettings: issueRow.executionWorkspaceSettings,
          },
          issueId: issueRow.id,
          context: { issueId: issueRow.id },
          executionProjectId: projectRow.id,
          workspaceProjectContext: { hasWorkspace: true },
          boundSourceWorkspace: null,
          hasSelectedWorkspaceSource: true,
          taskWorkspaceIntent: issueRow.workspaceSelection,
          responsibleUserId: null,
        },
        policy: {
          trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
          requestedExecutionWorkspaceMode: "isolated_workspace",
          isolatedWorkspacesEnabled: true,
          projectExecutionWorkspacePolicy: projectRow.executionWorkspacePolicy as never,
          issueExecutionWorkspaceSettings: null,
        },
        config: {
          config: {},
          sourceWorkspaceConfig: {},
          issueAssigneeOverrides: null,
        },
        services: {
          executionWorkspacesSvc: svc,
          environmentsSvc: environmentService(db),
          instanceSettings: instanceSettingsService(db),
          findSharedWorkspaceHolder: async () => null,
          findExecutionWorkspaceHolder: async () => null,
        },
      });
      expect(selection.reusableExistingExecutionWorkspace).toMatchObject({
        id: workspace.id,
        status: "active",
        cleanupReason: null,
      });
    });

    it("does not touch a plugin workspace younger than the idle expiration threshold", async () => {
      const f = await fixture();
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, f.issueId));
      const baseNow = Date.now();
      const sixDaysAgo = new Date(baseNow - 6 * 24 * 60 * 60 * 1000);
      await db
        .update(executionWorkspaces)
        .set({ lastUsedAt: sixDaysAgo, updatedAt: sixDaysAgo })
        .where(eq(executionWorkspaces.id, workspace.id));

      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
        now: () => new Date(baseNow),
      });
      const sweep = await svc.sweepTerminalWorkspaces(100, undefined, {
        targets: { workspaceIds: [workspace.id], issueIds: [] },
      });
      expect(sweep).toMatchObject({ eligible: 0, archived: 0, skippedNonTerminalTree: 1 });
      expect(f.calls.some((call) => call.operation.kind === "inspect")).toBe(false);
      expect(await svc.nextTerminalWorkspaceSweepAt()).toBe(sixDaysAgo.getTime() + 7 * 24 * 60 * 60 * 1000);
    });

    it("does not destroy a 7d+ dirty or unpushed plugin workspace and backs off re-inspection for 24h", async () => {
      const f = await fixture();
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
      f.dirty();
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
      let clock = Date.now();
      const fifteenDaysAgo = new Date(clock - 15 * 24 * 60 * 60 * 1000);
      await db
        .update(executionWorkspaces)
        .set({ lastUsedAt: fifteenDaysAgo, updatedAt: fifteenDaysAgo })
        .where(eq(executionWorkspaces.id, workspace.id));

      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: f.workers,
        now: () => new Date(clock),
      });
      const first = await svc.sweepTerminalWorkspaces(100, undefined, {
        targets: { workspaceIds: [workspace.id], issueIds: [] },
      });
      expect(first).toMatchObject({ eligible: 0, archived: 0, skippedUndelivered: 1 });
      expect(f.calls.filter((call) => call.operation.kind === "inspect")).toHaveLength(1);
      expect(f.calls.some((call) => call.operation.kind === "remove")).toBe(false);

      const [kept] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      expect(kept.status).toBe("active");
      expect(kept.metadata?.terminalInspectionHold).toMatchObject({
        reason: "local_data",
        recheckAt: new Date(clock + 24 * 60 * 60 * 1000).toISOString(),
      });

      // Immediate second sweep skips without hammering the plugin provider.
      const second = await svc.sweepTerminalWorkspaces(100, undefined, {
        targets: { workspaceIds: [workspace.id], issueIds: [] },
      });
      expect(second).toMatchObject({ skippedBackoff: 1, archived: 0 });
      expect(f.calls.filter((call) => call.operation.kind === "inspect")).toHaveLength(1);
      expect(await svc.nextTerminalWorkspaceSweepAt()).toBe(clock + 24 * 60 * 60 * 1000);

      // After 24h, it re-inspects once.
      clock += 24 * 60 * 60 * 1000;
      await svc.sweepTerminalWorkspaces(100, undefined, {
        targets: { workspaceIds: [workspace.id], issueIds: [] },
      });
      expect(f.calls.filter((call) => call.operation.kind === "inspect")).toHaveLength(2);
    });

    it.each(["active_run", "active_lease", "running_operation"] as const)(
      "does not idle-prune a 7d+ plugin workspace when %s is present",
      async (holder) => {
        const f = await fixture();
        const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
        await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
        if (holder !== "active_run") {
          await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
        }
        if (holder === "active_lease") {
          await db.insert(environmentLeases).values({
            companyId: f.companyId,
            issueId: f.issueId,
            heartbeatRunId: f.runId,
            provider: "plugin:test:tasks",
            executionWorkspaceId: workspace.id,
            leasePolicy: "ephemeral",
            status: "active",
            releasedAt: null,
          });
        }
        if (holder === "running_operation") {
          await db.insert(workspaceOperations).values({
            companyId: f.companyId,
            executionWorkspaceId: workspace.id,
            heartbeatRunId: f.runId,
            phase: "prepare",
            status: "running",
          });
        }
        const baseNow = Date.now();
        const tenDaysAgo = new Date(baseNow - 10 * 24 * 60 * 60 * 1000);
        await db
          .update(executionWorkspaces)
          .set({ lastUsedAt: tenDaysAgo, updatedAt: tenDaysAgo })
          .where(eq(executionWorkspaces.id, workspace.id));

        const svc = executionWorkspaceService(db, {
          pluginWorkerManager: f.workers,
          now: () => new Date(baseNow),
        });
        const sweep = await svc.sweepTerminalWorkspaces(100, undefined, {
          targets: { workspaceIds: [workspace.id], issueIds: [] },
        });
        expect(sweep).toMatchObject({ eligible: 0, archived: 0, skippedActiveRun: 1 });
        expect(f.calls.some((call) => call.operation.kind === "inspect")).toBe(false);
        expect(f.calls.some((call) => call.operation.kind === "remove")).toBe(false);
      },
    );

    it("enforces the per-sweep batch limit for idle plugin workspace pruning", async () => {
      const baseNow = Date.now();
      const tenDaysAgo = new Date(baseNow - 10 * 24 * 60 * 60 * 1000);
      const fixtures = [await fixture()];
      for (let i = 1; i < 4; i += 1) {
        fixtures.push(await fixture(fixtures[0]!.companyId));
      }
      const workersByPluginId = new Map<string, WorkspaceWorkers>(fixtures.map((item) => [item.pluginId, item.workers]));
      const multiWorkers: WorkspaceWorkers = {
        getWorker: (id) => workersByPluginId.get(id)?.getWorker(id),
        call: (id, method, params, timeoutMs) => workersByPluginId.get(id)!.call(id, method, params, timeoutMs),
      };
      const workspaceIds: string[] = [];
      for (let i = 0; i < fixtures.length; i += 1) {
        const item = fixtures[i]!;
        const ws = (await preparePluginWorkspace(db, item.workers, {
          ...item.input,
          branchName: `idle-branch-${i}`,
        }))!;
        await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, item.runId));
        await db
          .update(executionWorkspaces)
          .set({ lastUsedAt: tenDaysAgo, updatedAt: tenDaysAgo })
          .where(eq(executionWorkspaces.id, ws.id));
        workspaceIds.push(ws.id);
      }

      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: multiWorkers,
        pluginWorkspaceIdlePrunePerSweep: 2,
        now: () => new Date(baseNow),
      });
      const pass1 = await svc.sweepTerminalWorkspaces(100, undefined, {
        targets: { workspaceIds, issueIds: [] },
      });
      expect(pass1.archived).toBe(2);

      const pass2 = await svc.sweepTerminalWorkspaces(100, undefined, {
        targets: { workspaceIds, issueIds: [] },
      });
      expect(pass2.archived).toBe(2);
    });

    it("retries cleanup_failed idle-expired plugin workspaces with escalating exponential backoff", async () => {
      const f = await fixture();
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
      let clock = Date.now();
      const tenDaysAgo = new Date(clock - 10 * 24 * 60 * 60 * 1000);
      await db
        .update(executionWorkspaces)
        .set({ lastUsedAt: tenDaysAgo, updatedAt: tenDaysAgo })
        .where(eq(executionWorkspaces.id, workspace.id));

      const baseCall = f.workers.call.bind(f.workers);
      let removeAttempts = 0;
      const flakyWorkers = {
        getWorker: f.workers.getWorker,
        call: async (...args: Parameters<WorkspaceWorkers["call"]>) => {
          if ((args[2] as any).operation.kind === "remove" && ++removeAttempts <= 2) {
            throw new Error("transient storage timeout");
          }
          return baseCall(...args);
        },
      } as unknown as WorkspaceWorkers;

      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: flakyWorkers,
        now: () => new Date(clock),
      });
      const sweep = () =>
        svc.sweepTerminalWorkspaces(100, undefined, {
          targets: { workspaceIds: [workspace.id], issueIds: [] },
        });

      // Attempt 1: remove fails -> cleanup_failed with failures=1, retryAt=+5m
      expect(await sweep()).toMatchObject({ cleanupFailed: 1 });
      const [after1] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      expect(after1.status).toBe("cleanup_failed");
      expect(after1.cleanupReason).toMatch(/^idle_expired \| /);
      expect(after1.metadata?.terminalCleanupRetry).toMatchObject({
        failures: 1,
        retryAt: new Date(clock + 5 * 60 * 1000).toISOString(),
      });

      // Before retryAt: backed off
      expect(await sweep()).toMatchObject({ skippedBackoff: 1 });

      // Attempt 2 (+5m): remove fails again -> failures escalates to 2, retryAt=+10m
      clock += 5 * 60 * 1000;
      expect(await sweep()).toMatchObject({ cleanupFailed: 1 });
      const [after2] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      expect(after2.status).toBe("cleanup_failed");
      expect(after2.metadata?.terminalCleanupRetry).toMatchObject({
        failures: 2,
        retryAt: new Date(clock + 10 * 60 * 1000).toISOString(),
      });

      // Before +10m: still backed off
      clock += 5 * 60 * 1000;
      expect(await sweep()).toMatchObject({ skippedBackoff: 1 });

      // Attempt 3 (+10m total): remove succeeds -> archived with idle_expired, retry cleared
      clock += 5 * 60 * 1000;
      expect(await sweep()).toMatchObject({ archived: 1, cleanupFailed: 0 });
      const [settled] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      expect(settled.status).toBe("archived");
      expect(settled.cleanupReason).toBe("idle_expired");
      expect(settled.metadata?.workspaceProviderRemoved).toBe(true);
      expect(settled.metadata).not.toHaveProperty("terminalCleanupRetry");
    });

    it("honors a saved 24h inspection hold on closed idle-expired retries before recheckAt", async () => {
      const f = await fixture();
      const workspace = (await preparePluginWorkspace(db, f.workers, f.input))!;
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
      let clock = Date.now();
      const tenDaysAgo = new Date(clock - 10 * 24 * 60 * 60 * 1000);
      await db
        .update(executionWorkspaces)
        .set({
          status: "cleanup_failed",
          closedAt: tenDaysAgo,
          cleanupReason: "idle_expired | transient error",
          lastUsedAt: tenDaysAgo,
          updatedAt: tenDaysAgo,
        })
        .where(eq(executionWorkspaces.id, workspace.id));

      let inspectCalls = 0;
      const dirtyWorkers = {
        getWorker: f.workers.getWorker,
        call: async (...args: Parameters<WorkspaceWorkers["call"]>) => {
          if ((args[2] as any).operation.kind === "inspect") {
            inspectCalls += 1;
            const base = await f.workers.call(...args);
            return {
              ...(base as Record<string, unknown>),
              hasDirtyTrackedFiles: true,
              hasLocalOnlyData: true,
            };
          }
          return f.workers.call(...args);
        },
      } as unknown as WorkspaceWorkers;

      const svc = executionWorkspaceService(db, {
        pluginWorkerManager: dirtyWorkers,
        now: () => new Date(clock),
      });
      const sweep = () =>
        svc.sweepTerminalWorkspaces(100, undefined, {
          targets: { workspaceIds: [workspace.id], issueIds: [] },
        });

      expect(await sweep()).toMatchObject({ skippedUndelivered: 1, archived: 0 });
      expect(inspectCalls).toBe(1);

      // A subsequent sweep (even from a fresh service instance) before recheckAt
      // must honor the saved hold without calling inspect again.
      clock += 60 * 60 * 1000;
      const restartedSvc = executionWorkspaceService(db, {
        pluginWorkerManager: dirtyWorkers,
        now: () => new Date(clock),
      });
      expect(
        await restartedSvc.sweepTerminalWorkspaces(100, undefined, {
          targets: { workspaceIds: [workspace.id], issueIds: [] },
        }),
      ).toMatchObject({ skippedBackoff: 1, archived: 0 });
      expect(inspectCalls).toBe(1);

      // After 24h, it re-inspects.
      clock += 24 * 60 * 60 * 1000;
      expect(
        await restartedSvc.sweepTerminalWorkspaces(100, undefined, {
          targets: { workspaceIds: [workspace.id], issueIds: [] },
        }),
      ).toMatchObject({ skippedUndelivered: 1, archived: 0 });
      expect(inspectCalls).toBe(2);
    });
  },
);

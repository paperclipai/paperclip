import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runtimeApi from "../../runtime-api.js";
import * as runner from "../../vendor/paperclip-runner/index.js";
import * as live from "./live-assigned-mcp-tools.js";
import * as directCandidates from "../tool-access/profiles/direct-candidates.js";
import type { ToolGatewayService } from "../tool-gateway.js";
import { LIVE_APP_CONTRACT } from "./app-tool-contract.js";
import { createRunnerdBackend, scopedRunnerdStateRoot } from "./native-session-executor.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import { nativeToolCatalogFallbackMode, retryRejectedToolCatalog } from "./native-tool-catalog-fallback.js";

const { authorizedToolSetForProvider, waitForRunnerCommand } = await import(new URL(
  "../../../../packages/paperclip-runner/src/live/runnerd-codex-transport.ts", import.meta.url,
).href);
const { codexSemanticToolSpecs } = await import(new URL(
  "../../../../packages/paperclip-runner/src/drivers/codex/codex-driver-values.ts", import.meta.url,
).href);

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("native catalog startup fallback", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-tool-fallback-");
    db = createDb(temp.connectionString);
  }, 90_000);
  afterAll(async () => { await temp?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const runnerInstanceId = randomUUID(), normalizedSessionId = randomUUID();
    const runtimeContext = nativeRuntimeContextFixture();
    runtimeContext.mcp.assignmentSetId = LIVE_APP_CONTRACT;
    runtimeContext.aggregateDigest = runner.canonicalNativeRuntimeContextDigest(runtimeContext);
    const execution = buildNativeExecutionInput({
      companyId, agentId, runId, normalizedSessionId, provider: "codex",
      issue: { id: issueId, identifier: "FB-1", title: "Fixture", description: null, workMode: "standard" },
      taskPrompt: "Keep this task",
      workspace: { id: runId, cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
      completionContract: {
        id: randomUUID(), sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Test", criteria: [{ id: "objective", requirement: "Answer" }] },
      },
      runtimeContext,
    });
    const claim = { controllerBootId: randomUUID(), attempt: 1, controllerGeneration: 1, leaseOwner: randomUUID() };
    await db.insert(companies).values({ id: companyId, name: "Fallback", issuePrefix: `FB${companyId.slice(0, 5).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Fixture", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, scopeKind: "issue", issueId, nativeIssueId: issueId,
      runnerInstanceId, nativeSessionId: normalizedSessionId, status: "running", runtimeMode: "native",
      runnerProfileJson: { preserved: true, nativeExecutionInput: execution },
    });
    await db.insert(nativeRunFinalizations).values({
      companyId, issueId, runId, phase: "observed", ...claim, leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    const reserved = ["get_identity", "paperclip_search_assigned_tools", "paperclip_call_assigned_tool"]
      .map(name => ({ name, description: "Required", inputSchema: {} }));
    const direct = Array.from({ length: 60 }, (_, index) => ({ name: `app_${index}`, description: "Lookup", inputSchema: {} }));
    const authorizedTools = authorizedToolSetForProvider("aws_agentcore", [...reserved, ...direct, ...codexSemanticToolSpecs()]);
    const controller = new AbortController();
    const result = {
      commandId: "first", commandType: "run.prepare", controllerSeq: 1, status: "failed",
      result: { code: "command_execution_failed", classification: "initial_tool_catalog_capacity" },
    };
    const error = await waitForRunnerCommand({
      type: result.commandType, deadline: Date.now() + 1000, abortOnClose: true,
      identity: { runId, normalizedSessionId, runnerInstanceId, environmentLeaseId: "environment", turnId: "turn", itemId: "item" },
      isClosed: () => false, throwIfFailed: () => {}, runnerHasExited: async () => false, failureCode: () => "startup_failed",
      command: () => ({ ...result, result, payload: { authorizedTools } }),
    }).catch((cause: unknown) => cause);
    const retireRejectedBootstrap = vi.fn(async () => "retired" as const);
    const launchFresh = vi.fn(async (_execution: Parameters<typeof retryRejectedToolCatalog>[1]["execution"], _tools: readonly Readonly<Record<string, unknown>>[]) => "opened");
    const input = { runnerInstanceId, normalizedSessionId, claim, execution, error, reserved, direct, signal: controller.signal,
      retireRejectedBootstrap, launchFresh };
    const profile = async () => (await db.select({ value: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId)))[0]!.value;
    return { runId, input, profile, controller };
  }

  it.each(["unsent", "retired", "unconfirmed", "other process"])("only replaces a proven cold run.prepare refusal (%s)", async outcome => {
    const home = await mkdtemp(join(tmpdir(), "catalog-retry-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_RUNNER_BINARY", process.execPath);
    try {
      const { runId, input, profile } = await fixture();
      const { execution, runnerInstanceId, normalizedSessionId, reserved, direct, claim } = input;
      const { companyId, issueId, agentId, executionWorkspaceId } = execution.binding;
      const root = scopedRunnerdStateRoot(execution);
      const identity = { runId, runnerInstanceId, normalizedSessionId, environmentLeaseId: executionWorkspaceId,
        turnId: `turn-${runId}`, itemId: `item-${runId}` };
      if (outcome === "unsent") for (const tool of direct) tool.description = "a".repeat(1024);
      const assignments = { prepareDirectTools: vi.fn(), directToolNames: direct.map(tool => tool.name), deferDirectTools: vi.fn(), close: vi.fn() };
      vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://localhost");
      vi.spyOn(live, "liveAppsForExecution").mockResolvedValue(assignments as never);
      vi.spyOn(PaperclipRunnerToolAuthority.prototype, "definitions").mockImplementation(() =>
        assignments.deferDirectTools.mock.calls.length ? reserved : [...reserved, ...direct]);
      const accepted = vi.fn();
      const onSpawn = vi.fn(async ({ pid, processGroupId, startedAt }: { pid: number; processGroupId: number | null; startedAt: string }) => {
        await db.update(heartbeatRuns).set({ processPid: outcome === "other process" ? pid + 1 : pid, processGroupId, processStartedAt: new Date(startedAt) })
          .where(eq(heartbeatRuns.id, runId));
      });
      const builds = vi.spyOn(runner, "createNativeSessionBackend").mockImplementation((_execution, options) => ({
        openSession: async (session: unknown) => {
          const core = new runner.DurablePrpControlPlane({ identity, stateDirectory: join(root, "control-plane"),
            expectedRunnerVersion: "0.3.0", expectedRunnerDigest: `sha256:${"a".repeat(64)}` });
          try {
            const authorizedTools = authorizedToolSetForProvider("codex", [...options!.dynamicTools!, ...codexSemanticToolSpecs()]);
            const payload = { provider: { kind: "codex", instructions: "a".repeat(480_000) }, authorizedTools };
            core.persistRunAttachTemplate(payload);
            const command = core.queueCommand("run.prepare", payload);
            if (outcome !== "unsent" && options!.dynamicTools!.length > reserved.length) {
              const result = { commandId: command.commandId, commandType: command.type, controllerSeq: command.controllerSeq,
                status: "failed", result: { code: "command_execution_failed", classification: "initial_tool_catalog_capacity" } };
              const rejected = { ...command, status: "failed", result };
              Object.assign(core.store.state.commands[0]!, rejected);
              core.queueCommand("session.open", { reuse: "same_session" });
              await options!.onSpawn!({ pid: 42, processGroupId: 42, startedAt: new Date().toISOString() });
              const error = await waitForRunnerCommand({
                type: command.type, identity, deadline: Date.now() + 1000, abortOnClose: true,
                isClosed: () => false, throwIfFailed: () => {}, runnerHasExited: async () => false,
                failureCode: () => "startup_failed", command: () => rejected,
              }).catch((cause: unknown) => cause);
              throw Object.assign(error, { runnerExitConfirmed: outcome !== "unconfirmed" });
            }
            accepted(session);
            return { close: async () => {} };
          } finally { await core.stop(); }
        },
      } as never));
      const backend = await createRunnerdBackend({ db, execution, runnerInstanceId, onSpawn, toolCatalogStartup: { mode: "initial", claim } });
      expect(assignments.prepareDirectTools).toHaveBeenCalledOnce();
      const session = { identity: { companyId, issueId, agentId, runId, sessionId: normalizedSessionId } };
      if (outcome === "unconfirmed" || outcome === "other process") {
        await expect(backend.openSession(session)).rejects.toThrow("initial_tool_catalog_capacity");
        expect(accepted).not.toHaveBeenCalled();
        expect(assignments.deferDirectTools).not.toHaveBeenCalled();
        expect(nativeToolCatalogFallbackMode(await profile(), runId)).toBe("initial");
        return;
      }
      const opened = await backend.openSession(session);
      await opened.close({ reason: "done" });
      expect(accepted).toHaveBeenCalledExactlyOnceWith(session);
      expect(builds.mock.calls.map(([, options]) => options!.dynamicTools)).toEqual([[...reserved, ...direct], reserved]);
      expect(builds.mock.calls[1]![0]).toEqual(builds.mock.calls[0]![0]);
      expect(assignments.deferDirectTools).toHaveBeenCalledOnce();
      expect(onSpawn).toHaveBeenCalledTimes(outcome === "unsent" ? 0 : 1);
      expect(await db.select({ pid: heartbeatRuns.processPid }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))
        .toEqual([{ pid: null }]);
      expect(nativeToolCatalogFallbackMode(await profile(), runId)).toBe("deferred");
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each(["retired", "unconfirmed"] as const)("handles plugin-task sandbox run.prepare catalog rejection (%s)", async outcome => {
    const home = await mkdtemp(join(tmpdir(), "catalog-plugin-task-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_RUNNER_BINARY", process.execPath);
    try {
      const { runId, input, profile } = await fixture();
      const { execution, runnerInstanceId, normalizedSessionId, claim } = input;
      const { companyId, issueId, agentId } = execution.binding;
      const leaseId = randomUUID();
      const root = scopedRunnerdStateRoot(execution);
      const identity = {
        runId, runnerInstanceId, normalizedSessionId, environmentLeaseId: leaseId,
        turnId: `turn-${runId}`, itemId: `item-${runId}`,
      };
      vi.stubEnv("PAPERCLIP_RUNNER_API_TOOLS_ENABLED", "true");
      vi.stubEnv("PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS", companyId);
      const connectionId = randomUUID();
      const candidates = Array.from({ length: 256 }, (_, i) => ({
        connectionId, catalogEntryId: randomUUID(), toolName: `app_${i}`,
      }));
      const read = vi.spyOn(directCandidates, "readDirectToolCandidates")
        .mockImplementation(async (_db, { limit }) => candidates.slice(0, limit));
      const discover = vi.fn(async ({ catalogEntryIds }: { catalogEntryIds: string[] }) => ({
        session: { id: randomUUID(), token: randomUUID(), expiresAt: new Date(Date.now() + 60_000) },
        tools: catalogEntryIds.map((catalogEntryId, i) => ({
          connectionId, catalogEntryId, name: `app_${i}`, displayName: "Lookup", description: "Lookup",
          operationDigest: String(i), ref: `ref-${i}`, risk: "read",
        })),
      }));
      const assignments = live.createLiveAssignedMcpTools({
        db, binding: { companyId, agentId, issueId, runId }, budget: { toolCatalog: undefined },
        gateway: { createSessionAndResolveRunTools: discover, revokeSession: vi.fn() } as unknown as ToolGatewayService,
      });
      const select = vi.spyOn(runner, "selectRunnerDirectTools");
      const defer = vi.spyOn(assignments, "deferDirectTools");
      vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://localhost");
      vi.spyOn(live, "liveAppsForExecution").mockResolvedValue(assignments);

      let activeTaskId = "task-1";
      let stopped = false;
      const taskOperations: Array<{ taskId: string; kind: string }> = [];
      const runnerTask = vi.fn(async (operation: unknown) => {
        const op = operation as { kind: string; configurationId?: string; provider?: string };
        taskOperations.push({ taskId: activeTaskId, kind: op.kind });
        switch (op.kind) {
          case "describe":
            if (!stopped) {
              // Discovery must proceed even when the plugin has not yet returned its capabilities.
              await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
              expect(select).not.toHaveBeenCalled();
            }
            if (stopped && activeTaskId === "task-1") {
              activeTaskId = "task-2";
              stopped = false;
            }
            return {
              kind: "description",
              taskId: activeTaskId,
              launchPreparationVersion: 1,
              projectAuthCheckVersion: 1,
              ...(activeTaskId === "task-1" ? { workspaceFileReadVersion: 1, workspaceFileWriteVersion: 1 } : {}),
              runner: { version: "0.3.0", digest: `sha256:${"a".repeat(64)}` },
            };
          case "prepare":
            return {
              kind: "prepared",
              taskId: activeTaskId,
              launch: {
                configurationId: `cfg-${activeTaskId}`,
                requirementsDigest: `sha256:${"b".repeat(64)}`,
                provider: { kind: "codex", workingDirectory: "/workspace" },
              },
            };
          case "check_project_auth":
            return {
              kind: "project_auth",
              taskId: activeTaskId,
              provider: op.provider,
              configurationId: op.configurationId,
              allowed: true,
            };
          case "submit":
            stopped = false;
            return { kind: "accepted", taskId: activeTaskId };
          case "connection":
            return {
              kind: "connection",
              taskId: activeTaskId,
              endpoint: {
                kind: "authenticated_websocket",
                websocketUrl: "wss://127.0.0.1:1/prp",
                generation: activeTaskId,
                secretHeaders: [],
              },
            };
          case "stop":
            stopped = true;
            return { kind: "accepted", taskId: activeTaskId };
          case "status":
            return {
              kind: "status",
              taskId: activeTaskId,
              phase: stopped ? "completed" : "running",
              executionStopped: stopped,
              sessionStateAvailable: false,
            };
          case "complete":
            return { kind: "accepted", taskId: activeTaskId };
          default:
            throw new Error(`Unexpected plugin task op: ${op.kind}`);
        }
      });

      const accepted = vi.fn();
      let capturedTransportOptions: Parameters<typeof runner.createRunnerdCodexTransport>[0] | undefined;
      vi.spyOn(runner, "createRunnerdCodexTransport").mockImplementation(transportOptions => {
        capturedTransportOptions = transportOptions;
        return { transport: {} as never } as never;
      });
      const builds = vi.spyOn(runner, "createNativeSessionBackend").mockImplementation((_execution, options) => {
        options!.codexTransportFactory?.();
        const transportOptions = capturedTransportOptions!;
        return {
          descriptor: async () => ({ kind: "codex", displayName: "Codex", version: "0.3.0", protocolVersion: "1" }),
          openSession: async (session: unknown) => {
            const core = new runner.DurablePrpControlPlane({
              identity, stateDirectory: join(root, "control-plane"),
              expectedRunnerVersion: "0.3.0", expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
            });
            try {
              const registration = await transportOptions.controlPlaneRegistration!(core, identity);
              const launch = await transportOptions.prepareLaunch!({
                schema: "paperclip.runner.launch-requirements.v1",
                identity,
                provider: "codex",
                model: "gpt-5",
                instructions: "You are a Paperclip agent.",
                runtimeContext: null,
                settings: {},
                approvalPolicy: "never",
                readOnly: false,
                preparedConversation: false,
                includeCollaborationModeInstructions: true,
              } as never);
              const authorizedTools = authorizedToolSetForProvider("codex", [...options!.dynamicTools!, ...codexSemanticToolSpecs()]);
              const payload = { provider: launch.provider, authorizedTools };
              core.persistRunAttachTemplate(payload);
              const command = core.queueCommand("run.prepare", payload);
              const result = {
                commandId: command.commandId, commandType: command.type, controllerSeq: command.controllerSeq,
                status: "failed", result: { code: "command_execution_failed", classification: "initial_tool_catalog_capacity" },
              };
              const rejected = { ...command, status: "failed", result };
              if (activeTaskId === "task-1") {
                Object.assign(core.store.state.commands[0]!, rejected);
              }
              core.queueCommand("session.open", { reuse: "same_session" });
              const handle = transportOptions.runnerProcessLauncher!({
                command: process.execPath,
                args: [],
                cwd: "/workspace",
                environment: {},
                nativeRunner: {
                  identity,
                  ticket: "ticket-1",
                  connection: { mode: "external" },
                  stateDirectory: "/remote/runner",
                  runnerVersion: "0.3.0",
                  runnerDigest: `sha256:${"a".repeat(64)}`,
                  maxOutboxBytes: 1024,
                  p0ReserveBytes: 256,
                  lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
                },
              });
              await vi.waitFor(() => expect(runnerTask).toHaveBeenCalledWith(expect.objectContaining({ kind: "submit" }), expect.anything()));
              if (activeTaskId === "task-1") {
                await registration.release();
                await registration.checkpoint?.("unsettled");
                await handle.completion;
                const error = await waitForRunnerCommand({
                  type: command.type, identity, deadline: Date.now() + 1000, abortOnClose: true,
                  isClosed: () => false, throwIfFailed: () => {}, runnerHasExited: async () => false,
                  failureCode: () => "startup_failed", command: () => rejected,
                }).catch((cause: unknown) => cause);
                throw Object.assign(error, { runnerExitConfirmed: outcome !== "unconfirmed" });
              }
              accepted({ session, launch });
              return { close: async () => {} };
            } finally {
              await core.stop();
            }
          },
        } as never;
      });

      const backend = await createRunnerdBackend({
        db,
        execution,
        runnerInstanceId,
        runnerIngressAuthorized: true,
        codeModeEnabled: true,
        runnerExecutionTarget: {
          kind: "remote",
          transport: "sandbox",
          environmentId: randomUUID(),
          leaseId,
          remoteCwd: "/workspace",
          runnerTask,
          sandboxLeaseAcquisition: { outcome: "acquired", providerLeaseId: "task-1" },
        } as never,
        toolCatalogStartup: { mode: "initial", claim },
      });
      const session = { identity: { companyId, issueId, agentId, runId, sessionId: normalizedSessionId } };
      const workspaceTools = ["register_deliverable", "download_artifact", "propose_pull_request"];
      expect(read).toHaveBeenCalledOnce();
      expect(discover).toHaveBeenCalledOnce();
      expect(select).toHaveBeenCalledOnce();
      const direct = assignments.directToolNames!;
      expect(direct.length).toBeGreaterThan(0);
      const initial = builds.mock.calls[0]![1]!.dynamicTools!;
      expect(initial.map(tool => tool.name)).toEqual(expect.arrayContaining([...workspaceTools, direct[0]]));
      expect(initial.length + codexSemanticToolSpecs().length).toBe(256);
      expect(initial.find(tool => tool.name === "run_paperclip_script")?.description).toContain(direct[0]);
      if (outcome === "unconfirmed") {
        await expect(backend.openSession(session)).rejects.toThrow("initial_tool_catalog_capacity");
        expect(accepted).not.toHaveBeenCalled();
        expect(defer).not.toHaveBeenCalled();
        expect(nativeToolCatalogFallbackMode(await profile(), runId)).toBe("initial");
        return;
      }

      const opened = await backend.openSession(session);
      await opened.close({ reason: "done" });
      expect(accepted).toHaveBeenCalledOnce();
      expect(builds).toHaveBeenCalledTimes(2);
      expect(select).toHaveBeenCalledOnce();
      const retry = builds.mock.calls[1]![1]!.dynamicTools!;
      expect(retry.map(tool => tool.name)).toEqual(initial.map(tool => tool.name)
        .filter(name => !direct.includes(String(name)) && !workspaceTools.includes(String(name))));
      expect(retry.find(tool => tool.name === "run_paperclip_script")?.description).not.toContain(direct[0]);
      expect(defer).toHaveBeenCalledOnce();
      expect(nativeToolCatalogFallbackMode(await profile(), runId)).toBe("deferred");
      expect(taskOperations).toContainEqual({ taskId: "task-1", kind: "stop" });
      expect(taskOperations).toContainEqual({ taskId: "task-1", kind: "complete" });
      expect(taskOperations).toContainEqual({ taskId: "task-2", kind: "prepare" });
      expect(taskOperations).toContainEqual({ taskId: "task-2", kind: "submit" });
      expect((backend as { warmAttachState?: { pluginTaskId?: string } }).warmAttachState?.pluginTaskId).toBe("task-2");
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("retains the exact task and all mandatory definitions and only starts the fallback once across races and restarts", async () => {
    const { runId, input, profile } = await fixture();
    expect(nativeToolCatalogFallbackMode(await profile(), runId)).toBe("initial");
    const results = await Promise.allSettled([retryRejectedToolCatalog(db, input), retryRejectedToolCatalog(db, input)]);
    expect(results.filter(entry => entry.status === "fulfilled")).toHaveLength(1);
    expect(input.retireRejectedBootstrap).toHaveBeenCalledExactlyOnceWith("first");
    expect(input.launchFresh).toHaveBeenCalledExactlyOnceWith(input.execution, input.reserved);
    const persisted = await profile();
    expect(persisted?.preserved).toBe(true);
    expect(nativeToolCatalogFallbackMode(persisted, runId)).toBe("deferred");
    expect(() => nativeToolCatalogFallbackMode(persisted, randomUUID())).toThrow("native_tool_catalog_fallback_unconfirmed");
    const next = { ...input.claim, controllerGeneration: 2, controllerBootId: randomUUID(), leaseOwner: randomUUID() };
    await db.update(nativeRunFinalizations).set(next).where(eq(nativeRunFinalizations.runId, runId));
    await expect(retryRejectedToolCatalog(db, { ...input, claim: next })).rejects.toBe(input.error);
    expect(input.launchFresh).toHaveBeenCalledOnce();
  });

  it("requires proven retirement and refuses to resume an interrupted transition", async () => {
    const { runId, input, profile } = await fixture();
    await expect(retryRejectedToolCatalog(db, { ...input, retireRejectedBootstrap: async () => "unproven" as const }))
      .rejects.toBe(input.error);
    const saved = await profile();
    expect(() => nativeToolCatalogFallbackMode(saved, runId)).toThrow("native_tool_catalog_fallback_unconfirmed");
    await expect(retryRejectedToolCatalog(db, input)).rejects.toBe(input.error);
    expect(input.launchFresh).not.toHaveBeenCalled();
  });

  it("rechecks the execution lease after retirement and preserves terminal errors", async () => {
    const { runId, input } = await fixture();
    await expect(retryRejectedToolCatalog(db, { ...input, retireRejectedBootstrap: async () => {
      await db.update(nativeRunFinalizations).set({ leaseOwner: randomUUID() }).where(eq(nativeRunFinalizations.runId, runId));
      return "retired" as const;
    } })).rejects.toBe(input.error);
    expect(input.launchFresh).not.toHaveBeenCalled();
  });

  it("rejects a stale first-command receipt when provider progress appears during retirement", async () => {
    const { runId, input } = await fixture();
    const { companyId, agentId } = input.execution.binding;
    input.retireRejectedBootstrap.mockImplementation(async () => {
      await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: 1, eventType: "turn.started" });
      return "retired" as const;
    });
    await expect(retryRejectedToolCatalog(db, input)).rejects.toBe(input.error);
    expect(input.retireRejectedBootstrap).toHaveBeenCalledOnce();
    expect(input.launchFresh).not.toHaveBeenCalled();
  });

  it("stops on a second rejection without returning to the larger catalog", async () => {
    const { runId, input, profile } = await fixture();
    const second = new Error("second rejection");
    input.launchFresh.mockRejectedValue(second);
    await expect(retryRejectedToolCatalog(db, input)).rejects.toBe(second);
    await expect(retryRejectedToolCatalog(db, input)).rejects.toBe(input.error);
    expect(input.launchFresh).toHaveBeenCalledOnce();
    expect(nativeToolCatalogFallbackMode(await profile(), runId)).toBe("deferred");
  });

  it("leaves unrelated failures, missing wrappers, stale claims and cancelled startups alone", async () => {
    const { runId, input, controller, profile } = await fixture();
    const changed = structuredClone(input.execution);
    changed.task.prompt = "Different task";
    for (const overrides of [
      { execution: changed },
      { error: new Error("PRP command run.prepare timed out") },
      { error: new Error("authorized tool set exceeds the operation limit") },
      { direct: [] }, { reserved: input.reserved.slice(1, 2) }, { claim: { ...input.claim, leaseOwner: randomUUID() } },
    ]) {
      const attempt = { ...input, ...overrides };
      await expect(retryRejectedToolCatalog(db, attempt)).rejects.toBe(attempt.error);
    }
    controller.abort();
    await expect(retryRejectedToolCatalog(db, input)).rejects.toBe(input.error);
    expect(input.retireRejectedBootstrap).not.toHaveBeenCalled();
    expect(input.launchFresh).not.toHaveBeenCalled();
    expect(nativeToolCatalogFallbackMode(await profile(), runId)).toBe("initial");
  });
});

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runtimeApi from "../../runtime-api.js";
import * as runner from "../../vendor/paperclip-runner/index.js";
import * as live from "./live-assigned-mcp-tools.js";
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
      vi.spyOn(PaperclipRunnerToolAuthority.prototype, "definitions").mockReturnValue([...reserved, ...direct]);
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

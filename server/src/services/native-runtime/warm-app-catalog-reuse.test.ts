import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import * as runtimeApi from "../../runtime-api.js";
import * as runner from "../../vendor/paperclip-runner/index.js";
import * as directCandidates from "../tool-access/profiles/direct-candidates.js";
import type { ToolGatewayService } from "../tool-gateway.js";
import { LIVE_APP_CONTRACT } from "./app-tool-contract.js";
import { createLiveAssignedMcpTools, warmAppCatalog } from "./live-assigned-mcp-tools.js";
import * as liveApps from "./live-assigned-mcp-tools.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { createRunnerdBackend } from "./native-session-executor.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function makeAction(index: number, connectionId: string, catalogEntryId: string) {
  return {
    catalogEntryId,
    connectionId,
    name: `app__action_${index}`,
    displayName: `Action ${index}`,
    description: `Run action ${index} with payload`,
    operationDigest: `digest-${index}`,
    ref: `ref-${index}`,
    risk: "read" as const,
    parametersSchema: {
      type: "object",
      properties: { value: { type: "string", description: "x".repeat(120) } },
    },
  };
}

describe("warm_app_catalog single-run reuse and tool_authority overlap", () => {
  it("skips discovery for deferred harnesses and runs that already fell back to search", async () => {
    const read = vi.spyOn(directCandidates, "readDirectToolCandidates").mockResolvedValue([]);
    for (const onDemand of [true, false]) {
      const tools = createLiveAssignedMcpTools({
        db: {} as Db,
        binding: { companyId: randomUUID(), agentId: randomUUID(), issueId: randomUUID(), runId: randomUUID() },
        gateway: {} as ToolGatewayService,
        budget: { toolCatalog: onDemand ? { appToolDelivery: "deferred" } : undefined },
      });
      if (!onDemand) tools.deferDirectTools!();
      await tools.discoverDirectTools!();
      await tools.prepareDirectTools!(tools.definitions());
      expect(read).not.toHaveBeenCalled();
      tools.close?.();
    }
  });

  it("reuses per-run candidates and gateway resolutions across repeated prepareDirectTools calls with identical or changed reserved definitions", async () => {
    const connectionId = randomUUID();
    const entry1 = randomUUID();
    const entry2 = randomUUID();
    const readCandidatesSpy = vi.spyOn(directCandidates, "readDirectToolCandidates").mockResolvedValue([
      { connectionId, catalogEntryId: entry1, toolName: "app__action_1" },
      { connectionId, catalogEntryId: entry2, toolName: "app__action_2" },
    ]);
    const createSession = vi.fn(async () => ({
      id: "sess-1",
      token: "tok-1",
      expiresAt: new Date(Date.now() + 60_000),
    }));
    const revokeSession = vi.fn(async () => undefined);
    const resolveRunTools = vi.fn(async () => [
      makeAction(1, connectionId, entry1),
      makeAction(2, connectionId, entry2),
    ]);
    const gateway = {
      createSession,
      revokeSession,
      resolveRunTools,
    } as unknown as ToolGatewayService;

    const tools = createLiveAssignedMcpTools({
      db: {} as Db,
      binding: {
        companyId: randomUUID(),
        agentId: randomUUID(),
        issueId: randomUUID(),
        runId: randomUUID(),
      },
      gateway,
      budget: {
        toolCatalog: {
          maxOperations: 4,
        },
        reservedRunAttachBytes: 0,
      },
    });

    const smallReserved = [{ name: "paperclip_finish", description: "Finish", inputSchema: { type: "object" } }];
    await tools.prepareDirectTools!(smallReserved);
    expect(readCandidatesSpy).toHaveBeenCalledTimes(1);
    expect(resolveRunTools).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledTimes(1);
    const firstNames = [...tools.directToolNames!];
    expect(firstNames.length).toBeGreaterThan(0);

    // Identical reserved definitions: short-circuits with zero DB/gateway work
    await tools.prepareDirectTools!(smallReserved);
    expect(readCandidatesSpy).toHaveBeenCalledTimes(1);
    expect(resolveRunTools).toHaveBeenCalledTimes(1);
    expect(tools.directToolNames).toEqual(firstNames);

    // Changed reserved definitions (extra reserved tool reduces remaining slots): re-packs in-memory with zero extra DB/gateway work
    const largerReserved = [
      ...smallReserved,
      { name: "read_current_wake_comments", description: "Read wake comments", inputSchema: { type: "object" } },
    ];
    await tools.prepareDirectTools!(largerReserved);
    expect(readCandidatesSpy).toHaveBeenCalledTimes(1);
    expect(resolveRunTools).toHaveBeenCalledTimes(1);
    expect(tools.directToolNames!.length).toBeLessThan(firstNames.length);

    tools.close?.();
    await Promise.resolve();
    expect(revokeSession).toHaveBeenCalledTimes(1);
  });

  it("retains prepared live apps across warmAppCatalog digest mismatch for same-run cold fallback and closes on dispose", async () => {
    const closePrev = vi.fn();
    const closeNext = vi.fn();
    const prepareDirectTools = vi.fn(async () => undefined);
    const previous = {
      catalogDigest: "digest-v1",
      reservedDefinitions: [{ name: "paperclip_finish" }],
      prepareDirectTools: vi.fn(),
      close: closePrev,
      definitions: () => [],
      execute: vi.fn(),
      has: () => false,
    };
    const next = {
      catalogDigest: "digest-v2",
      reservedDefinitions: [{ name: "paperclip_finish" }],
      prepareDirectTools,
      close: closeNext,
      definitions: () => [],
      execute: vi.fn(),
      has: () => false,
    };

    const holder = warmAppCatalog();
    const matched = await holder.matches(previous, next);
    expect(matched).toBe(false);
    expect(prepareDirectTools).toHaveBeenCalledTimes(1);
    expect(closeNext).not.toHaveBeenCalled();

    // Cold fallback takes the already-prepared tools for the same run
    const taken = holder.take();
    expect(taken).toBe(next);
    expect(holder.take()).toBeUndefined();

    // Disposing after take does not close the handed-off handle
    holder[Symbol.dispose]();
    expect(closeNext).not.toHaveBeenCalled();

    // Disposing without take closes the retained handle
    const closeUnused = vi.fn();
    const unusedNext = { ...next, close: closeUnused };
    const holder2 = warmAppCatalog();
    expect(await holder2.matches(previous, unusedNext)).toBe(false);
    holder2[Symbol.dispose]();
    expect(closeUnused).toHaveBeenCalledTimes(1);
  });

  it("preserves all selected direct app tools when PaperclipRunnerToolAuthority.prepareDirectTools runs on a reused warmAppCatalog handle", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const connectionId = randomUUID();
    const entry1 = randomUUID();
    const entry2 = randomUUID();
    const readCandidatesSpy = vi.spyOn(directCandidates, "readDirectToolCandidates").mockResolvedValue([
      { connectionId, catalogEntryId: entry1, toolName: "app__action_1" },
      { connectionId, catalogEntryId: entry2, toolName: "app__action_2" },
    ]);
    let resolveCount = 0;
    const gateway = {
      createSession: vi.fn(async () => ({
        id: `sess-${resolveCount}`,
        token: `tok-${resolveCount}`,
        expiresAt: new Date(Date.now() + 60_000),
      })),
      revokeSession: vi.fn(async () => undefined),
      resolveRunTools: vi.fn(async () => {
        resolveCount += 1;
        return [
          makeAction(1, connectionId, entry1),
          makeAction(2, connectionId, entry2),
        ];
      }),
    } as unknown as ToolGatewayService;

    const makeTools = (runId: string, maxBytes?: number) => createLiveAssignedMcpTools({
      db: {} as Db,
      binding: { companyId, agentId, issueId, runId },
      gateway,
      budget: {
        toolCatalog: { maxOperations: 200, maxBytes },
        reservedRunAttachBytes: 0,
      },
    });
    const makeAuthority = (runId: string, assignedMcpTools: ReturnType<typeof createLiveAssignedMcpTools>, responsibilitiesEnabled = false) =>
      new PaperclipRunnerToolAuthority({} as Db, {
        apiUrl: "http://127.0.0.1:3100",
        companyId,
        agentId,
        issueId,
        runId,
        normalizedSessionId: "sess-norm-1",
        assignedMcpTools,
        responsibilitiesEnabled,
        codeModeEnabled: true,
      });

    // Turn 1: cold preparation selects both direct app tools
    const turn1Tools = makeTools(randomUUID());
    const turn1Authority = makeAuthority("run-1", turn1Tools);
    await turn1Authority.prepareDirectTools();
    const turn1DirectNames = [...turn1Tools.directToolNames!];
    expect(turn1DirectNames).toHaveLength(2);
    const reservedScript = turn1Tools.reservedDefinitions?.find(tool => tool.name === "run_paperclip_script");
    expect(reservedScript).toBeDefined();
    expect(reservedScript?.description).not.toContain("get_identity");
    const advertisedScript = turn1Authority.definitions().find(tool => tool.name === "run_paperclip_script");
    for (const name of turn1DirectNames) expect(advertisedScript?.description).toContain(name);
    expect(turn1Authority.definitions().map(d => d.name)).toEqual(expect.arrayContaining(turn1DirectNames));

    // Turn 2: warm_app_catalog prepares turn2Tools, then hands off to Turn 2 PaperclipRunnerToolAuthority
    readCandidatesSpy.mockClear();
    (gateway.resolveRunTools as ReturnType<typeof vi.fn>).mockClear();
    const turn2Tools = makeTools(randomUUID());
    using holder = warmAppCatalog();
    expect(await holder.matches(turn1Tools, turn2Tools)).toBe(true);
    expect(readCandidatesSpy).toHaveBeenCalledTimes(1);
    expect(gateway.resolveRunTools).toHaveBeenCalledTimes(1);

    // Same first-party reserved set: 0ms short-circuit, all direct app tools preserved
    const taken = holder.take()!;
    const turn2Authority = makeAuthority("run-2", taken, false);
    await turn2Authority.prepareDirectTools();
    expect(readCandidatesSpy).toHaveBeenCalledTimes(1);
    expect(gateway.resolveRunTools).toHaveBeenCalledTimes(1);
    expect(taken.directToolNames).toEqual(turn1DirectNames);
    expect(turn2Authority.definitions().map(d => d.name)).toEqual(expect.arrayContaining(turn1DirectNames));

    // Changed first-party reserved set (wake comments added): re-packs in-memory without dropping any direct app tools
    const turn2WakeAuthority = makeAuthority("run-2", taken, true);
    await turn2WakeAuthority.prepareDirectTools();
    expect(readCandidatesSpy).toHaveBeenCalledTimes(1);
    expect(gateway.resolveRunTools).toHaveBeenCalledTimes(1);
    expect(taken.directToolNames).toEqual(turn1DirectNames);
    expect(turn2WakeAuthority.definitions().map(d => d.name)).toEqual(expect.arrayContaining(turn1DirectNames));

    // Find the smallest byte budget that fits both tools without preview text.
    // Derive it from the current catalog so unrelated schema edits do not break the test.
    const reserved = turn1Tools.reservedDefinitions!;
    const candidates = turn1Tools.definitions().filter(tool => turn1DirectNames.includes(String(tool.name)));
    let low = 0;
    let high = 1024 * 1024;
    while (low < high) {
      const maxBytes = Math.floor((low + high) / 2);
      const selected = await runner.selectRunnerDirectTools({
        toolCatalog: { maxOperations: 200, maxBytes }, reserved, authorizedCandidates: () => candidates,
      });
      if (selected.length === turn1DirectNames.length) high = maxBytes;
      else low = maxBytes + 1;
    }
    const tight = makeTools(randomUUID(), high);
    const tightAuthority = makeAuthority("run-tight", tight);
    await tightAuthority.prepareDirectTools();
    expect(tight.directToolNames).toEqual(turn1DirectNames);
    const script = tightAuthority.definitions().find(tool => tool.name === "run_paperclip_script");
    expect(script).toEqual(reservedScript);
    tight.close();

    turn1Tools.close?.();
    taken.close?.();
  });

  it("reuses a warm app catalog when only the reserved attach bytes change, unless fewer tools fit", async () => {
    const connectionId = randomUUID();
    const entries = [randomUUID(), randomUUID()];
    vi.spyOn(directCandidates, "readDirectToolCandidates").mockResolvedValue(
      entries.map((catalogEntryId, index) => ({ connectionId, catalogEntryId, toolName: `app__action_${index + 1}` })),
    );
    const gateway = {
      createSession: vi.fn(async () => ({ id: "sess", token: "tok", expiresAt: new Date(Date.now() + 60_000) })),
      revokeSession: vi.fn(async () => undefined),
      resolveRunTools: vi.fn(async () => entries.map((id, index) => makeAction(index + 1, connectionId, id))),
    } as unknown as ToolGatewayService;
    const execution = (criterionId: string) => buildNativeExecutionInput({
      companyId: "company", agentId: "agent", runId: "run", normalizedSessionId: "session", provider: "codex",
      issue: { id: "issue", identifier: "ANS-1", title: "Answer", description: null, workMode: "standard" },
      taskPrompt: "Answer",
      workspace: { id: "run", cwd: tmpdir(), repoUrl: null, repoRef: null, branchName: null },
      completionContract: {
        id: "contract", sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Answer", criteria: [{ id: criterionId, requirement: "Done" }] },
      },
      runtimeContext: nativeRuntimeContextFixture(),
    });
    const makeTools = (reservedRunAttachBytes: number) => createLiveAssignedMcpTools({
      db: {} as Db,
      binding: { companyId: "company", agentId: "agent", issueId: "issue", runId: randomUUID() },
      gateway,
      budget: { toolCatalog: { maxOperations: 200 }, reservedRunAttachBytes },
    });
    const reserved = [{ name: "paperclip_finish", description: "Finish", inputSchema: { type: "object" } }];
    const askingBytes = runner.nativeRunAttachReservedBytes(execution("objective"));
    const answeredBytes = runner.nativeRunAttachReservedBytes(execution("human_response"));
    expect(answeredBytes).toBeGreaterThan(askingBytes);

    const asking = makeTools(askingBytes);
    await asking.prepareDirectTools!(reserved);
    expect(asking.directToolNames).toHaveLength(2);

    using holder = warmAppCatalog();
    const answered = makeTools(answeredBytes);
    expect(await holder.matches(asking, answered)).toBe(true);
    expect(answered.directToolNames).toEqual(asking.directToolNames);

    const crowded = makeTools(Number.MAX_SAFE_INTEGER);
    expect(await holder.matches(asking, crowded)).toBe(false);
    expect(crowded.directToolNames).toEqual([]);
    asking.close?.();
  });

  it("overlaps tool_authority prepareDirectTools with prepareRunnerEnvironment (github_access) and cleans up on env failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-overlap-tool-auth-"));
    tempDirs.push(root);
    await mkdir(join(root, "instructions"), { recursive: true });
    await writeFile(join(root, "instructions", "AGENTS.md"), "# instructions\n", "utf8");
    vi.stubEnv("PAPERCLIP_RUNNER_BINARY", process.execPath);
    vi.spyOn(runtimeApi, "resolveLocalRuntimeApiUrl").mockReturnValue("http://127.0.0.1:3100");
    vi.spyOn(runner, "createNativeSessionBackend").mockImplementation(() => ({
      openSession: async () => ({ close: async () => {} }),
    } as never));

    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const runtimeContext = nativeRuntimeContextFixture();
    runtimeContext.instructions = {
      entryPath: "AGENTS.md",
      bundle: {
        ...runtimeContext.instructions.bundle,
        rootPath: join(root, "instructions"),
      },
    };
    runtimeContext.mcp.assignmentSetId = LIVE_APP_CONTRACT;
    runtimeContext.aggregateDigest = runner.canonicalNativeRuntimeContextDigest(runtimeContext);
    const execution = buildNativeExecutionInput({
      companyId,
      agentId,
      runId,
      normalizedSessionId: randomUUID(),
      provider: "codex",
      issue: { id: issueId, identifier: "OV-1", title: "Overlap", description: null, workMode: "standard" },
      taskPrompt: "Test overlap",
      workspace: { id: runId, cwd: root, repoUrl: null, repoRef: null, branchName: null },
      completionContract: {
        id: randomUUID(),
        sha256: `sha256:${"a".repeat(64)}`,
        schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Overlap", criteria: [{ id: "objective", requirement: "Done" }] },
      },
      runtimeContext,
    });

    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        where: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };
    const db = {
      select: () => ({ from: () => makeChain([{ contextSnapshot: null }]) }),
    } as unknown as Db;

    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
    const arrive = async () => {
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await Promise.race([
        barrier,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("expected tool_authority and prepareRunnerEnvironment to overlap concurrently")), 1_000),
        ),
      ]);
    };

    const closeTools = vi.fn();
    vi.spyOn(liveApps, "liveAppsForExecution").mockResolvedValue({
      prepareDirectTools: vi.fn(async () => {
        await arrive();
      }),
      directToolNames: [],
      deferDirectTools: vi.fn(),
      definitions: () => [],
      has: () => false,
      execute: vi.fn(),
      close: closeTools,
    } as never);

    await createRunnerdBackend({
      db,
      execution,
      runnerInstanceId: "runner-overlap",
      preResolvedWakeComments: { value: null },
      prepareRunnerEnvironment: async () => {
        await arrive();
        return { PAPERCLIP_GITHUB_BROKER_TOKEN: "gh-tok" };
      },
    });
    expect(arrived).toBe(2);
    expect(closeTools).not.toHaveBeenCalled();

    // If prepareRunnerEnvironment rejects while/after tool_authority runs, assignedMcpTools is cleanly closed via authorityEpoch.revoke()
    const closeOnError = vi.fn();
    vi.spyOn(liveApps, "liveAppsForExecution").mockResolvedValue({
      prepareDirectTools: vi.fn(async () => undefined),
      directToolNames: [],
      deferDirectTools: vi.fn(),
      definitions: () => [],
      has: () => false,
      execute: vi.fn(),
      close: closeOnError,
    } as never);

    const errorExecution = {
      ...execution,
      binding: { ...execution.binding, runId: randomUUID() },
      session: { ...execution.session, normalizedSessionId: randomUUID() },
    };
    await expect(
      createRunnerdBackend({
        db,
        execution: errorExecution,
        runnerInstanceId: "runner-overlap-err",
        preResolvedWakeComments: { value: null },
        prepareRunnerEnvironment: async () => {
          throw new Error("github_bridge_failed");
        },
      }),
    ).rejects.toThrow("github_bridge_failed");
    expect(closeOnError).toHaveBeenCalledTimes(1);

    // When both prepareRunnerEnvironment and tool_authority reject, runner_env error takes precedence
    const closeOnBothError = vi.fn();
    vi.spyOn(liveApps, "liveAppsForExecution").mockResolvedValue({
      prepareDirectTools: vi.fn(async () => {
        throw new Error("tool_authority_failed");
      }),
      directToolNames: [],
      deferDirectTools: vi.fn(),
      definitions: () => [],
      has: () => false,
      execute: vi.fn(),
      close: closeOnBothError,
    } as never);
    const bothErrorExecution = {
      ...execution,
      binding: { ...execution.binding, runId: randomUUID() },
      session: { ...execution.session, normalizedSessionId: randomUUID() },
    };
    await expect(
      createRunnerdBackend({
        db,
        execution: bothErrorExecution,
        runnerInstanceId: "runner-overlap-both-err",
        preResolvedWakeComments: { value: null },
        prepareRunnerEnvironment: async () => {
          throw new Error("github_bridge_failed_first");
        },
      }),
    ).rejects.toThrow("github_bridge_failed_first");
    expect(closeOnBothError).toHaveBeenCalledTimes(1);
  });
});

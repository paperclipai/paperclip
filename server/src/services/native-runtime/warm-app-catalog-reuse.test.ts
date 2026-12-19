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
  });
});

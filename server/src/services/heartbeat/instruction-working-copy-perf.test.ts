import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentInstructionWorkingCopies, agents, companyMemberships, heartbeatRuns, type Db } from "@paperclipai/db";
import * as executionTargetModule from "@paperclipai/adapter-utils/execution-target";
import * as instructionAuthModule from "../agent-instruction-authorization.js";
import * as instructionFilesModule from "../agent-instruction-files.js";
import * as instructionWorkingCopiesModule from "../agent-instruction-working-copies.js";
import { resolveManagedInstructionsRoot } from "../agent-instructions.js";
import { createHeartbeatInstructionWorkingCopy } from "./instruction-working-copy.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("heartbeat instruction working copy performance", () => {
  it.each([false, true])("uses the saved execution without querying prior runs (missing write authority: %s)", async missingAuthority => {
    const dbSelectSpy = vi.fn();
    const db = {
      select: (...args: unknown[]) => {
        dbSelectSpy(...args);
        throw new Error("should not query heartbeat_runs when saved nativeExecutionInput is present");
      },
    } as unknown as Db;

    const prepareSpy = vi.fn(async (_input?: Record<string, unknown>) => {
      if (missingAuthority) throw Object.assign(new Error("Read-only instructions"), { status: 403 });
      return null;
    });
    const instructionCopies = {
      prepare: prepareSpy,
      canReuseWarm: vi.fn(async () => false),
      adopt: vi.fn(async () => null),
      checkpointWarm: vi.fn(async () => null),
      hasChanges: vi.fn(async () => false),
      collectStopped: vi.fn(async () => null),
      reportRetirementUnconfirmed: vi.fn(async () => undefined),
      get: vi.fn(async () => null),
    } as unknown as ReturnType<typeof instructionWorkingCopiesModule.agentInstructionWorkingCopyService>;

    const run = {
      id: `run-${randomUUID()}`,
      companyId: "company-1",
      agentId: "agent-1",
      runnerProfileJson: {
        nativeExecutionInput: {
          runtimeContext: {
            instructions: {
              workingCopy: { kind: "agent_files" },
            },
          },
        },
      },
    };

    const context = {
      paperclipTaskMarkdownAssignment: "Full assignment",
      paperclipGrokChatOfferMarkdown: "Compact assignment",
    };
    const workingCopy = createHeartbeatInstructionWorkingCopy({
      db,
      instructionCopies,
      readRun: () => run as never,
      agent: {
        id: "agent-1",
        companyId: "company-1",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
      } as never,
      context,
      session: {
        taskSession: { lastRunId: "prior-run-1" },
        taskSessionForRun: null,
        sessionConfigMetadata: {} as never,
      },
      workspace: {
        executionTarget: { kind: "local" } as never,
        executionWorkspace: { cwd: "/tmp/workspace" } as never,
        persistedExecutionWorkspace: { id: "ws-1" } as never,
      },
      appendRunEvent: vi.fn(async () => undefined),
    });

    await workingCopy.prepare({
      runtimeConfig: {},
      nativeRuntimeResolution: { kind: "legacy" } as never,
      hasInstructionFilesystem: true,
      nativeLifecyclePolicy: null,
    });

    if (missingAuthority) {
      expect(context.paperclipTaskMarkdownAssignment).toMatch(/^Full assignment\n\nNo editable agent instruction working copy/);
      expect(context.paperclipGrokChatOfferMarkdown).toMatch(/^Compact assignment\n\nNo editable agent instruction working copy/);
    } else {
      expect(context.paperclipTaskMarkdownAssignment).toBe("Full assignment");
      expect(context.paperclipGrokChatOfferMarkdown).toBe("Compact assignment");
    }
    expect(dbSelectSpy).not.toHaveBeenCalled();
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy.mock.calls[0]?.[0]).toMatchObject({
      legacy: false,
      warm: false,
    });
  });

  it("overlaps excludeRuntimeFromRemoteGit with remote transport and avoids duplicate working-copy SELECTs", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-instr-copy-perf-"));
    tempDirs.push(root);
    vi.stubEnv("PAPERCLIP_HOME", root);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");

    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const userId = randomUUID();

    const canonicalDir = resolveManagedInstructionsRoot({
      id: agentId,
      companyId,
      name: "Codie",
      adapterConfig: {},
    });
    await mkdir(canonicalDir, { recursive: true });
    await writeFile(join(canonicalDir, "AGENTS.md"), "# Agent instructions\n", "utf8");

    let arrived = 0;
    let releaseBarrier!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const waitAtBarrier = async () => {
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await Promise.race([
        bothArrived,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("expected excludeRuntimeFromRemoteGit and transport to overlap")), 500),
        ),
      ]);
    };

    vi.spyOn(instructionAuthModule, "authorizeInstructionRead").mockResolvedValue({
      type: "agent",
      agentId,
      companyId,
      runId,
      source: "agent_jwt",
      onBehalfOfUserId: userId,
    });

    const excludeSpy = vi
      .spyOn(instructionFilesModule, "excludeRuntimeFromRemoteGit")
      .mockImplementation(async () => {
        await waitAtBarrier();
      });

    const prepareRuntimeSpy = vi
      .spyOn(executionTargetModule, "prepareAdapterExecutionTargetRuntime")
      .mockImplementation(async (input) => {
        await waitAtBarrier();
        return {
          target: input.target,
          workspaceRemoteDir: input.workspaceRemoteDir,
          runtimeRootDir: input.runtimeRootDir ?? null,
          assetDirs: {},
          additionalSourceDirs: {},
          additionalSourceFailures: [],
          workspaceSyncSnapshot: null,
          restoreWorkspace: async () => undefined,
        } as never;
      });

    const shellSpy = vi
      .spyOn(executionTargetModule, "runAdapterExecutionTargetShellCommand")
      .mockResolvedValue({
        exitCode: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
        signal: null,
        pid: null,
        startedAt: new Date(),
      } as never);

    const agentRow = {
      id: agentId,
      companyId,
      adapterType: "codex_local",
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: canonicalDir,
        instructionsEntryFile: "AGENTS.md",
      },
      runtimeConfig: {},
    };

    let workingCopySelectCount = 0;
    let storedCopy: Record<string, unknown> | null = null;

    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        innerJoin: () => chain,
        where: () => chain,
        for: () => chain,
        limit: () => chain,
        then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };

    const db = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
      select: () => ({
        from: (table: unknown) => {
          if (table === agentInstructionWorkingCopies) {
            workingCopySelectCount += 1;
            return makeChain(storedCopy ? [storedCopy] : []);
          }
          if (table === agents) {
            return makeChain([agentRow]);
          }
          if (table === heartbeatRuns) {
            return makeChain([
              {
                id: runId,
                companyId,
                agentId,
                responsibleUserId: userId,
                contextSnapshot: { actorType: "user", actorId: userId },
              },
            ]);
          }
          if (table === companyMemberships) {
            return makeChain([{ userId }]);
          }
          return makeChain([]);
        },
      }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => ({
          returning: async () => {
            if (table === agentInstructionWorkingCopies) {
              storedCopy = { ...values, id: randomUUID() };
              return [storedCopy];
            }
            return [];
          },
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              if (table === agentInstructionWorkingCopies && storedCopy) {
                storedCopy = { ...storedCopy, ...values };
                return [storedCopy];
              }
              return [];
            },
          }),
        }),
      }),
    } as unknown as Db;

    const svc = instructionWorkingCopiesModule.agentInstructionWorkingCopyService(db);
    const result = await svc.prepare({
      companyId,
      agentId,
      runId,
      cwd: "/workspace",
      warm: true,
      target: {
        kind: "remote",
        transport: "sandbox",
        environmentId: "env-1",
        leaseId: "lease-1",
        remoteCwd: "/workspace",
        runner: { execute: vi.fn(), syncIn: vi.fn(), syncOut: vi.fn() },
      } as never,
    });

    expect(result).not.toBeNull();
    expect(excludeSpy).toHaveBeenCalledTimes(1);
    expect(prepareRuntimeSpy).toHaveBeenCalledTimes(1);
    expect(shellSpy).toHaveBeenCalledTimes(1);
    expect(workingCopySelectCount).toBe(1);
  });

  it("projects only narrow JSONB scalar flags for prior heartbeat_runs on warmFiles runs", async () => {
    const selectedFields: Array<Record<string, unknown>> = [];
    const db = {
      select: (fields: Record<string, unknown>) => {
        selectedFields.push(fields);
        return {
          from: () => ({
            where: async () => [
              { hasNativeExecutionInput: true, workingCopyKind: "agent_files" },
            ],
          }),
        };
      },
    } as unknown as Db;

    const prepareSpy = vi.fn(async (_input?: Record<string, unknown>) => null);
    const instructionCopies = {
      prepare: prepareSpy,
      canReuseWarm: vi.fn(async () => false),
      adopt: vi.fn(async () => null),
      checkpointWarm: vi.fn(async () => null),
      hasChanges: vi.fn(async () => false),
      collectStopped: vi.fn(async () => null),
      reportRetirementUnconfirmed: vi.fn(async () => undefined),
      get: vi.fn(async () => null),
    } as unknown as ReturnType<typeof instructionWorkingCopiesModule.agentInstructionWorkingCopyService>;

    const workingCopy = createHeartbeatInstructionWorkingCopy({
      db,
      instructionCopies,
      readRun: () => ({
        id: `run-${randomUUID()}`,
        companyId: "company-1",
        agentId: "agent-1",
        runnerProfileJson: null,
      }) as never,
      agent: {
        id: "agent-1",
        companyId: "company-1",
        adapterType: "paperclip_runner",
        adapterConfig: { acpxAgent: "codex" },
        runtimeConfig: {},
      } as never,
      context: {},
      session: {
        taskSession: { lastRunId: "prior-run-1" },
        taskSessionForRun: null,
        sessionConfigMetadata: {} as never,
      },
      workspace: {
        executionTarget: { kind: "local" } as never,
        executionWorkspace: { cwd: "/tmp/workspace" } as never,
        persistedExecutionWorkspace: { id: "ws-1" } as never,
      },
      appendRunEvent: vi.fn(async () => undefined),
    });

    await workingCopy.prepare({
      runtimeConfig: {},
      nativeRuntimeResolution: {
        kind: "native",
        profile: { backend: "codex_app_server" },
      } as never,
      hasInstructionFilesystem: true,
      nativeLifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 } as never,
    });

    expect(selectedFields).toHaveLength(1);
    expect(Object.keys(selectedFields[0]!).sort()).toEqual([
      "hasNativeExecutionInput",
      "workingCopyKind",
    ]);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy.mock.calls[0]?.[0]).toMatchObject({
      legacy: false,
      warm: true,
    });
  });
});

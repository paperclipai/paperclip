import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentInstructionRevisions,
  agentInstructionWorkingCopies,
  agents,
  companyMemberships,
  heartbeatRuns,
  type Db,
} from "@paperclipai/db";
import * as executionTargetModule from "@paperclipai/adapter-utils/execution-target";
import * as instructionAuthModule from "./agent-instruction-authorization.js";
import * as instructionFilesModule from "./agent-instruction-files.js";
import { resolveManagedInstructionsRoot } from "./agent-instructions.js";
import { agentInstructionWorkingCopyService } from "./agent-instruction-working-copies.js";

const tempDirs: string[] = [];
const previousPaperclipHome = process.env.PAPERCLIP_HOME;

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
  else process.env.PAPERCLIP_HOME = previousPaperclipHome;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockDb(input: {
  companyId: string;
  agentId: string;
  runId: string;
  userId: string;
  canonicalDir: string;
  revisionId: string;
  content: string;
  contentHash: string;
}) {
  let storedCopy: Record<string, unknown> | null = null;
  const agentRow = {
    id: input.agentId,
    companyId: input.companyId,
    name: "Test Agent",
    adapterType: "codex_local",
    adapterConfig: {
      instructionsBundleMode: "managed",
      instructionsRootPath: input.canonicalDir,
      instructionsEntryFile: "AGENTS.md",
    },
    runtimeConfig: {},
  };
  const revisionRow = {
    id: input.revisionId,
    companyId: input.companyId,
    agentId: input.agentId,
    entryFile: "AGENTS.md",
    content: input.content,
    contentHash: input.contentHash,
    parentRevisionId: null,
    createdByUserId: input.userId,
    createdAt: new Date(),
  };

  const makeChain = (rows: unknown[], joinedRows?: unknown[]) => {
    let currentRows = rows;
    const chain: Record<string, unknown> = {
      innerJoin: () => chain,
      leftJoin: () => {
        if (joinedRows) currentRows = joinedRows;
        return chain;
      },
      where: () => chain,
      orderBy: () => chain,
      for: () => chain,
      limit: () => chain,
      then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
        Promise.resolve(currentRows).then(resolve, reject),
    };
    return chain;
  };

  const db = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    select: () => ({
      from: (table: unknown) => {
        if (table === agentInstructionWorkingCopies) {
          return makeChain(storedCopy ? [storedCopy] : []);
        }
        if (table === agents) {
          return makeChain([agentRow], [{ agent: agentRow, head: null }]);
        }
        if (table === agentInstructionRevisions) {
          return makeChain([revisionRow]);
        }
        if (table === heartbeatRuns) {
          return makeChain([
            {
              id: input.runId,
              companyId: input.companyId,
              agentId: input.agentId,
              responsibleUserId: input.userId,
              contextSnapshot: { actorType: "user", actorId: input.userId },
            },
          ]);
        }
        if (table === companyMemberships) {
          return makeChain([
            {
              id: "membership-1",
              companyId: input.companyId,
              principalType: "user",
              principalId: input.userId,
              status: "active",
              membershipRole: "owner",
            },
          ]);
        }
        return makeChain([]);
      },
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        const record = { ...values, id: randomUUID() };
        if (table === agentInstructionWorkingCopies) {
          storedCopy = record;
        }
        const result = {
          returning: async () => [record],
          then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
            Promise.resolve([record]).then(resolve, reject),
        };
        return result;
      },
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
  return db;
}

describe("agentInstructionWorkingCopyService legacy remote prepare", () => {
  it("stages legacy remote instruction copies without calling local fs.realpath on remote sandbox cwd", async () => {
    const instanceRoot = await makeTempDir("pc-inst-root-");
    process.env.PAPERCLIP_HOME = instanceRoot;

    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const userId = "user-1";
    const revisionId = randomUUID();
    const content = "# Agent Instructions\nBe concise.\n";
    const canonicalDir = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Test Agent", adapterConfig: {} });
    await fs.mkdir(canonicalDir, { recursive: true });
    await fs.writeFile(path.join(canonicalDir, "AGENTS.md"), content, "utf8");

    const remoteCwd = "/nonexistent-remote-sandbox/paperclip-workspace/.paperclip-workspaces/ws-1";
    const expectedExecutionRoot = path.posix.join(
      remoteCwd,
      ".paperclip-runtime",
      `instruction-edits-${runId}`,
      "instructions",
    );

    vi.spyOn(instructionAuthModule, "authorizeInstructionRead").mockResolvedValue({
      type: "agent",
      agentId,
      companyId,
      runId,
      source: "agent_jwt",
      onBehalfOfUserId: userId,
    });
    const prepareRuntimeSpy = vi
      .spyOn(executionTargetModule, "prepareAdapterExecutionTargetRuntime")
      .mockResolvedValue({
        target: { kind: "remote" },
        workspaceRemoteDir: remoteCwd,
        runtimeRootDir: null,
        assetDirs: { instructions: expectedExecutionRoot },
        additionalSourceDirs: {},
        additionalSourceFailures: [],
        workspaceSyncSnapshot: null,
        restoreWorkspace: async () => undefined,
      } as never);
    const excludeRemoteSpy = vi
      .spyOn(instructionFilesModule, "excludeRuntimeFromRemoteGit")
      .mockResolvedValue(undefined);

    const db = makeMockDb({
      companyId,
      agentId,
      runId,
      userId,
      canonicalDir,
      revisionId,
      content,
      contentHash: "unused",
    });
    const svc = agentInstructionWorkingCopyService(db);

    const prepared = await svc.prepare({
      companyId,
      agentId,
      runId,
      cwd: remoteCwd,
      legacy: true,
      target: {
        kind: "remote",
        transport: "sandbox",
        environmentId: "env-remote-1",
        leaseId: "lease-remote-1",
        remoteCwd,
        runner: { execute: vi.fn(), syncIn: vi.fn(), syncOut: vi.fn() },
      } as never,
    });

    expect(prepared).not.toBeNull();
    expect(prepared?.state).toBe("prepared");
    expect(prepared?.executionRoot).toBe(expectedExecutionRoot);
    expect(prepared?.location).toBe("remote:env-remote-1");
    expect(prepareRuntimeSpy).toHaveBeenCalledTimes(1);
    expect(excludeRemoteSpy).toHaveBeenCalledTimes(1);
    const stagedLocalFile = path.join(prepared!.localRoot, "AGENTS.md");
    expect(await fs.readFile(stagedLocalFile, "utf8")).toBe(content);

    const stagingRunDir = path.dirname(prepared!.localRoot);
    await svc.release(companyId, runId);
    await expect(fs.stat(stagingRunDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans up the managed staging directory when remote legacy preparation fails", async () => {
    const instanceRoot = await makeTempDir("pc-inst-fail-root-");
    process.env.PAPERCLIP_HOME = instanceRoot;

    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const userId = "user-1";
    const revisionId = randomUUID();
    const content = "# Agent Instructions\n";
    const canonicalDir = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Test Agent", adapterConfig: {} });
    await fs.mkdir(canonicalDir, { recursive: true });
    await fs.writeFile(path.join(canonicalDir, "AGENTS.md"), content, "utf8");

    vi.spyOn(instructionAuthModule, "authorizeInstructionRead").mockResolvedValue({
      type: "agent",
      agentId,
      companyId,
      runId,
      source: "agent_jwt",
      onBehalfOfUserId: userId,
    });
    vi.spyOn(executionTargetModule, "prepareAdapterExecutionTargetRuntime").mockRejectedValue(
      new Error("remote staging upload failed"),
    );

    const db = makeMockDb({
      companyId,
      agentId,
      runId,
      userId,
      canonicalDir,
      revisionId,
      content,
      contentHash: "unused",
    });
    const svc = agentInstructionWorkingCopyService(db);

    await expect(
      svc.prepare({
        companyId,
        agentId,
        runId,
        cwd: "/nonexistent-remote-sandbox/paperclip-workspace/ws-fail",
        legacy: true,
        target: {
          kind: "remote",
          transport: "sandbox",
          environmentId: "env-remote-1",
          leaseId: "lease-remote-1",
          remoteCwd: "/nonexistent-remote-sandbox/paperclip-workspace/ws-fail",
          runner: { execute: vi.fn(), syncIn: vi.fn(), syncOut: vi.fn() },
        } as never,
      }),
    ).rejects.toThrow("remote staging upload failed");

    const stagingRunDir = path.join(path.dirname(canonicalDir), "instruction-edits", runId);
    await expect(fs.stat(stagingRunDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("still fails with ENOENT for local targets when local cwd does not exist", async () => {
    const instanceRoot = await makeTempDir("pc-inst-local-root-");
    process.env.PAPERCLIP_HOME = instanceRoot;

    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const db = makeMockDb({
      companyId,
      agentId,
      runId,
      userId: "user-1",
      canonicalDir: instanceRoot,
      revisionId: randomUUID(),
      content: "# local\n",
      contentHash: "unused",
    });
    const svc = agentInstructionWorkingCopyService(db);

    await expect(
      svc.prepare({
        companyId,
        agentId,
        runId,
        cwd: path.join(instanceRoot, "missing-local-workspace"),
        legacy: true,
        target: null,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

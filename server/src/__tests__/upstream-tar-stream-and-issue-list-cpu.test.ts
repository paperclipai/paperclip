import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { companies, issues, type Db } from "@paperclipai/db";
import type { LiveEvent } from "@paperclipai/shared";
import { createTarballFromDirectory } from "@paperclipai/adapter-utils/sandbox-managed-runtime";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { stageRemoteRunnerDirectory } from "../services/native-runtime/native-session-executor.js";
import {
  listIssueNavigationState,
  listIssueReadAuthzRows,
  listIssueSummaries,
} from "../services/issue-summaries.js";
import {
  issueReadSqlCondition,
  resolveBoardIssueReadShape,
  type AuthorizationActor,
} from "../services/authorization.js";
import { createLiveEventDelivery } from "../realtime/live-event-delivery.js";
import { runnerCodexDynamicToolsFit } from "../vendor/paperclip-runner/index.js";

const execFile = promisify(execFileCallback);

describe("upstream tar/stream, tool definitions, and issue-list CPU fixes", () => {

  it("memoizes PaperclipRunnerToolAuthority.definitions() and invalidates on prepareDirectTools()", async () => {
    let directNames = ["mcp_alpha"];
    const definitionsSpy = vi.fn((fits?: (defs: Array<Record<string, unknown>>) => boolean) => {
      const defs = directNames.map((name) => ({
        name,
        description: `Tool ${name}`,
        inputSchema: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
      }));
      expect(fits ? fits(defs) : true).toBe(true);
      return defs;
    });
    const prepareDirectToolsSpy = vi.fn(async () => {
      directNames = ["mcp_alpha", "mcp_beta"];
    });

    const authority = new PaperclipRunnerToolAuthority({} as Db, {
      companyId: randomUUID(),
      issueId: randomUUID(),
      agentId: randomUUID(),
      runId: randomUUID(),
      workspaceRoot: "/tmp/workspace",
      codeModeEnabled: true,
      assignedMcpTools: {
        get directToolNames() {
          // Match createLiveAssignedMcpTools().directToolNames, which returns a fresh array per read.
          return [...directNames];
        },
        definitions: definitionsSpy as never,
        prepareDirectTools: prepareDirectToolsSpy,
        has: (name: string) => directNames.includes(name),
        execute: async () => ({}),
        close: () => {},
      },
    });

    const first = authority.definitions();
    for (let i = 0; i < 25; i += 1) {
      expect(authority.definitions().map((d) => d.name)).toEqual(first.map((d) => d.name));
    }
    // Memoized: assignedMcpTools.definitions() ran only once across 26 calls.
    expect(definitionsSpy).toHaveBeenCalledTimes(1);

    await authority.prepareDirectTools();
    const afterPrepare = authority.definitions();
    expect(prepareDirectToolsSpy).toHaveBeenCalledTimes(1);
    expect(afterPrepare.map((d) => d.name)).toContain("mcp_beta");
  });

  it("runnerCodexDynamicToolsFit accepts valid catalogs and rejects oversized or invalid ones", () => {
    const valid = [
      {
        name: "sample_tool",
        description: "Sample tool",
        inputSchema: { type: "object", properties: { q: { type: "string" } }, additionalProperties: false },
      },
    ];
    expect(runnerCodexDynamicToolsFit(valid)).toBe(true);
    expect(runnerCodexDynamicToolsFit(valid, 10 * 1024 * 1024)).toBe(false);
    expect(
      runnerCodexDynamicToolsFit([
        {
          name: "bad_tool",
          description: "Bad schema",
          inputSchema: { bad: Number.NaN },
        },
      ]),
    ).toBe(false);
  });

  describeEmbeddedPostgres("prepared issue summaries and navigation state", () => {
    const ctx = useEmbeddedPostgres("paperclip-upstream-cpu-");

    it("reuses prepared statements in listIssueSummaries, listIssueReadAuthzRows, and listIssueNavigationState with zero repeat AST builds", async () => {
    const companyId = randomUUID();
    const userId = `user-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Perf Test Co",
      issuePrefix: "PRF",
    });

    const parentId = randomUUID();
    const childId = randomUUID();
    await ctx.db.insert(issues).values([
      {
        id: parentId,
        companyId,
        title: "Parent task",
        status: "todo",
        createdByUserId: userId,
        originKind: "manual",
      },
      {
        id: childId,
        companyId,
        parentId,
        title: "Child task",
        status: "todo",
        createdByUserId: userId,
        originKind: "manual",
      },
    ]);

    const actor: AuthorizationActor = {
      type: "board",
      userId,
      source: "local_implicit",
      isInstanceAdmin: true,
    };
    const boardShape = await resolveBoardIssueReadShape(ctx.db, actor);
    expect(boardShape).toBe("board:bypass");
    const readShape = { boardShape: boardShape!, userId };
    const readCondition = await issueReadSqlCondition(ctx.db, actor);

    // Install spies before warmup to prove positive control (the spies observe
    // Drizzle AST builds on the dynamic/first-compile paths), then clear them
    // and assert 0 repeat AST builds on steady-state prepared calls.
    const selectSpy = vi.spyOn(ctx.db, "select");
    const executeSpy = vi.spyOn(ctx.db, "execute");
    try {
      // Warm up prepared statements and verify parity against dynamic SQL path.
      const expectedSummaries = await listIssueSummaries(ctx.db, companyId, [parentId, childId], readCondition);
      const preparedSummaries = await listIssueSummaries(ctx.db, companyId, [parentId, childId], readCondition, readShape);
      expect(preparedSummaries).toEqual(expectedSummaries);

      const expectedAuthz = await listIssueReadAuthzRows(ctx.db, companyId, [parentId, childId], readCondition);
      const preparedAuthz = await listIssueReadAuthzRows(ctx.db, companyId, [parentId, childId], readCondition, readShape);
      expect(preparedAuthz).toEqual(expectedAuthz);

      const expectedNav = await listIssueNavigationState(ctx.db, companyId, [parentId], readCondition, userId);
      const preparedNav = await listIssueNavigationState(ctx.db, companyId, [parentId], readCondition, userId, readShape);
      expect(preparedNav).toEqual(expectedNav);
      expect(preparedNav.get(parentId)?.subtaskCount).toBe(1);

      expect(selectSpy).toHaveBeenCalled();
      expect(executeSpy).toHaveBeenCalled();
      selectSpy.mockClear();
      executeSpy.mockClear();

      // After warmup, repeated calls must build 0 new Drizzle select/execute ASTs.
      for (let i = 0; i < 5; i += 1) {
        await listIssueSummaries(ctx.db, companyId, [parentId, childId], readCondition, readShape);
        await listIssueReadAuthzRows(ctx.db, companyId, [parentId, childId], readCondition, readShape);
        await listIssueNavigationState(ctx.db, companyId, [parentId], readCondition, userId, readShape);
      }
      expect(selectSpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
      executeSpy.mockRestore();
    }
    });
  });

  it("createTarballFromDirectory writes a valid empty POSIX tar archive without error and archives non-empty dirs", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-empty-tar-test-"));
    try {
      const emptyDir = path.join(tempRoot, "empty");
      const extractEmptyDir = path.join(tempRoot, "extract-empty");
      const emptyTar = path.join(tempRoot, "empty.tar");
      await mkdir(emptyDir, { recursive: true });
      await mkdir(extractEmptyDir, { recursive: true });

      await createTarballFromDirectory({ localDir: emptyDir, archivePath: emptyTar });
      const raw = await readFile(emptyTar);
      expect(raw.byteLength).toBe(1024);
      expect(raw.every((byte) => byte === 0)).toBe(true);
      await execFile("tar", ["-xf", emptyTar, "-C", extractEmptyDir]);

      const nonEmptyDir = path.join(tempRoot, "non-empty");
      const extractNonEmptyDir = path.join(tempRoot, "extract-non-empty");
      const nonEmptyTar = path.join(tempRoot, "non-empty.tar");
      await mkdir(nonEmptyDir, { recursive: true });
      await mkdir(extractNonEmptyDir, { recursive: true });
      await writeFile(path.join(nonEmptyDir, "hello.txt"), "world", "utf8");
      await createTarballFromDirectory({ localDir: nonEmptyDir, archivePath: nonEmptyTar });
      await execFile("tar", ["-xf", nonEmptyTar, "-C", extractNonEmptyDir]);
      expect(await readFile(path.join(extractNonEmptyDir, "hello.txt"), "utf8")).toBe("world");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("createLiveEventDelivery drains bursts in O(1) FIFO order and clears retained metrics", async () => {
    const sent: number[] = [];
    const delivery = createLiveEventDelivery({
      socket: {
        readyState: 1,
        bufferedAmount: 0,
        send(data, cb) {
          const parsed = JSON.parse(data) as Partial<LiveEvent>;
          if (typeof parsed.id === "number") sent.push(parsed.id);
          cb?.();
        },
        close() {},
      },
      authorize: async (event) => event,
      decorate: async (event) => event,
      onError: (err) => {
        throw err;
      },
    });
    delivery.receive(JSON.stringify({ type: "live.interests", version: 1, revision: 1, runIds: ["run-1"] }));
    for (let i = 1; i <= 150; i += 1) {
      delivery.enqueue({
        id: i,
        companyId: "co-1",
        type: "heartbeat.run.log",
        createdAt: "2026-10-24T00:00:00Z",
        payload: { runId: "run-1", agentId: "agent-1", seq: i, chunk: "ok" },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(150);
    expect(sent[0]).toBe(1);
    expect(sent[149]).toBe(150);
    expect(delivery.metrics()).toMatchObject({ retainedBytes: 0, retainedItems: 0 });
    delivery.dispose();
  });

  it("stageRemoteRunnerDirectory stages a >64 MiB compressible directory with exclusions without hitting maxBuffer", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-large-stage-test-"));
    try {
      const sourceDir = path.join(tempRoot, "source");
      await mkdir(sourceDir, { recursive: true });
      // 68 MiB highly compressible payload (> 64 MiB uncompressed tar) plus an excluded file.
      const largeBytes = Buffer.alloc(68 * 1024 * 1024, 0x61);
      await writeFile(path.join(sourceDir, "large.txt"), largeBytes);
      await writeFile(path.join(sourceDir, "excluded.log"), "secret", "utf8");

      let syncedDirHasLarge = false;
      let syncedDirHasExcluded = false;
      await stageRemoteRunnerDirectory({
        target: { kind: "remote", remoteCwd: "/remote" } as never,
        runner: {
          execute: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
          syncIn: async (operations: Array<{ operationId: string; files: Array<{ sourcePath: string }> }>) => {
            const stagedPath = operations[0]!.files[0]!.sourcePath;
            const stagedLarge = await readFile(path.join(stagedPath, "large.txt"));
            syncedDirHasLarge = stagedLarge.byteLength === largeBytes.byteLength;
            syncedDirHasExcluded = await readFile(path.join(stagedPath, "excluded.log")).then(
              () => true,
              () => false,
            );
            return { operations: [{ operationId: operations[0]!.operationId, filesTransferred: 1, bytesTransferred: stagedLarge.byteLength }] };
          },
        } as never,
        sourcePath: sourceDir,
        targetPath: "/remote/session",
        mode: 0o700,
        excludeEntries: ["excluded.log"],
      });

      expect(syncedDirHasLarge).toBe(true);
      expect(syncedDirHasExcluded).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

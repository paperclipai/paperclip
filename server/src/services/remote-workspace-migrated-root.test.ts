import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { EnvironmentLease } from "@paperclipai/shared";
import {
  companies,
  environmentLeases,
  executionWorkspaces,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import type { StorageService } from "../storage/types.js";

const exec = promisify(execFile);

const mockRestoreRemoteWorkspaceDirectory = vi.hoisted(() => vi.fn());
const actualTransport = vi.hoisted(() => ({
  captureRemoteWorkspaceArchive: null as null | typeof import("./remote-workspace-transport.js").captureRemoteWorkspaceArchive,
  cleanupRemoteWorkspaceArchive: null as null | typeof import("./remote-workspace-transport.js").cleanupRemoteWorkspaceArchive,
  restoreRemoteWorkspaceDirectory: null as null | typeof import("./remote-workspace-transport.js").restoreRemoteWorkspaceDirectory,
}));
const mockGetWorkspaceSnapshot = vi.hoisted(() => vi.fn());
const mockLoadWorkspaceSnapshotArchive = vi.hoisted(() => vi.fn());
const mockRetiredRecoveryAttachments = vi.hoisted(() => vi.fn());
const mockRetainRemoteRecoveryAttachments = vi.hoisted(() => vi.fn());
const mockNotifyCancelledWorkspacePreservation = vi.hoisted(() => vi.fn());

vi.mock("./remote-workspace-transport.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./remote-workspace-transport.js")>();
  actualTransport.captureRemoteWorkspaceArchive = actual.captureRemoteWorkspaceArchive;
  actualTransport.cleanupRemoteWorkspaceArchive = actual.cleanupRemoteWorkspaceArchive;
  actualTransport.restoreRemoteWorkspaceDirectory = actual.restoreRemoteWorkspaceDirectory;
  return { ...actual, restoreRemoteWorkspaceDirectory: mockRestoreRemoteWorkspaceDirectory };
});

vi.mock("./remote-workspace-snapshot-storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./remote-workspace-snapshot-storage.js")>();
  return {
    ...actual,
    getWorkspaceSnapshot: mockGetWorkspaceSnapshot,
    loadWorkspaceSnapshotArchive: mockLoadWorkspaceSnapshotArchive,
  };
});

vi.mock("./remote-workspace-recovery-attachments.js", () => ({
  retiredRecoveryAttachments: mockRetiredRecoveryAttachments,
  retainRemoteRecoveryAttachments: mockRetainRemoteRecoveryAttachments,
  attachPreservedRemoteWorkspaceSnapshots: vi.fn(async () => []),
}));

vi.mock("./cancelled-workspace-preservation-notifications.js", () => ({
  notifyCancelledWorkspacePreservation: mockNotifyCancelledWorkspacePreservation,
}));

vi.mock("./workspace-recovery-snapshot.js", () => ({
  attachPreservedWorkspaceSnapshots: vi.fn(async () => []),
}));

import {
  canRestoreMigratedNativeSession,
  migratedNativeExecutionCwd,
  migratedRemoteRoot,
  readNativeWorkspaceMigration,
} from "./native-runtime/native-workspace-migration.js";
import { prepareRemoteWorkspace } from "./remote-workspaces.js";

function createMockDb(state: {
  workspace: Record<string, unknown>;
  lease: Record<string, unknown>;
  migrationRow: Record<string, unknown> | null;
  issueId: string;
  companyId: string;
}) {
  const selectForTable = (table: unknown) => {
    if (table === heartbeatRuns) {
      return [{ nativeIssueId: state.issueId, issueId: state.issueId, contextIssueId: state.issueId, context: {}, profile: {} }];
    }
    if (table === companies) return [{ id: state.companyId }];
    if (table === issues) return [{ id: state.issueId }];
    if (table === executionWorkspaces) return [state.workspace];
    if (table === environmentLeases) return [state.lease];
    return [];
  };

  const makeSelect = () => ({
    from: vi.fn((table: unknown) => {
      const rows = selectForTable(table);
      const res = Object.assign(Promise.resolve(rows), {
        for: vi.fn(async () => rows),
        limit: vi.fn(async () => rows),
      });
      const joined = state.migrationRow ? [state.migrationRow] : [];
      return {
        where: vi.fn(() => res),
        leftJoin: vi.fn(() => ({
          where: vi.fn(async () => joined),
        })),
      };
    }),
  });

  const makeUpdate = () => (table: unknown) => ({
    set: vi.fn((patch: Record<string, unknown>) => {
      if (table === environmentLeases) {
        state.lease = { ...state.lease, ...patch };
      } else if (table === executionWorkspaces) {
        state.workspace = { ...state.workspace, ...patch };
      }
      const updated = table === environmentLeases ? [state.lease] : table === executionWorkspaces ? [state.workspace] : [];
      const res = Object.assign(Promise.resolve(updated), {
        returning: vi.fn(async () => updated),
      });
      return { where: vi.fn(() => res) };
    }),
  });

  const tx = {
    select: vi.fn(() => makeSelect()),
    update: vi.fn((table: unknown) => makeUpdate()(table)),
    insert: vi.fn(() => ({ values: vi.fn(async () => []) })),
    execute: vi.fn(async () => [{ id: state.companyId }]),
  };

  return {
    select: vi.fn(() => makeSelect()),
    update: vi.fn((table: unknown) => makeUpdate()(table)),
    transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
}

describe("native workspace migration top-level root handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetWorkspaceSnapshot.mockResolvedValue({
      id: "44444444-4444-4444-8444-444444444444",
      manifestDigest: "a".repeat(64),
      objectKey: "snapshots/test.pcws",
    });
    mockLoadWorkspaceSnapshotArchive.mockResolvedValue(undefined);
    mockRetiredRecoveryAttachments.mockResolvedValue([]);
    mockRetainRemoteRecoveryAttachments.mockResolvedValue(undefined);
    mockNotifyCancelledWorkspacePreservation.mockResolvedValue(undefined);
  });

  function makeFixture(remoteCwd: string, logicalCwd = "/host/legacy/task-workspace") {
    const companyId = "11111111-1111-4111-8111-111111111111";
    const workspaceId = "22222222-2222-4222-8222-222222222222";
    const runId = "33333333-3333-4333-8333-333333333333";
    const snapshotId = "44444444-4444-4444-8444-444444444444";
    const leaseId = "55555555-5555-4555-8555-555555555555";
    const environmentId = "66666666-6666-4666-8666-666666666666";
    const issueId = "77777777-7777-4777-8777-777777777777";
    const operationId = "88888888-8888-4888-8888-888888888888";
    const agentId = "99999999-9999-4999-8999-999999999999";
    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sourceRunId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    const workspaceMetadata = {
      remoteWorkspace: {
        schema: "paperclip.remote-workspace.v1",
        epoch: 1,
        snapshotId,
        source: { kind: "empty" },
        location: null,
        writerRunId: runId,
        dirty: false,
      },
      nativeWorkspaceMigration: {
        schema: "paperclip.native-workspace-migration.v1",
        operationId,
      },
    };

    const workspace = {
      id: workspaceId,
      companyId,
      sourceIssueId: issueId,
      projectId: null,
      projectWorkspaceId: null,
      providerRef: null,
      metadata: workspaceMetadata,
    };

    const migrationRow = {
      workspaceMetadata,
      operationId,
      metadata: {
        schema: "paperclip.remote-workspace-migration.v1",
        snapshotId,
        nativeSessionContinuity: {
          schema: "paperclip.native-workspace-migration.v1",
          remoteCwd,
          sessions: [{ sourceRunId, agentId, issueId, sessionId, logicalCwd }],
        },
      },
    };

    const lease = {
      id: leaseId,
      companyId,
      environmentId,
      heartbeatRunId: runId,
      issueId,
      executionWorkspaceId: workspaceId,
      provider: "kubernetes",
      providerLeaseId: "pod-lease-1",
      status: "active",
      metadata: {
        driver: "sandbox",
        remoteCwd,
        workspaceAllocationFiles: {
          providerLeaseId: "pod-lease-1",
          remoteCwd,
          files: [{ relativePath: ".paperclip-runtime/reusable-sandbox-lease.json", sha256: "b".repeat(64) }],
        },
      },
    };

    const target = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd,
      providerKey: "kubernetes",
      runner: {
        execute: vi.fn(),
        syncIn: vi.fn(),
        syncOut: vi.fn(),
      },
    };

    return {
      companyId,
      workspaceId,
      runId,
      leaseId,
      issueId,
      agentId,
      sessionId,
      logicalCwd,
      operationId,
      workspace,
      migrationRow,
      lease: lease as unknown as EnvironmentLease,
      target: target as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["target"],
      storage: { provider: "s3" } as unknown as StorageService,
    };
  }

  it("ignores a top-level migrated remoteCwd like /workspace across runtime selection and restore", async () => {
    const f = makeFixture("/workspace");
    mockRestoreRemoteWorkspaceDirectory.mockImplementation(async (input: { remoteCwd: string }) => {
      if (path.posix.dirname(input.remoteCwd) === "/") {
        throw new Error("remote_workspace_restore_failed: stage=create_parent code=EROFS syscall=mkdir");
      }
      return null;
    });
    const db = createMockDb({
      workspace: f.workspace,
      lease: f.lease as unknown as Record<string, unknown>,
      migrationRow: f.migrationRow,
      issueId: f.issueId,
      companyId: f.companyId,
    });

    const receipt = await readNativeWorkspaceMigration(
      db as unknown as Parameters<typeof readNativeWorkspaceMigration>[0],
      f.workspace,
    );
    expect(receipt?.operationId).toBe(f.operationId);
    expect(migratedRemoteRoot(receipt)).toBeNull();
    expect(migratedNativeExecutionCwd(receipt, {
      agentId: f.agentId,
      issueId: f.issueId,
      sessionId: f.sessionId,
    })).toBe(f.logicalCwd);

    const prepared = await prepareRemoteWorkspace({
      db: db as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["db"],
      workspace: f.workspace as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["workspace"],
      runId: f.runId,
      lease: f.lease,
      target: f.target,
      storage: f.storage,
    });

    const expectedRoot = `/workspace/.paperclip-workspaces/${f.workspaceId}-1-${f.leaseId}`;
    expect(prepared.remoteRoot).toBe(expectedRoot);
    expect(await canRestoreMigratedNativeSession(
      db as unknown as Parameters<typeof canRestoreMigratedNativeSession>[0],
      {
        companyId: f.companyId,
        workspaceId: f.workspaceId,
        agentId: f.agentId,
        issueId: f.issueId,
        sessionId: f.sessionId,
        logicalCwd: f.logicalCwd,
        remoteCwd: prepared.remoteRoot,
      },
    )).toBe(true);
    expect(await canRestoreMigratedNativeSession(
      db as unknown as Parameters<typeof canRestoreMigratedNativeSession>[0],
      {
        companyId: f.companyId,
        workspaceId: f.workspaceId,
        agentId: f.agentId,
        issueId: f.issueId,
        sessionId: f.sessionId,
        logicalCwd: f.logicalCwd,
        remoteCwd: "/foreign",
      },
    )).toBe(false);
    expect(mockRestoreRemoteWorkspaceDirectory).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteCwd: expectedRoot,
        allowEmptyRoot: false,
        allocationFiles: [],
      }),
    );

    const resumed = await prepareRemoteWorkspace({
      db: db as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["db"],
      workspace: prepared.workspace as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["workspace"],
      runId: f.runId,
      lease: prepared.lease,
      target: {
        ...f.target,
        remoteCwd: prepared.remoteRoot,
      } as Parameters<typeof prepareRemoteWorkspace>[0]["target"],
      storage: f.storage,
    });
    expect(resumed.remoteRoot).toBe(expectedRoot);
  });

  it("keeps reading and restoring directly when the migrated root has a non-root parent", async () => {
    const f = makeFixture("/sandbox/workspaces/task-1");
    mockRestoreRemoteWorkspaceDirectory.mockResolvedValue(null);
    const db = createMockDb({
      workspace: f.workspace,
      lease: f.lease as unknown as Record<string, unknown>,
      migrationRow: f.migrationRow,
      issueId: f.issueId,
      companyId: f.companyId,
    });

    const receipt = await readNativeWorkspaceMigration(
      db as unknown as Parameters<typeof readNativeWorkspaceMigration>[0],
      f.workspace,
    );
    expect(receipt?.remoteCwd).toBe("/sandbox/workspaces/task-1");
    expect(migratedNativeExecutionCwd(receipt, {
      agentId: f.agentId,
      issueId: f.issueId,
      sessionId: f.sessionId,
    })).toBe(f.logicalCwd);

    const prepared = await prepareRemoteWorkspace({
      db: db as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["db"],
      workspace: f.workspace as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["workspace"],
      runId: f.runId,
      lease: f.lease,
      target: f.target,
      storage: f.storage,
    });

    expect(prepared.remoteRoot).toBe("/sandbox/workspaces/task-1");
    expect(mockRestoreRemoteWorkspaceDirectory).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteCwd: "/sandbox/workspaces/task-1",
        allowEmptyRoot: true,
        allocationFiles: [{ relativePath: ".paperclip-runtime/reusable-sandbox-lease.json", sha256: "b".repeat(64) }],
      }),
    );
  });

  it("restores into the nested root through real transport under provider confinement and repeats preparation", async () => {
    const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confined-migrated-root-")));
    const sandboxRoot = path.join(scratch, "workspace");
    const seedDir = path.join(scratch, "seed");
    await fs.mkdir(sandboxRoot);
    await fs.mkdir(seedDir);
    await fs.writeFile(path.join(seedDir, "migrated.txt"), "confined migrated payload\n");

    const isConfined = (targetPath: string) => {
      const resolved = path.posix.resolve(targetPath);
      const base = path.posix.resolve(sandboxRoot);
      return resolved === base || resolved.startsWith(`${base}/`);
    };
    const assertConfined = (targetPath: string) => {
      if (!isConfined(targetPath)) {
        throw new Error(`EACCES: path ${targetPath} escapes confined workspace ${sandboxRoot}`);
      }
    };

    const rawExecute: CommandManagedRuntimeRunner["execute"] = async (input) => {
      try {
        const result = await exec(input.command, input.args ?? [], {
          cwd: input.cwd ?? scratch,
          timeout: input.timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          env: { PATH: process.env.PATH, ...input.env },
        });
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: 0,
          timedOut: false,
          signal: null,
          pid: process.pid,
          startedAt: new Date().toISOString(),
        };
      } catch (error) {
        const failure = error as { code?: number; stdout?: string; stderr?: string; signal?: string };
        return {
          exitCode: typeof failure.code === "number" ? failure.code : 1,
          stdout: failure.stdout ?? "",
          stderr: failure.stderr ?? "",
          timedOut: false,
          signal: failure.signal ?? null,
          pid: process.pid,
          startedAt: new Date().toISOString(),
        };
      }
    };

    const rawRunner: CommandManagedRuntimeRunner = {
      execute: rawExecute,
      syncOut: async (operations) => {
        const results = [];
        for (const operation of operations) {
          let bytesTransferred = 0;
          for (const file of operation.files) {
            await fs.mkdir(path.dirname(file.targetPath), { recursive: true });
            await fs.cp(file.sourcePath, file.targetPath, { recursive: file.kind === "directory" });
            if (file.kind === "file") bytesTransferred += (await fs.stat(file.targetPath)).size;
          }
          results.push({ operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred });
        }
        return { operations: results };
      },
      syncIn: async (operations) => {
        const results = [];
        for (const operation of operations) {
          let bytesTransferred = 0;
          for (const file of operation.files) {
            assertConfined(file.targetPath);
            await fs.mkdir(path.dirname(file.targetPath), { recursive: true });
            await fs.cp(file.sourcePath, file.targetPath, { recursive: file.kind === "directory" });
            if (file.kind === "file") bytesTransferred += (await fs.stat(file.targetPath)).size;
          }
          results.push({ operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred });
        }
        return { operations: results };
      },
    };

    const confinedExecute = vi.fn<CommandManagedRuntimeRunner["execute"]>(async (input) => {
      if (input.args?.[0] === "-e") {
        for (const candidate of input.args.slice(2)) {
          if (candidate.startsWith("/") && !candidate.startsWith("/dev/")) {
            assertConfined(candidate);
          }
        }
      }
      return rawExecute({ ...input, cwd: sandboxRoot });
    });

    const confinedRunner: CommandManagedRuntimeRunner = {
      execute: confinedExecute,
      syncIn: rawRunner.syncIn,
      syncOut: async (operations) => {
        for (const op of operations) {
          for (const file of op.files) assertConfined(file.sourcePath);
        }
        return rawRunner.syncOut!(operations);
      },
    };

    const confinedTarget = {
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: sandboxRoot,
      providerKey: "kubernetes",
      runner: confinedRunner,
    };

    const captured = await actualTransport.captureRemoteWorkspaceArchive!({
      target: {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: seedDir,
        runner: rawRunner,
      } as Parameters<NonNullable<typeof actualTransport.captureRemoteWorkspaceArchive>>[0]["target"],
      remoteCwd: seedDir,
      operationId: "12345678-1234-4123-8123-1234567890ab",
    });

    try {
      const f = makeFixture("/workspace");
      mockGetWorkspaceSnapshot.mockResolvedValue({
        id: "44444444-4444-4444-8444-444444444444",
        manifestDigest: captured.manifestDigest,
        objectKey: "snapshots/confined.pcws",
      });
      mockLoadWorkspaceSnapshotArchive.mockImplementationOnce(async (input: { targetPath: string }) => {
        await fs.copyFile(captured.archivePath, input.targetPath);
      });
      mockRestoreRemoteWorkspaceDirectory.mockImplementationOnce((input) =>
        actualTransport.restoreRemoteWorkspaceDirectory!(input),
      );

      const db = createMockDb({
        workspace: f.workspace,
        lease: f.lease as unknown as Record<string, unknown>,
        migrationRow: f.migrationRow,
        issueId: f.issueId,
        companyId: f.companyId,
      });

      const prepared = await prepareRemoteWorkspace({
        db: db as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["db"],
        workspace: f.workspace as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["workspace"],
        runId: f.runId,
        lease: f.lease,
        target: confinedTarget as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["target"],
        storage: f.storage,
      });

      const expectedRoot = `${sandboxRoot}/.paperclip-workspaces/${f.workspaceId}-1-${f.leaseId}`;
      expect(prepared.remoteRoot).toBe(expectedRoot);
      expect(await fs.readFile(path.join(expectedRoot, "migrated.txt"), "utf8")).toBe("confined migrated payload\n");
      expect(await fs.readdir(scratch)).toEqual(["seed", "workspace"]);

      const repeated = await prepareRemoteWorkspace({
        db: db as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["db"],
        workspace: prepared.workspace as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["workspace"],
        runId: f.runId,
        lease: prepared.lease,
        target: confinedTarget as unknown as Parameters<typeof prepareRemoteWorkspace>[0]["target"],
        storage: f.storage,
      });
      expect(repeated.remoteRoot).toBe(expectedRoot);
      expect(await fs.readFile(path.join(expectedRoot, "migrated.txt"), "utf8")).toBe("confined migrated payload\n");
    } finally {
      await captured.cleanup();
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });

  it("still rejects malformed migration receipts", async () => {
    const f = makeFixture("/workspace");
    f.migrationRow.operationId = null as unknown as string;
    const db = createMockDb({
      workspace: f.workspace,
      lease: f.lease as unknown as Record<string, unknown>,
      migrationRow: f.migrationRow,
      issueId: f.issueId,
      companyId: f.companyId,
    });

    await expect(readNativeWorkspaceMigration(
      db as unknown as Parameters<typeof readNativeWorkspaceMigration>[0],
      f.workspace,
    )).rejects.toThrow("native_workspace_migration_receipt_invalid");
  });
});

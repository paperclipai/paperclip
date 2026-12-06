import path from "node:path";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { EnvironmentLease } from "@paperclipai/shared";
import {
  companies,
  environmentLeases,
  executionWorkspaces,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import type { StorageService } from "../storage/types.js";

const mockRestoreRemoteWorkspaceDirectory = vi.hoisted(() => vi.fn());
const mockGetWorkspaceSnapshot = vi.hoisted(() => vi.fn());
const mockLoadWorkspaceSnapshotArchive = vi.hoisted(() => vi.fn());
const mockRetiredRecoveryAttachments = vi.hoisted(() => vi.fn());
const mockRetainRemoteRecoveryAttachments = vi.hoisted(() => vi.fn());
const mockNotifyCancelledWorkspacePreservation = vi.hoisted(() => vi.fn());

vi.mock("./remote-workspace-transport.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./remote-workspace-transport.js")>();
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

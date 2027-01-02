import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heartbeatRuns, workspaceOperations } from "@paperclipai/db";
import { notFound } from "../errors.js";

const mocks = vi.hoisted(() => ({
  recoveryRunAncestry: vi.fn(),
  immutableRemoteWorkspaceRecoveryAttachment: vi.fn(),
  assertExecutionWorkspaceRecordAccess: vi.fn(),
  getWorkspaceSnapshot: vi.fn(),
  loadWorkspaceSnapshotArchive: vi.fn(),
  restoreRemoteWorkspaceArchive: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./recovery-run-ancestry.js", async importOriginal => ({
  ...await importOriginal<typeof import("./recovery-run-ancestry.js")>(),
  recoveryRunAncestry: mocks.recoveryRunAncestry,
}));
vi.mock("./workspace-recovery-receipt.js", async importOriginal => ({
  ...await importOriginal<typeof import("./workspace-recovery-receipt.js")>(),
  immutableRemoteWorkspaceRecoveryAttachment: mocks.immutableRemoteWorkspaceRecoveryAttachment,
}));
vi.mock("./task-workspace-access.js", async importOriginal => ({
  ...await importOriginal<typeof import("./task-workspace-access.js")>(),
  assertExecutionWorkspaceRecordAccess: mocks.assertExecutionWorkspaceRecordAccess,
}));
vi.mock("./remote-workspace-snapshot-storage.js", async importOriginal => ({
  ...await importOriginal<typeof import("./remote-workspace-snapshot-storage.js")>(),
  getWorkspaceSnapshot: mocks.getWorkspaceSnapshot,
  loadWorkspaceSnapshotArchive: mocks.loadWorkspaceSnapshotArchive,
}));
vi.mock("./remote-workspace-snapshot-archive.js", async importOriginal => ({
  ...await importOriginal<typeof import("./remote-workspace-snapshot-archive.js")>(),
  restoreRemoteWorkspaceArchive: mocks.restoreRemoteWorkspaceArchive,
}));
vi.mock("../middleware/logger.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../middleware/logger.js")>();
  return { ...actual, logger: Object.assign(Object.create(actual.logger), { warn: mocks.warn }) };
});

const { attachPreservedRemoteWorkspaceSnapshots } = await import("./remote-workspace-recovery-attachments.js");

/** Answers the three reads the attach step makes: the writer run, the
 * recovery sources, and their canonical recovery receipts. */
function fakeDb(rows: { runs: unknown[]; receipts: unknown[] }) {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => table === heartbeatRuns ? rows.runs : table === workspaceOperations ? rows.receipts : [],
      }),
    }),
  } as never;
}

describe("attachPreservedRemoteWorkspaceSnapshots with a lost saved object", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "remote-recovery-missing-object-")));
    for (const mock of Object.values(mocks)) mock.mockReset();
  });
  afterEach(async () => { await fs.rm(cwd, { recursive: true, force: true }); });

  function fixture() {
    const companyId = randomUUID(), issueId = randomUUID(), runId = randomUUID(), sourceRunId = randomUUID();
    const workspaceId = randomUUID(), sourceWorkspaceId = randomUUID(), snapshotId = randomUUID(), operationId = randomUUID();
    const sha256 = "a".repeat(64);
    const writer = { id: runId, companyId, agentId: randomUUID(), responsibleUserId: null, status: "running",
      createdAt: new Date("2026-11-12T23:08:58Z"), runnerProfileJson: null, resultJson: null };
    const source = { id: sourceRunId, companyId, agentId: writer.agentId, responsibleUserId: null, status: "failed",
      createdAt: new Date("2026-11-12T22:00:00Z"), resultJson: null,
      runnerProfileJson: { remoteWorkspace: { schema: "paperclip.remote-workspace-run.v1", workspaceId: sourceWorkspaceId,
        leaseId: randomUUID(), providerLeaseId: "provider-lease", remoteCwd: "/workspace", epoch: 1, state: "saved", snapshotId } } };
    mocks.recoveryRunAncestry.mockResolvedValue([{ id: sourceRunId }]);
    mocks.immutableRemoteWorkspaceRecoveryAttachment.mockResolvedValue({ kind: "immutable_remote_workspace_attachment",
      operationId, workspaceId: sourceWorkspaceId, snapshotId, sha256, generation: 1 });
    mocks.assertExecutionWorkspaceRecordAccess.mockResolvedValue(undefined);
    mocks.getWorkspaceSnapshot.mockResolvedValue({ sha256, generation: 1, manifestDigest: "b".repeat(64) });
    const db = fakeDb({ runs: [writer, source], receipts: [{ runId: sourceRunId }] });
    return { db, input: { db, companyId, issueId, runId, workspaceId, sourceRunIds: [sourceRunId], cwd }, sourceRunId };
  }

  it("skips a source whose saved archive storage reports as missing, so setup does not fail", async () => {
    const { input, sourceRunId } = fixture();
    // Storage reports a lost saved object as 404; no Retry can bring it back.
    mocks.loadWorkspaceSnapshotArchive.mockRejectedValue(notFound("Object not found"));

    await expect(attachPreservedRemoteWorkspaceSnapshots(input)).resolves.toEqual([]);

    expect(mocks.restoreRemoteWorkspaceArchive).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(expect.objectContaining({ sourceRunId,
      code: "remote_workspace_recovery_receipt_invalid", reason: "receipt_snapshot_object_missing" }), expect.any(String));
    // No partial copy is left for a later run to mistake for an attachment.
    expect(await fs.readdir(path.join(cwd, ".paperclip-recovered"))).toEqual([]);
  });

  it("still fails setup on a storage error that a later attempt could overcome", async () => {
    const { input } = fixture();
    mocks.loadWorkspaceSnapshotArchive.mockRejectedValue(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));

    await expect(attachPreservedRemoteWorkspaceSnapshots(input)).rejects.toThrow("socket hang up");
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(cwd, ".paperclip-recovered"))).toEqual([]);
  });
});

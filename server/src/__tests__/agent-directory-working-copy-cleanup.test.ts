import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { agentDirectoryWorkingCopyService } from "../services/agent-directory-working-copies.js";

type Service = typeof agentDirectoryWorkingCopyService;
type Copy = Parameters<ReturnType<Service>["release"]>[0];

it.each([false, true])("retries local working copy removal and records pending cleanup on failure (%s)", async (fail) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-copy-cleanup-"));
  const run = path.join(root, "runs", "run-1");
  const localRoot = path.join(run, "live");
  const now = new Date();
  const row: Copy = {
    companyId: "company-1", runId: "run-1", agentId: "agent-1", responsibleUserId: "user-1",
    entryFile: "AGENTS.md", baseRevisionId: null, baseHash: "base",
    state: "saved", location: "local", localRoot, executionRoot: localRoot,
    candidateBase64: null, candidateHash: null, errorCode: null, errorMessage: null,
    processStoppedAt: now, receipt: { cleanupPending: true },
    attempts: 0, nextAttemptAt: null, createdAt: now, updatedAt: now,
  };
  const patch = vi.fn<Parameters<Service>[2]>(async (current) => current);
  const service = agentDirectoryWorkingCopyService({} as Parameters<Service>[0], async () => row, patch);
  const remove = fs.rm;
  const rm = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === run && fail) throw Object.assign(new Error("still busy"), { code: "ENOTEMPTY" });
    return remove(target, options);
  });
  try {
    vi.stubEnv("PAPERCLIP_HOME", root);
    await fs.mkdir(localRoot, { recursive: true });
    await fs.writeFile(path.join(localRoot, "file"), "data");
    await service.release(row);
    expect(rm).toHaveBeenCalledWith(run, expect.objectContaining({
      recursive: true, force: true, maxRetries: 5, retryDelay: 100,
    }));
    expect(patch.mock.calls.at(-1)?.[1].receipt?.cleanupPending).toBe(fail);
    expect(await fs.stat(run).then(() => true, () => false)).toBe(fail);
  } finally {
    vi.unstubAllEnvs();
    rm.mockRestore();
    await remove(root, { recursive: true, force: true });
  }
});

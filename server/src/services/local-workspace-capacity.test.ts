import { mkdtemp, rm, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { assertLocalWorkspaceCapacityIfMissing } from "./local-workspace-capacity.js";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  statfs: vi.fn(),
}));

it("diagnoses missing workspace capacity on the nearest ancestor and skips retained directories", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "paperclip-workspace-capacity-"));
  const absent = path.join(parent, "attempt");
  const filesystem = vi.mocked(statfs);
  filesystem.mockReset();
  filesystem.mockRejectedValueOnce(Object.assign(new Error("Missing attempt directory"), { code: "ENOENT" }));
  filesystem.mockResolvedValueOnce({ type: 0n, bsize: 4096n, blocks: 10n, bfree: 8n, bavail: 8n, files: 1n, ffree: 0n });

  try {
    await assertLocalWorkspaceCapacityIfMissing(parent);
    expect(filesystem).not.toHaveBeenCalled();
    await expect(assertLocalWorkspaceCapacityIfMissing(absent)).rejects.toMatchObject({
      code: "ENOSPC",
      message: `Insufficient free inodes on the workspace filesystem at ${parent}`,
    });
    expect(filesystem.mock.calls.map(([directory]) => directory)).toEqual([absent, parent]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

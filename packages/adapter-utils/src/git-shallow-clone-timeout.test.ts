import { expect, it, vi } from "vitest";
import { withShallowGitWorkspaceClone } from "./git-workspace-sync.js";

const timeouts = vi.hoisted(() => new Map<string, number>());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile(_file: string, args: string[], options: { timeout: number }, done: (error: null, stdout: string, stderr: string) => void) {
    timeouts.set(args[2]!, options.timeout);
    done(null, "", "");
  },
}));

it("allows more time only for disk-heavy shallow clone steps", async () => {
  await withShallowGitWorkspaceClone({
    localDir: "source",
    snapshot: {
      headCommit: "a".repeat(40),
      branchName: null,
      originUrl: null,
      overlayPaths: [],
      deletedPaths: [],
      ignoredPaths: [],
    },
  }, async () => undefined);

  for (const command of ["fetch", "checkout", "reset"]) {
    expect(timeouts.get(command)).toBe(180_000);
  }
  expect(timeouts.get("init")).toBe(10_000);
  expect(timeouts.get("update-ref")).toBe(10_000);
});

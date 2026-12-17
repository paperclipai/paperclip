import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const HELPER: Record<string, number> = {
  "packages/adapter-utils/src/repository-settings.ts": 1,
  "packages/adapter-utils/src/server-git-network.ts": 1,
  "packages/adapter-utils/src/server-git-repair.ts": 1,
  "packages/adapter-utils/src/server-git.ts": 2,
  "server/src/services/server-git.ts": 1,
};
const USES_HELPER: Record<string, number> = {
  "packages/adapter-utils/src/git-workspace-sync.ts": 2,
  "packages/adapter-utils/src/ssh.ts": 1,
  "packages/adapter-utils/src/workspace-git-stream.ts": 1,
  "server/src/services/git-restore-point.ts": 2,
  "server/src/services/workspace-runtime.ts": 9,
};
const NO_TASK_REPOSITORY: Record<string, number> = {
  "packages/adapter-utils/src/execution-target.ts": 2,
  "packages/adapter-utils/src/sandbox-managed-runtime.ts": 1,
  "packages/paperclip-runner/src/drivers/codex/codex-startup-trust.ts": 2,
  "server/src/instrumentation.ts": 1,
  "server/src/server-info.ts": 3,
  "server/src/services/workspace-git-operation-scheduler.ts": 1,
  "server/src/version.ts": 1,
};
const NOT_MOVED_YET: Record<string, number> = {
  "packages/plugins/plugin-workspace-diff/src/workspace-diff.ts": 5,
  "server/src/services/company-portability.ts": 2,
  "server/src/services/execution-workspace-repositories.ts": 2,
  "server/src/services/execution-workspaces.ts": 1,
  "server/src/services/fresh-workspace-seed.ts": 7,
  "server/src/services/isolated-remote-workspace-source.ts": 2,
  "server/src/services/isolated-repository-rehome.ts": 1,
  "server/src/services/persisted-workspace-source.ts": 3,
  "server/src/services/remote-workspace-files.ts": 1,
  "server/src/services/remote-workspace-migration-git.ts": 2,
  "server/src/services/remote-workspace-readonly-inventory.ts": 1,
  "server/src/services/remote-workspace-snapshot-archive.ts": 1,
  "server/src/services/remote-workspace-transport.ts": 5,
  "server/src/services/repository-object-cache.ts": 4,
  "server/src/services/sandbox-cache-reclaim.ts": 1,
  "server/src/services/skill-source-git-snapshot.ts": 1,
  "server/src/services/workspace-compaction.ts": 1,
};
const MOVED_COMPLETELY = ["git-workspace-restoration.ts", "heartbeat/workspaces.ts", "managed-repository-checkout.ts", "nested-clone-migration.ts", "nested-repository-worktrees.ts"].map((file) => `server/src/services/${file}`);

const listFolders = (folder: string) => readdirSync(path.join(repository, folder), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => `${folder}/${name}/src`);
const roots = ["server/src", "packages/adapter-utils/src", "packages/paperclip-runner/src", ...listFolders("packages/adapters"), ...listFolders("packages/plugins"), ...listFolders("packages/plugins/sandbox-providers")];
const sources = roots.flatMap((root) => {
  try {
    return readdirSync(path.join(repository, root), { recursive: true, encoding: "utf8" }).map((file) => path.posix.join(root, file.split(path.sep).join("/")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}).filter((file) => /\.(ts|tsx|mts|mjs)$/.test(file) && !/(\.test\.|\.d\.ts$|\/__tests__\/|\/vendor\/|\/test-support\/|\/test-fixtures\/)/.test(file));
const read = (file: string) => readFileSync(path.join(repository, file), "utf8");
const GIT_START = /(?<!formatCommandForDisplay)(?:\(|command:|\?\?)\s*["']git["']\s*[,;)\]}\n]/g;

describe("starts of Git by the server", () => {
  it("are all known, so that a new one uses withServerGit or serverGit", () => {
    const found = Object.fromEntries(sources.map((file) => [file, (read(file).match(GIT_START) ?? []).length] as const).filter(([, count]) => count > 0));
    expect(found).toEqual({ ...HELPER, ...USES_HELPER, ...NO_TASK_REPOSITORY, ...NOT_MOVED_YET });
  });

  it("never read a repository that is in use as if Git had found nothing", () => {
    const found = [...Object.keys(USES_HELPER), ...MOVED_COMPLETELY].flatMap((file) => read(file).split(/;|\{\n|\}\n/)
      .filter((statement) => /\b(git|gitText|gitCacheCommand|runGit|serverGit)\((?:(?!\bfs\s*\.)[^;])*\)\s*\.(catch\(\(\) =>(?! (undefined|\{\}))|then\(\(\) => true, \(\) =>)/.test(statement))
      .map((statement) => `${file}: ${statement.trim().replace(/\s+/g, " ")}`));
    expect(found.filter((statement) => !statement.includes('"checkout", input.expectedBranchName'))).toEqual([]);
  });

  it("use the helper in every file that is listed as moved", () => {
    for (const file of [...Object.keys(USES_HELPER), ...MOVED_COMPLETELY]) expect(read(file), file).toMatch(/\b(withServerGit|serverGit|serverGitBytes)\(/);
  });
});

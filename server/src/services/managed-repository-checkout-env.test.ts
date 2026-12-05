import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const { calls } = vi.hoisted(() => ({ calls: [] as Array<{ args: string[]; env: NodeJS.ProcessEnv }> }));
vi.mock("node:child_process", () => ({
  execFile: (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }, callback: (error: null, result: unknown) => void) => {
    calls.push({ args, env: options.env });
    callback(null, { stdout: "", stderr: "" });
  },
}));
vi.mock("./workspace-source-lock.js", () => ({ retainCurrentWorkspaceSource: async () => {} }));
vi.mock("@paperclipai/adapter-utils/git-workspace-sync", () => ({ PROJECT_REPOSITORIES_DIR: ".repositories" }));
vi.mock("@paperclipai/adapter-utils/workspace-restore-merge", () => ({}));
vi.mock("./git-credentials.js", () => ({ describeGitAuthFailure: () => null, scrubGitCredentialText: (text: string) => text }));
vi.mock("./git-connection-failure.js", () => ({ classifyGitCloneFailure: () => null, GitConnectionFailureError: class extends Error {}, readGitConnectionFailure: () => null }));
vi.mock("./workspace-git-operation-scheduler.js", () => ({ isWorkspaceGitScanError: () => false, WorkspaceGitScanError: class extends Error {} }));
vi.mock("./execution-preparation-timing.js", () => ({ measureRunPhase: (_name: string, fn: () => unknown) => fn(), recordRepositoryObjectCacheDetail: () => {} }));
vi.mock("./repository-object-cache.js", () => ({ resolveRepositoryObjectCache: async () => null }));

import { materializeManagedProjectWorkspace } from "./managed-repository-checkout.js";

afterEach(() => { vi.unstubAllEnvs(); calls.length = 0; });

it("isolates clone and checkout while limiting selected credentials to clone", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "managed-checkout-env-"));
  vi.stubEnv("UNKNOWN_FUTURE_SERVICE_VALUE", "synthetic-server-secret");
  vi.stubEnv("GH_TOKEN", "synthetic-server-token");
  try {
    await materializeManagedProjectWorkspace(path.join(root, "checkout"), {
      repoUrl: "https://example.test/team/project.git", repoRef: "main",
      resolveGitAuth: async () => ({ source: "company_secret", secretName: "repository-token",
        configArgs: [], env: { PAPERCLIP_GIT_TOKEN: "synthetic-selected-token" } }),
    });
    expect(calls.some(call => call.args.includes("clone"))).toBe(true);
    expect(calls.some(call => call.args.includes("checkout"))).toBe(true);
    for (const call of calls) {
      expect(call.env).not.toHaveProperty("UNKNOWN_FUTURE_SERVICE_VALUE");
      expect(call.env).not.toHaveProperty("GH_TOKEN");
      expect(call.env.GIT_TERMINAL_PROMPT).toBe("0");
      if (call.args.includes("clone")) expect(call.env.PAPERCLIP_GIT_TOKEN).toBe("synthetic-selected-token");
      else expect(call.env).not.toHaveProperty("PAPERCLIP_GIT_TOKEN");
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

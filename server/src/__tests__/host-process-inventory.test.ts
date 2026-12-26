import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const GUARDED: Record<string, number> = {
  "packages/adapter-utils/src/acpx-engine/execute.ts": 3,
  "packages/adapter-utils/src/server-utils.ts": 2,
  "packages/adapters/hermes/src/server/test.ts": 4,
  "server/src/services/native-runtime/native-session-executor.ts": 3,
  "server/src/services/native-runtime/runner-bridge-tools.ts": 1,
  "server/src/services/workspace-runtime.ts": 2,
};
const FIXED = [
  "packages/adapter-utils/src/acpx-engine/local-process-control.ts",
  "packages/adapter-utils/src/acpx-engine/stock-runtime-options.ts",
  "packages/adapter-utils/src/execution-target.ts",
  "packages/adapter-utils/src/git-workspace-sync.ts",
  "packages/adapter-utils/src/repository-settings.ts",
  "packages/adapter-utils/src/sandbox-managed-runtime.ts",
  "packages/adapter-utils/src/server-git-network.ts",
  "packages/adapter-utils/src/server-git-replace.ts",
  "packages/adapter-utils/src/server-git.ts",
  "packages/adapter-utils/src/ssh-runner-tunnel.ts",
  "packages/adapter-utils/src/ssh.ts",
  "packages/adapter-utils/src/workspace-git-stream.ts",
  "packages/adapters/claude-local/src/server/quota.ts",
  "packages/adapters/codex-local/src/server/codex-auth-merge-decision.ts",
  "packages/adapters/codex-local/src/server/quota.ts",
  "packages/adapters/grok-local/src/server/grok-auth-merge-decision.ts",
  "server/src/adapters/cursor-models.ts",
  "server/src/config.ts",
  "server/src/instrumentation.ts",
  "server/src/lib/agent-runner-platform.ts",
  "server/src/middleware/local-agent-process-boundary.ts",
  "server/src/plugin-availability-worker.ts",
  "server/src/routes/execution-workspaces.ts",
  "server/src/server-info.ts",
  "server/src/services/agent-directory-probe.ts",
  "server/src/services/agent-instruction-working-copies.ts",
  "server/src/services/company-portability.ts",
  "server/src/services/connectors/tailscale/devices.ts",
  "server/src/services/connectors/tailscale/network.ts",
  "server/src/services/connectors/tailscale/pairing.ts",
  "server/src/services/controller-process-identity.ts",
  "server/src/services/execution-workspace-repositories.ts",
  "server/src/services/execution-workspaces.ts",
  "server/src/services/fresh-workspace-seed.ts",
  "server/src/services/git-restore-point.ts",
  "server/src/services/heartbeat.ts",
  "server/src/services/hot-restart.ts",
  "server/src/services/isolated-remote-workspace-source.ts",
  "server/src/services/isolated-repository-rehome.ts",
  "server/src/services/local-ai-browser-login.ts",
  "server/src/services/local-service-supervisor.ts",
  "server/src/services/native-runtime/artifact-transfer.ts",
  "server/src/services/native-runtime/native-codex-runner.ts",
  "server/src/services/native-runtime/native-runner-file-handoff.ts",
  "server/src/services/native-runtime/native-session-authority-plan.ts",
  "server/src/services/native-runtime/native-workspace-owner-stop-proof.ts",
  "server/src/services/native-runtime/off-loop-file-work.ts",
  "server/src/services/native-runtime/remote-runner-recovery-diagnostics.ts",
  "server/src/services/native-runtime/run-paperclip-script.ts",
  "server/src/services/persisted-workspace-source.ts",
  "server/src/services/photon/media.ts",
  "server/src/services/railway-ssh.ts",
  "server/src/services/remote-workspace-files.ts",
  "server/src/services/remote-workspace-migration-git.ts",
  "server/src/services/remote-workspace-readonly-inventory.ts",
  "server/src/services/remote-workspace-snapshot-archive.ts",
  "server/src/services/remote-workspace-transport.ts",
  "server/src/services/repository-object-cache.ts",
  "server/src/services/runtime-exposure/tailscale-hostname.ts",
  "server/src/services/sandbox-cache-reclaim.ts",
  "server/src/services/server-git.ts",
  "server/src/services/skill-source-git-snapshot.ts",
  "server/src/services/systemd-notify.ts",
  "server/src/services/workspace-instance-cleanup.ts",
  "server/src/version.ts",
];
const ELSEWHERE = [
  "packages/adapter-utils/src/github-launcher.ts",
  "packages/adapter-utils/src/local-process-sandbox.ts",
  "server/src/routes/adapters.ts",
  "server/src/routes/board-chat.ts",
  "server/src/services/plugin-loader.ts",
  "server/src/services/plugin-worker-manager.ts",
  "server/src/services/tool-gateway.ts",
  "server/src/services/tool-gateway-helpers.ts",
  "server/src/services/tool-gateway-local-stdio.ts",
];

const roots = ["server/src", "packages/adapter-utils/src", ...readdirSync(path.join(repository, "packages/adapters")).map((name) => `packages/adapters/${name}/src`)];
const sources = roots.flatMap((root) => {
  try {
    return readdirSync(path.join(repository, root), { recursive: true, encoding: "utf8" }).map((file) => path.posix.join(root, file.split(path.sep).join("/")));
  } catch { return []; }
}).filter((file) => /\.(ts|tsx|mts)$/.test(file) && !/(\.test\.|\.d\.ts$|\/__tests__\/|\/vendor\/|\/test-support\/)/.test(file));
const read = (file: string) => readFileSync(path.join(repository, file), "utf8");

const IMPORTS_CHILD_PROCESS = /(?:^|\n)\s*import\s+(?!type\s)[^;\n]*["'](?:node:)?child_process["']|require\(\s*["'](?:node:)?child_process["']\s*\)|import\(\s*["'](?:node:)?child_process["']\s*\)/;
const PROCESS_STARTS = /\b(?:runChildProcess|spawnSync|spawn|execFileSync|execFileAsync|execFile|execSync|fork)\s*\(/g;
const countProcessStarts = (file: string) => (read(file).match(PROCESS_STARTS) ?? []).length;

describe("host process inventory", () => {
  it("lists every file that imports, requires, or dynamically imports child_process (bare child_process.exec is not counted as a start; remote-script template strings are classified not guarded)", () => {
    const starters = sources.filter((file) => IMPORTS_CHILD_PROCESS.test(read(file)));
    expect(starters.sort()).toEqual([...Object.keys(GUARDED), ...FIXED, ...ELSEWHERE].sort());
  });

  it("keeps the floor check in every guarded file and fails if a guarded file gains or loses a process start", () => {
    for (const [file, expectedStarts] of Object.entries(GUARDED)) {
      expect(read(file), file).toMatch(/await (assertHostProcessAllowed|hostProcessesRestricted|hostCommandsRestricted|assertRepositorySourceAllowed)\(/);
      expect(countProcessStarts(file), `${file} process-start count changed; re-check the floor and update the expected count`).toBe(expectedStarts);
    }
  });

  it("keeps the check on the address of a repository before it is downloaded", () => {
    expect(read("server/src/services/managed-repository-checkout.ts")).toMatch(/await assertRepositorySourceAllowed\(/);
  });

  it("limits the fixed-command exemption to model catalog lookups", () => {
    expect(sources.filter((file) => /^\s*paperclipOwnedCommand,|paperclipOwnedCommand: true/m.test(read(file))).sort()).toEqual([
      "packages/adapters/opencode-local/src/server/models.ts",
      "packages/adapters/pi-local/src/server/models.ts",
    ]);
  });
});

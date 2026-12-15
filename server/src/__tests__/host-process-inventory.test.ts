import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Files that can start a process on the server host.
 *
 * An instance that requires the managed sandbox must not start a configured
 * command here. Before adding a file, check which values reach the command, its
 * arguments, folder and environment:
 *
 * - `guarded`: some come from saved configuration, so the file asks
 *   `managed-sandbox-host-floor` (server) or `host-process-policy` (adapters)
 *   before starting one.
 * - `fixed`: Paperclip chooses the program; saved values are only data for it.
 * - `elsewhere`: another rule already keeps it off these instances.
 */
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const GUARDED = [
  "packages/adapter-utils/src/acpx-engine/execute.ts",
  "packages/adapter-utils/src/server-utils.ts",
  "packages/adapters/hermes/src/server/test.ts",
  "server/src/services/managed-repository-checkout.ts",
  "server/src/services/native-runtime/native-session-executor.ts",
  "server/src/services/native-runtime/runner-bridge-tools.ts",
  "server/src/services/workspace-runtime.ts",
];
const FIXED = [
  "packages/adapter-utils/src/acpx-engine/local-process-control.ts",
  "packages/adapter-utils/src/acpx-engine/stock-runtime-options.ts",
  "packages/adapter-utils/src/execution-target.ts",
  "packages/adapter-utils/src/git-workspace-sync.ts",
  "packages/adapter-utils/src/sandbox-managed-runtime.ts",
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
  "server/src/services/git-workspace-restoration.ts",
  "server/src/services/heartbeat.ts",
  "server/src/services/heartbeat/workspaces.ts",
  "server/src/services/hot-restart.ts",
  "server/src/services/isolated-remote-workspace-source.ts",
  "server/src/services/isolated-repository-rehome.ts",
  "server/src/services/local-ai-browser-login.ts",
  "server/src/services/local-service-supervisor.ts",
  "server/src/services/native-runtime/artifact-transfer.ts",
  "server/src/services/native-runtime/native-codex-runner.ts",
  "server/src/services/native-runtime/native-runner-file-handoff.ts",
  "server/src/services/native-runtime/native-workspace-owner-stop-proof.ts",
  "server/src/services/native-runtime/off-loop-file-work.ts",
  "server/src/services/nested-clone-migration.ts",
  "server/src/services/nested-repository-worktrees.ts",
  "server/src/services/persisted-workspace-source.ts",
  "server/src/services/photon/media.ts",
  "server/src/services/railway-ssh.ts",
  "server/src/services/remote-workspace-files.ts",
  "server/src/services/remote-workspace-migration-git.ts",
  "server/src/services/repository-object-cache.ts",
  "server/src/services/runtime-exposure/tailscale-hostname.ts",
  "server/src/services/skill-source-git-snapshot.ts",
  "server/src/services/smoke-lab.ts",
  "server/src/services/systemd-notify.ts",
  "server/src/services/workspace-compaction.ts",
  "server/src/services/workspace-instance-cleanup.ts",
  "server/src/version.ts",
];
/** Local board chat needs a local trusted deployment; adapter and plugin installs and local tool servers have their own hosted checks. */
const ELSEWHERE = [
  "server/src/routes/adapters.ts",
  "server/src/routes/board-chat.ts",
  "server/src/services/plugin-loader.ts",
  "server/src/services/plugin-worker-manager.ts",
  "server/src/services/tool-gateway.ts",
];

const roots = ["server/src", "packages/adapter-utils/src", ...readdirSync(path.join(repository, "packages/adapters")).map((name) => `packages/adapters/${name}/src`)];
const sources = roots.flatMap((root) => {
  try {
    return readdirSync(path.join(repository, root), { recursive: true, encoding: "utf8" }).map((file) => path.posix.join(root, file.split(path.sep).join("/")));
  } catch { return []; }
}).filter((file) => /\.(ts|tsx|mts)$/.test(file) && !/(\.test\.|\.d\.ts$|\/__tests__\/|\/vendor\/|\/test-support\/)/.test(file));
const read = (file: string) => readFileSync(path.join(repository, file), "utf8");

describe("host process inventory", () => {
  it("lists every file that can start a process on the server host", () => {
    const starters = sources.filter((file) => /^import (?!type\b)[^;]*["'](node:)?child_process["']/m.test(read(file)));
    expect(starters.sort()).toEqual([...GUARDED, ...FIXED, ...ELSEWHERE].sort());
  });

  it("keeps the check in every guarded file", () => {
    for (const file of GUARDED) {
      expect(read(file), file).toMatch(/await (assertHostProcessAllowed|hostProcessesRestricted|hostCommandsRestricted|assertRepositorySourceAllowed)\(/);
    }
  });

  it("limits the fixed-command exemption to model catalog lookups", () => {
    expect(sources.filter((file) => /^\s*paperclipOwnedCommand,|paperclipOwnedCommand: true/m.test(read(file))).sort()).toEqual([
      "packages/adapters/opencode-local/src/server/models.ts",
      "packages/adapters/pi-local/src/server/models.ts",
    ]);
  });
});

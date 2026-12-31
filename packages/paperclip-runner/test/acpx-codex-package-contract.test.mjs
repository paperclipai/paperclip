import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";

const runnerPackage = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const rootPackage = JSON.parse(
  await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
);
const workspace = await readFile(
  new URL("../../../pnpm-workspace.yaml", import.meta.url),
  "utf8",
);
const acpxPatch = await readFile(
  new URL("../../../patches/acpx@0.22.0.patch", import.meta.url),
  "utf8",
);
const codexPatch = await readFile(
  new URL(
    "../../../patches/@agentclientprotocol__codex-acp@1.6.2.patch",
    import.meta.url,
  ),
  "utf8",
);
const claudePatch = await readFile(
  new URL(
    "../../../patches/@agentclientprotocol__claude-agent-acp@0.73.0.patch",
    import.meta.url,
  ),
  "utf8",
);
const profiles = JSON.parse(await readFile(new URL("../acpx-profiles.json", import.meta.url), "utf8"));
const runnerdProfiles = await readFile(new URL("../runner/crates/runner-core/src/generated_acpx_profiles.rs", import.meta.url), "utf8");
const providerPackBuilder = await readFile(
  new URL("../scripts/build-provider-pack.mjs", import.meta.url),
  "utf8",
);
const nativeSessionExecutor = await readFile(
  new URL(
    "../../../server/src/services/native-runtime/native-session-executor.ts",
    import.meta.url,
  ),
  "utf8",
);

test("the runner pins every qualified ACPX production dependency", () => {
  assert.equal(runnerPackage.dependencies["@openai/codex"], "0.177.4");
  assert.equal(runnerPackage.dependencies["@anthropic-ai/claude-agent-sdk"], undefined);
  assert.equal(rootPackage.pnpm.overrides["@agentclientprotocol/codex-acp@1.6.2>@openai/codex"], runnerPackage.dependencies["@openai/codex"]);
  assert.equal(rootPackage.pnpm.overrides["@agentclientprotocol/claude-agent-acp@0.73.0>@anthropic-ai/claude-agent-sdk"], "0.3.354");
  assert.deepEqual(runnerPackage.optionalDependencies, {
    "@github/copilot-darwin-arm64": "1.0.88",
    "@github/copilot-darwin-x64": "1.0.88",
    "@github/copilot-linux-x64": "1.0.88",
  });
  assert.equal(runnerPackage.dependencies.node, undefined);
  assert.equal(runnerPackage.dependencies.acpx, "0.22.0");
  assert.equal(
    runnerPackage.dependencies["@agentclientprotocol/codex-acp"],
    "1.6.2",
  );
  assert.equal(
    runnerPackage.dependencies["@agentclientprotocol/claude-agent-acp"],
    "0.73.0",
  );
});

test("the patched Codex ACP executable digest stays aligned across launch boundaries", async () => {
  const digest = profiles.profiles.codex.commandDigest;
  const packagePath = createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp/package.json");
  const installed = JSON.parse(await readFile(packagePath, "utf8"));
  const executable = await readFile(resolve(dirname(packagePath), installed.bin["codex-acp"]));
  assert.equal(digest, `sha256:${createHash("sha256").update(executable).digest("hex")}`,
    "the identity binds installed executable bytes, not the patch file");

  assert.match(runnerdProfiles, new RegExp(`"codex"[\\s\\S]*?${digest}`));
  assert.match(providerPackBuilder, /codex:\s*profiles\.profiles\.codex\.commandDigest/);
  assert.match(nativeSessionExecutor, /codex:\s*QUALIFIED_ACPX_PROFILES\.codex\.commandDigest/);
});

test("the package exposes only the reviewed runner CLI binaries", () => {
  assert.deepEqual(runnerPackage.bin, {
    "paperclip-runner-eval-session": "./dist/cli/eval-session.js",
    "paperclip-runner-codex-proxy": "./dist/cli/codex-app-server-unix-proxy.js",
    "paperclip-runner-acpx-sidecar": "./dist/cli/acpx-runtime-sidecar.js",
    "paperclip-runner-copilot-metadata-probe": "./dist/cli/copilot-metadata-probe.js",
    "paperclip-runner-opencode-proxy":
      "./dist/cli/opencode-app-server-proxy.js",
  });
});

test("old and new pnpm configuration both apply the exact runtime patches", () => {
  assert.equal(
    rootPackage.pnpm.patchedDependencies["acpx@0.22.0"],
    "patches/acpx@0.22.0.patch",
  );
  assert.equal(
    rootPackage.pnpm.patchedDependencies[
      "@agentclientprotocol/claude-agent-acp@0.73.0"
    ],
    "patches/@agentclientprotocol__claude-agent-acp@0.73.0.patch",
  );
  assert.equal(
    rootPackage.pnpm.patchedDependencies[
      "@agentclientprotocol/codex-acp@1.6.2"
    ],
    "patches/@agentclientprotocol__codex-acp@1.6.2.patch",
  );
  assert.match(workspace, /acpx@0\.22\.0: patches\/acpx@0\.22\.0\.patch/);
  assert.match(
    workspace,
    /codex-acp@1\.6\.2["']: patches\/@agentclientprotocol__codex-acp@1\.6\.2\.patch/,
  );
  assert.match(
    workspace,
    /claude-agent-acp@0\.73\.0["']: patches\/@agentclientprotocol__claude-agent-acp@0\.73\.0\.patch/,
  );
  assert.equal(rootPackage.pnpm.patchedDependencies["node@24.11.0"], undefined);
  assert.doesNotMatch(workspace, /node@24\.11\.0:/);
  assert.match(
    providerPackBuilder,
    /copyFileSync\(process\.execPath, stableNodeCommand\)/,
  );
  assert.match(codexPatch, /\+    "@openai\/codex": "0\.177\.4"/);
});

test("the ACPX patch preserves verified spawning and leaves the environment to the host", () => {
  // Runner and adapter-utils set the agent's environment in spawnAgent.
  const added = acpxPatch.split("\n").filter((line) => line.startsWith("+")).join("\n");
  assert.doesNotMatch(added, /spawnEnvironment|resolveAgentEnvironment/);
  for (const token of [
    "spawnAgent",
    "SpawnOptionsWithoutStdio",
    "this.options.spawnAgent",
  ]) {
    assert.match(acpxPatch, new RegExp(token));
  }
});

test("the Codex patch enforces isolated instructions, tools, and skills", () => {
  for (const token of [
    "PAPERCLIP_ACPX_ISOLATED_CONTEXT",
    "baseInstructions",
    "rawInput: { serverName: params.serverName }",
    '"features.apps": false',
    "process.env.CODEX_HOME",
  ]) {
    assert.match(
      codexPatch,
      new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  }
});

test("the Codex patch keeps MCP tool approvals on the governed permission channel", () => {
  assert.match(
    codexPatch,
    /!context\.isToolApproval && this\.shouldUseAcpElicitation\(params\)/,
  );
});

test("the Codex patch reports a prompt's accumulated usage (codex-acp 2.18.0 backport)", () => {
  for (const token of [
    "var PromptTokenUsage = class",
    "sessionState.promptTokenUsage = new PromptTokenUsage();",
    "usage: this.buildPromptUsage(sessionState.promptTokenUsage?.usage() ?? null)",
  ]) {
    assert.match(
      codexPatch,
      new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  }
});

test("the Claude patch removes ambient project and local configuration", () => {
  for (const token of [
    "PAPERCLIP_ACPX_ISOLATED_CONTEXT",
    'settingSources: ["user"]',
    "userProvidedOptions?.mcpServers",
  ]) {
    assert.match(
      claudePatch,
      new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  }
});

test("the Claude patch forwards async subagent state and progress regardless of isolated context mode", () => {
  const forwardBlock = claudePatch.slice(
    claudePatch.indexOf("async paperclipForwardSubagentState("),
    claudePatch.indexOf("async requestPermissionFromClient("),
  );
  assert.match(forwardBlock, /subagentState:/);
  assert.doesNotMatch(forwardBlock, /PAPERCLIP_ACPX_ISOLATED_CONTEXT/);
  const progressBlock = claudePatch.slice(
    claudePatch.indexOf('case "task_progress":'),
    claudePatch.indexOf('case "task_started":'),
  );
  assert.match(progressBlock, /subagentProgress:/);
  assert.match(progressBlock, /message\.summary\s*\|\|\s*message\.description\s*\|\|\s*message\.last_tool_name/);
  assert.doesNotMatch(progressBlock, /PAPERCLIP_ACPX_ISOLATED_CONTEXT/);
});

test("Claude preserves user permission modes when its working directory is home", async (t) => {
  const packagePath = createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json");
  const settingsModule = pathToFileURL(resolve(dirname(packagePath), "dist/settings.js")).href;
  const root = await mkdtemp(join(tmpdir(), "claude-settings-origin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(project, ".claude"), { recursive: true });
  const userFile = join(home, ".claude/settings.json");
  const env = { ...process.env, HOME: home };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.PAPERCLIP_ACPX_ISOLATED_CONTEXT;
  const inspect = (cwd) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { SettingsManager } from ${JSON.stringify(settingsModule)};
    const manager = new SettingsManager(${JSON.stringify(cwd)});
    try {
      await manager.initialize();
      console.log(JSON.stringify(manager.getSettings()));
    } finally { manager.dispose(); }
  `], { env, encoding: "utf8", timeout: 10_000 }));
  for (const defaultMode of ["bypassPermissions", "acceptEdits", "auto", "plan", "default"]) {
    const content = JSON.stringify({ permissions: { defaultMode, deny: ["Read(./private)"] } });
    await writeFile(userFile, content);
    assert.deepEqual(inspect(home).permissions, { defaultMode, deny: ["Read(./private)"] });
    assert.equal(await readFile(userFile, "utf8"), content, "discovery does not rewrite the profile");
  }
  await writeFile(userFile, JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
  for (const defaultMode of ["bypassPermissions", "acceptEdits", "auto"]) {
    await writeFile(join(project, ".claude/settings.json"), JSON.stringify({ permissions: { defaultMode } }));
    assert.equal(inspect(project).permissions?.defaultMode, undefined, "real project escalation stays filtered");
  }
  await writeFile(join(home, ".claude/settings.local.json"), JSON.stringify({ permissions: { defaultMode: "plan" } }));
  assert.equal(inspect(home).permissions.defaultMode, "plan", "local restrictions still win");
});

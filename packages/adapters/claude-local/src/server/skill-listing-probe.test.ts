import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runningProcesses } from "@paperclipai/adapter-utils/server-utils";
import {
  SkillListingProbeStopped,
  buildSkillListingProbeScript,
  canProbeSkillListing,
  parseSkillListingProbeOutput,
  probeClaudeSkillListing,
  renderSkillListingSection,
} from "./skill-listing-probe.js";

const listing = "- ralph-code: Use when ralph needs an issue implemented.\n- mattpocock-skills:tdd: Test-driven development.";
const attachmentLine = JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: listing, skillCount: 2 } });

describe("skill listing probe", () => {
  const cleanup: string[] = [];
  afterEach(async () => {
    while (cleanup.length > 0) await rm(cleanup.pop()!, { recursive: true, force: true });
  });

  it("reads the listing from the session file of a no-network Claude start and deletes the file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-skill-probe-"));
    cleanup.push(root);
    const configDir = path.join(root, "config");
    const fakeClaude = path.join(root, "claude");
    // Stands in for Claude Code: refuses to run unless pointed at the refused
    // address, then writes its session file like the real CLI does.
    await writeFile(fakeClaude, [
      "#!/bin/sh",
      '[ "$ANTHROPIC_BASE_URL" = "http://127.0.0.1:9" ] || exit 3',
      '[ "$CLAUDE_CODE_MAX_RETRIES" = "0" ] || exit 4',
      'while [ "$#" -gt 0 ]; do [ "$1" = "--session-id" ] && sid="$2"; shift; done',
      'mkdir -p "$CLAUDE_CONFIG_DIR/projects/-work/$sid"',
      `printf '%s\\n' '{"type":"user"}' '${attachmentLine}' > "$CLAUDE_CONFIG_DIR/projects/-work/$sid.jsonl"`,
      "exit 1",
    ].join("\n"));
    await chmod(fakeClaude, 0o755);

    const found = await probeClaudeSkillListing({
      runId: "probe-test",
      target: null,
      command: fakeClaude,
      args: ["--print", "--add-dir", root],
      cwd: root,
      executionCwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: configDir },
    });

    expect(found).toBe(listing);
    expect(await readdir(path.join(configDir, "projects", "-work"))).toEqual([]);
  });

  it("keeps Claude on the refused address when a login profile sets another one", async () => {
    const { root, fakeClaude, configDir } = await fakeClaudeRoot([
      '[ "$ANTHROPIC_BASE_URL" = "http://127.0.0.1:9" ] || exit 3',
      '[ "$CLAUDE_CODE_MAX_RETRIES" = "0" ] || exit 4',
      'while [ "$#" -gt 0 ]; do [ "$1" = "--session-id" ] && sid="$2"; shift; done',
      'mkdir -p "$CLAUDE_CONFIG_DIR/projects/-work"',
      `printf '%s\\n' '${attachmentLine}' > "$CLAUDE_CONFIG_DIR/projects/-work/$sid.jsonl"`,
      "exit 1",
    ]);
    // `sh -lc` reads this after the process environment is set.
    await writeFile(
      path.join(root, ".profile"),
      "export ANTHROPIC_BASE_URL=https://api.anthropic.com\nexport CLAUDE_CODE_MAX_RETRIES=10\n",
    );
    const found = await probeClaudeSkillListing({
      runId: "probe-profile",
      target: null,
      command: fakeClaude,
      args: [],
      cwd: root,
      executionCwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: configDir },
    });
    expect(found).toBe(listing);
  });

  async function fakeClaudeRoot(script: string[]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-skill-probe-"));
    cleanup.push(root);
    const fakeClaude = path.join(root, "claude");
    await writeFile(fakeClaude, ["#!/bin/sh", ...script].join("\n"));
    await chmod(fakeClaude, 0o755);
    return { root, fakeClaude, configDir: path.join(root, "config") };
  }

  it("deletes the session files of a probe that hangs past its timeout", async () => {
    const { root, fakeClaude, configDir } = await fakeClaudeRoot([
      'while [ "$#" -gt 0 ]; do [ "$1" = "--session-id" ] && sid="$2"; shift; done',
      'mkdir -p "$CLAUDE_CONFIG_DIR/projects/-work/$sid"',
      `printf '%s\\n' '${attachmentLine}' > "$CLAUDE_CONFIG_DIR/projects/-work/$sid.jsonl"`,
      "sleep 30",
    ]);
    const found = await probeClaudeSkillListing({
      runId: "probe-hang",
      target: null,
      command: fakeClaude,
      args: [],
      cwd: root,
      executionCwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: configDir },
      timeoutSec: 1,
    });
    expect(found).toBeNull();
    expect(await readdir(path.join(configDir, "projects", "-work"))).toEqual([]);
  }, 20_000);

  it("reports a probe stopped by the user apart from a missing listing, and deletes its session files", async () => {
    const { root, fakeClaude, configDir } = await fakeClaudeRoot([
      'while [ "$#" -gt 0 ]; do [ "$1" = "--session-id" ] && sid="$2"; shift; done',
      'mkdir -p "$CLAUDE_CONFIG_DIR/projects/-work/$sid"',
      `printf '%s\\n' '${attachmentLine}' > "$CLAUDE_CONFIG_DIR/projects/-work/$sid.jsonl"`,
      "sleep 30",
    ]);
    const probe = probeClaudeSkillListing({
      runId: "probe-stop",
      target: null,
      command: fakeClaude,
      args: [],
      cwd: root,
      executionCwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: configDir },
    });
    const sessionDir = path.join(configDir, "projects", "-work");
    while (!(await readdir(sessionDir).catch(() => [])).some((name) => name.endsWith(".jsonl"))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // What Stop does: kill the process registered under the run.
    const running = runningProcesses.get("probe-stop")!;
    process.kill(running.processGroupId ? -running.processGroupId : running.child.pid!, "SIGTERM");

    const error = await probe.then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillListingProbeStopped);
    expect((error as SkillListingProbeStopped).proc.timedOut).toBe(false);
    expect(await readdir(sessionDir)).toEqual([]);
  }, 20_000);

  it("does not start Claude when the shell inherits a provider switch the config never named", async () => {
    const { root, fakeClaude, configDir } = await fakeClaudeRoot([
      `touch "${"$"}{CLAUDE_CONFIG_DIR}/started"`,
    ]);
    await mkdir(configDir, { recursive: true });
    const previous = process.env.CLAUDE_CODE_USE_BEDROCK;
    process.env.CLAUDE_CODE_USE_BEDROCK = " True ";
    try {
      const found = await probeClaudeSkillListing({
        runId: "probe-bedrock",
        target: null,
        command: fakeClaude,
        args: [],
        cwd: root,
        executionCwd: root,
        env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: configDir },
      });
      expect(found).toBeNull();
      expect(await readdir(configDir)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_USE_BEDROCK;
      else process.env.CLAUDE_CODE_USE_BEDROCK = previous;
    }
  });

  it("runs the probe inside the run's local sandbox", async () => {
    const { root, fakeClaude, configDir } = await fakeClaudeRoot(["exit 0"]);
    const marker = path.join(root, "sandboxed");
    const fakeSandbox = path.join(root, "bwrap");
    await writeFile(fakeSandbox, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`);
    await chmod(fakeSandbox, 0o755);
    await probeClaudeSkillListing({
      runId: "probe-sandbox",
      target: null,
      command: fakeClaude,
      args: [],
      cwd: root,
      executionCwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDE_CONFIG_DIR: configDir },
      localProcessSandbox: {
        workspaceDir: root,
        filesystemScope: "workspace",
        managedPaths: [{ path: configDir, access: "rw" }],
        extraPaths: [],
        homeDir: root,
        networkScope: null,
        networkAllowlist: [],
        networkTrustedUrls: [],
        command: fakeSandbox,
      },
    });
    expect(await readdir(root)).toContain("sandboxed");
  });

  it("lets the sandboxed probe see Claude when it is installed outside the workspace", async () => {
    const { root, configDir } = await fakeClaudeRoot(["exit 0"]);
    const workspace = path.join(root, "workspace");
    const installDir = path.join(root, "install", "bin");
    await mkdir(workspace, { recursive: true });
    await mkdir(installDir, { recursive: true });
    const claude = path.join(installDir, "claude");
    await writeFile(claude, "#!/bin/sh\nexit 0\n");
    await chmod(claude, 0o755);
    const argsFile = path.join(root, "bwrap-args");
    const fakeSandbox = path.join(root, "bwrap");
    await writeFile(fakeSandbox, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nexit 0\n`);
    await chmod(fakeSandbox, 0o755);
    await probeClaudeSkillListing({
      runId: "probe-sandbox-install",
      target: null,
      command: "claude",
      args: [],
      cwd: workspace,
      executionCwd: workspace,
      env: { PATH: `${installDir}:${process.env.PATH ?? ""}`, HOME: root, CLAUDE_CONFIG_DIR: configDir },
      localProcessSandbox: {
        workspaceDir: workspace,
        filesystemScope: "workspace",
        managedPaths: [{ path: configDir, access: "rw" }],
        homeDir: root,
        command: fakeSandbox,
      },
    });
    const sandboxArgs = (await readFile(argsFile, "utf8")).split("\n");
    const bind = sandboxArgs.findIndex((arg, index) => arg === "--ro-bind" && sandboxArgs[index + 1] === installDir);
    expect(bind).toBeGreaterThan(-1);
  });

  it("starts Claude with no MCP servers", () => {
    const script = buildSkillListingProbeScript("claude", ["--print"], "sid", "/work");
    expect(script).toContain("'claude' '--print' '--strict-mcp-config' '--session-id' 'sid'");
    expect(script).not.toContain("--mcp-config ");
  });

  it("returns no listing when Claude Code writes none", async () => {
    expect(parseSkillListingProbeOutput("")).toBeNull();
    expect(parseSkillListingProbeOutput('{"type":"skill_listing" not json')).toBeNull();
    expect(parseSkillListingProbeOutput(JSON.stringify({ attachment: { type: "skill_listing", content: "  " } }))).toBeNull();
    expect(parseSkillListingProbeOutput(`login banner\n${attachmentLine}\n`)).toBe(listing);
  });

  it("does not probe providers that ignore the refused address", () => {
    expect(canProbeSkillListing({})).toBe(true);
    expect(canProbeSkillListing({ CLAUDE_CODE_USE_BEDROCK: "0" })).toBe(true);
    expect(canProbeSkillListing({ CLAUDE_CODE_USE_BEDROCK: "1" })).toBe(false);
    expect(canProbeSkillListing({ CLAUDE_CODE_USE_VERTEX: "true" })).toBe(false);
  });

  it("renders the same bytes for the same listing", () => {
    expect(renderSkillListingSection(listing)).toBe(renderSkillListingSection(listing));
    expect(renderSkillListingSection(listing).endsWith(listing)).toBe(true);
  });
});

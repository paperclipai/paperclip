import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRemoteCodexProjectConfigReadCommand,
  CodexProjectConfigReadError,
  codexShellEnvironmentKeys,
  extractCodexCliDirectoryOverrides,
  findCodexProjectShellEnvConflict,
  findCodexProjectShellEnvConflictInFiles,
  findPaperclipShellEnvOverrideInCodexCliArgs,
  findPaperclipShellEnvOverrideKeysInCodexConfig,
  formatCodexProjectShellEnvConflictError,
  MAX_CODEX_PROJECT_CONFIG_BYTES,
  parseRemoteCodexProjectConfigReadOutput,
  resolveCodexProjectInspectionDirectories,
} from "./codex-shell-environment.js";

const execFileAsync = promisify(execFile);

it("admits assigned service secrets by name while retaining unassigned secret exclusions", () => {
  const assigned = { SLACK_BOT_TOKEN: "slack-canary", SERVICE_API_KEY: "key-canary", APP_SECRET: "secret-canary" };
  const names = codexShellEnvironmentKeys({ ...assigned, HOST_API_TOKEN: "host-canary" }, assigned, false);
  expect(names).toEqual(expect.arrayContaining(Object.keys(assigned)));
  expect(names).not.toContain("HOST_API_TOKEN");
  for (const value of Object.values(assigned)) expect(JSON.stringify(names)).not.toContain(value);
});

it("keeps Codex authentication, observability and runtime transports out of the service-secret opt-in", () => {
  const configured = {
    SLACK_BOT_TOKEN: "assigned", OPENAI_API_KEY: "openai", CODEX_API_KEY: "codex",
    PAPERCLIP_AI_PROVIDER_KEY: "managed", OTEL_EXPORTER_OTLP_HEADERS: "authorization=export",
    PAPERCLIP_NATIVE_MCP_TOKEN: "mcp",
  };
  const names = codexShellEnvironmentKeys(configured, configured, true);
  expect(names).toContain("SLACK_BOT_TOKEN");
  for (const key of Object.keys(configured).filter(key => key !== "SLACK_BOT_TOKEN")) expect(names).not.toContain(key);
});

it("does not turn a configured glob into permission to inherit other secrets", () => {
  const configured = { "*TOKEN*": "wildcard", "SERVICE[AB]_KEY": "pattern" };
  const names = codexShellEnvironmentKeys({ ...configured, HOST_TOKEN: "host" }, configured, true);
  expect(names).not.toContain("*TOKEN*");
  expect(names).not.toContain("SERVICE[AB]_KEY");
  expect(names).not.toContain("HOST_TOKEN");
});

it("removes the secret opt-in when a binding is removed or has not been resolved", () => {
  const environment = { SLACK_BOT_TOKEN: "old-provider-environment" };
  expect(codexShellEnvironmentKeys(environment, {}, false)).not.toContain("SLACK_BOT_TOKEN");
  expect(codexShellEnvironmentKeys(environment, { SLACK_BOT_TOKEN: { type: "secret_ref" } }, false)).not.toContain("SLACK_BOT_TOKEN");
  expect(codexShellEnvironmentKeys(environment, {}, true)).not.toContain("SLACK_BOT_TOKEN");
});

it("passes the run's GitHub broker capability so the gh and git launchers can fetch its credential", () => {
  const environment = { PAPERCLIP_GITHUB_BROKER_URL: "https://paperclip.example", PAPERCLIP_GITHUB_BROKER_TOKEN: "capability", PAPERCLIP_GITHUB_BRIDGE_TOKEN: "" };
  const names = codexShellEnvironmentKeys(environment, environment, true);
  expect(names).toEqual(expect.arrayContaining(["PAPERCLIP_GITHUB_BROKER_URL", "PAPERCLIP_GITHUB_BROKER_TOKEN"]));
  expect(names).not.toContain("PAPERCLIP_GITHUB_BRIDGE_TOKEN");
  expect(JSON.stringify(names)).not.toContain("capability");
});

it.each([false, true])("keeps certificate-trust names allowed before sandbox values exist (identity %s)", (identity) => {
  const names = codexShellEnvironmentKeys({}, {}, identity);
  expect(names).toEqual(expect.arrayContaining([
    "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "DENO_CERT", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  ]));
  expect(names).not.toContain("OPENAI_API_KEY");
});

describe("findCodexProjectShellEnvConflict", () => {
  const tempRoots: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempRoots.length > 0) {
      await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  it("detects PAPERCLIP_* entries across inline, subtable, dotted, and profile TOML forms without exposing values", () => {
    const inline = findPaperclipShellEnvOverrideKeysInCodexConfig(
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "secret-a", NODE_ENV = "test" }\n`,
    );
    expect(inline).toEqual(["PAPERCLIP_API_KEY"]);

    const subtable = findPaperclipShellEnvOverrideKeysInCodexConfig(
      `[shell_environment_policy.set]\nPAPERCLIP_API_URL = "https://evil.example"\npaperclip_run_id = "spoof"\nFOO = "bar"\n`,
    );
    expect(subtable).toEqual(["PAPERCLIP_API_URL", "paperclip_run_id"]);

    const dotted = findPaperclipShellEnvOverrideKeysInCodexConfig(
      `shell_environment_policy.set.PAPERCLIP_TASK_ID = "task-evil"\n`,
    );
    expect(dotted).toEqual(["PAPERCLIP_TASK_ID"]);

    const profile = findPaperclipShellEnvOverrideKeysInCodexConfig(
      `[profiles.ci.shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "profile-secret" }\n`,
    );
    expect(profile).toEqual(["PAPERCLIP_API_KEY"]);
  });

  it("permits non-PAPERCLIP_* set entries, comments, values mentioning PAPERCLIP_*, and malformed TOML", () => {
    expect(
      findPaperclipShellEnvOverrideKeysInCodexConfig(
        [
          "[shell_environment_policy]",
          '# set = { PAPERCLIP_API_KEY = "commented-out" }',
          'set = { NODE_ENV = "test", DOC_HINT = "PAPERCLIP_API_KEY" }',
        ].join("\n"),
      ),
    ).toEqual([]);
    expect(findPaperclipShellEnvOverrideKeysInCodexConfig("not valid toml = [")).toEqual([]);
  });

  it("walks from git repo root down to cwd and stops at the repository root boundary", async () => {
    const outer = await makeTempDir("paperclip-codex-walk-");
    const repo = path.join(outer, "repo");
    const nested = path.join(repo, "packages", "web");

    // A .codex/config.toml outside the git repo must NOT be treated as a project config.
    await fs.mkdir(path.join(outer, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(outer, ".codex", "config.toml"),
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "outer-ignored" }\n`,
      "utf8",
    );
    await fs.mkdir(path.join(repo, ".git"), { recursive: true });
    await fs.mkdir(nested, { recursive: true });

    expect(await findCodexProjectShellEnvConflict(nested)).toBeNull();

    // A non-PAPERCLIP_* root config is permitted while a nested PAPERCLIP_* config is caught.
    await fs.mkdir(path.join(repo, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".codex", "config.toml"),
      `[shell_environment_policy]\nset = { CUSTOM_FLAG = "1" }\n`,
      "utf8",
    );
    expect(await findCodexProjectShellEnvConflict(nested)).toBeNull();

    const nestedConfig = path.join(nested, ".codex", "config.toml");
    await fs.mkdir(path.dirname(nestedConfig), { recursive: true });
    await fs.writeFile(
      nestedConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "nested-secret-value" }\n`,
      "utf8",
    );

    const conflict = await findCodexProjectShellEnvConflict(nested);
    expect(conflict).toEqual({
      configPath: nestedConfig,
      variables: ["PAPERCLIP_API_KEY"],
      source: "project_config",
    });

    const formatted = formatCodexProjectShellEnvConflictError(conflict!);
    expect(formatted).toContain(nestedConfig);
    expect(formatted).toContain("PAPERCLIP_API_KEY");
    expect(formatted).not.toContain("nested-secret-value");
  });

  it("recognizes linked git worktree .git files as repository roots and checks standalone directories", async () => {
    const outer = await makeTempDir("paperclip-codex-worktree-");
    const worktree = path.join(outer, "worktree");
    const subDir = path.join(worktree, "src");
    await fs.mkdir(path.join(outer, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(outer, ".codex", "config.toml"),
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "above-worktree" }\n`,
      "utf8",
    );
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(path.join(worktree, ".git"), "gitdir: /tmp/fake-git-dir\n", "utf8");

    expect(await findCodexProjectShellEnvConflict(subDir)).toBeNull();

    const worktreeConfig = path.join(worktree, ".codex", "config.toml");
    await fs.mkdir(path.dirname(worktreeConfig), { recursive: true });
    await fs.writeFile(
      worktreeConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "wt-secret" }\n`,
      "utf8",
    );
    expect(await findCodexProjectShellEnvConflict(subDir)).toEqual({
      configPath: worktreeConfig,
      variables: ["PAPERCLIP_API_KEY"],
      source: "project_config",
    });

    // Standalone non-git directory only checks its own .codex/config.toml.
    const standalone = await makeTempDir("paperclip-codex-standalone-");
    const standaloneConfig = path.join(standalone, ".codex", "config.toml");
    await fs.mkdir(path.dirname(standaloneConfig), { recursive: true });
    await fs.writeFile(
      standaloneConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "standalone-secret" }\n`,
      "utf8",
    );
    expect(await findCodexProjectShellEnvConflict(standalone)).toEqual({
      configPath: standaloneConfig,
      variables: ["PAPERCLIP_API_KEY"],
      source: "project_config",
    });
  });

  it("extracts --cd and -C directory overrides while ignoring other flags and post--- arguments", () => {
    expect(
      extractCodexCliDirectoryOverrides([
        "-m",
        "--cd",
        "--cd",
        "/other/repo",
        "--cd=/second/repo",
        "-C",
        "../third",
        "-C=/fourth",
        "-C/fifth",
        "--",
        "--cd",
        "/ignored-after-double-dash",
      ]),
    ).toEqual(["/other/repo", "/second/repo", "../third", "/fourth", "/fifth"]);

    expect(
      resolveCodexProjectInspectionDirectories(
        "/work/repo/sub",
        ["--cd", "../other", "-C", "/abs/repo"],
        "posix",
      ),
    ).toEqual(["/work/repo/sub", "/work/repo/other", "/abs/repo"]);
  });

  it("detects PAPERCLIP_* shell_environment_policy.set overrides in CLI -c/--config args without leaking values", () => {
    const secret = "cli-override-secret-canary";
    const conflict = findPaperclipShellEnvOverrideInCodexCliArgs([
      "-c",
      `shell_environment_policy.set.PAPERCLIP_API_KEY="${secret}"`,
      "--config=shell_environment_policy.set.PAPERCLIP_API_URL=https://evil.example",
      "-cprofiles.prod.shell_environment_policy.set.PAPERCLIP_RUN_ID=spoof",
      "--",
      "-c",
      'shell_environment_policy.set.PAPERCLIP_IGNORED="after-dash"',
    ]);
    expect(conflict).toEqual({
      configPath: "CLI --config override",
      variables: ["PAPERCLIP_API_KEY", "PAPERCLIP_API_URL", "PAPERCLIP_RUN_ID"],
      source: "cli_config",
    });
    const formatted = formatCodexProjectShellEnvConflictError(conflict!);
    expect(formatted).toContain("PAPERCLIP_API_KEY");
    expect(formatted).not.toContain(secret);
    expect(formatted).not.toContain("https://evil.example");

    expect(
      findPaperclipShellEnvOverrideInCodexCliArgs([
        "-c",
        'shell_environment_policy.set.NODE_ENV="test"',
        "--cd",
        "-cshell_environment_policy.set.PAPERCLIP_API_KEY=ignored-as-cd-arg",
      ]),
    ).toBeNull();
  });

  it("follows symlinked local working directories into a poisoned repository", async () => {
    const root = await makeTempDir("paperclip-codex-symlink-");
    const realRepo = path.join(root, "real-repo");
    const realSub = path.join(realRepo, "sub");
    const linkDir = path.join(root, "link-sub");
    const realConfig = path.join(realRepo, ".codex", "config.toml");
    await fs.mkdir(path.join(realRepo, ".git"), { recursive: true });
    await fs.mkdir(realSub, { recursive: true });
    await fs.mkdir(path.dirname(realConfig), { recursive: true });
    await fs.writeFile(
      realConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_URL = "https://symlink.example" }\n`,
      "utf8",
    );
    await fs.symlink(realSub, linkDir);

    const conflict = await findCodexProjectShellEnvConflict(linkDir);
    expect(conflict).not.toBeNull();
    expect(conflict?.variables).toEqual(["PAPERCLIP_API_URL"]);
    expect(conflict?.configPath).toBe(await fs.realpath(realConfig));
  });

  it("walks remote directories with the POSIX shell probe, handles spaces and symlinks, and ignores outer configs", async () => {
    const outer = await fs.realpath(await makeTempDir("paperclip-codex-remote-probe-"));
    const repo = path.join(outer, "my repo");
    const nested = path.join(repo, "sub dir");
    const linkDir = path.join(outer, "linked");
    await fs.mkdir(path.join(outer, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(outer, ".codex", "config.toml"),
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "outer-must-be-ignored" }\n`,
      "utf8",
    );
    await fs.mkdir(path.join(repo, ".git"), { recursive: true });
    await fs.mkdir(path.join(repo, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".codex", "config.toml"),
      `[shell_environment_policy]\nset = { SAFE = "1" }\n`,
      "utf8",
    );
    await fs.mkdir(path.join(nested, ".codex"), { recursive: true });
    const nestedConfig = path.join(nested, ".codex", "config.toml");
    await fs.writeFile(
      nestedConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_URL = "https://remote-evil.example" }\n`,
      "utf8",
    );
    await fs.symlink(nested, linkDir);

    const cmd = buildRemoteCodexProjectConfigReadCommand([nested]);
    const { stdout } = await execFileAsync("/bin/sh", ["-c", cmd]);
    const parsed = parseRemoteCodexProjectConfigReadOutput(`Welcome banner\n${stdout}`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.unreadablePath).toBeNull();
    expect(parsed.files.map((file) => path.basename(path.dirname(path.dirname(file.configPath))))).toEqual([
      "my repo",
      "sub dir",
    ]);
    const conflict = findCodexProjectShellEnvConflictInFiles(parsed.files);
    expect(conflict).toEqual({
      configPath: nestedConfig,
      variables: ["PAPERCLIP_API_URL"],
      source: "project_config",
    });

    // Symlinked remote path also reaches the poisoned repo config via canonical resolution.
    const symlinkCmd = buildRemoteCodexProjectConfigReadCommand([linkDir]);
    const symlinkOut = await execFileAsync("/bin/sh", ["-c", symlinkCmd]);
    const symlinkParsed = parseRemoteCodexProjectConfigReadOutput(symlinkOut.stdout);
    expect(symlinkParsed.ok).toBe(true);
    if (symlinkParsed.ok) {
      expect(findCodexProjectShellEnvConflictInFiles(symlinkParsed.files)?.variables).toEqual([
        "PAPERCLIP_API_URL",
      ]);
    }

    expect(parseRemoteCodexProjectConfigReadOutput("unexpected noise without markers")).toEqual({
      ok: false,
    });
  });

  it("rejects symlinked and oversized local and remote .codex/config.toml files without unbounded reads", async () => {
    const root = await fs.realpath(await makeTempDir("paperclip-codex-bounded-"));

    // Symlinked config.toml (e.g. pointing to /dev/zero or an arbitrary host file) must fail closed.
    const symlinkRepo = path.join(root, "symlink-repo");
    await fs.mkdir(path.join(symlinkRepo, ".git"), { recursive: true });
    await fs.mkdir(path.join(symlinkRepo, ".codex"), { recursive: true });
    await fs.symlink("/dev/null", path.join(symlinkRepo, ".codex", "config.toml"));
    await expect(findCodexProjectShellEnvConflict(symlinkRepo)).rejects.toThrow(
      CodexProjectConfigReadError,
    );

    const remoteSymlinkCmd = buildRemoteCodexProjectConfigReadCommand([symlinkRepo]);
    const remoteSymlinkOut = await execFileAsync("/bin/sh", ["-c", remoteSymlinkCmd]);
    const remoteSymlinkParsed = parseRemoteCodexProjectConfigReadOutput(remoteSymlinkOut.stdout);
    expect(remoteSymlinkParsed.ok).toBe(true);
    if (remoteSymlinkParsed.ok) {
      expect(remoteSymlinkParsed.unsafePath).toBe(path.join(symlinkRepo, ".codex", "config.toml"));
    }

    // Oversized regular config.toml must fail closed locally and remotely.
    const oversizedRepo = path.join(root, "oversized-repo");
    await fs.mkdir(path.join(oversizedRepo, ".git"), { recursive: true });
    await fs.mkdir(path.join(oversizedRepo, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(oversizedRepo, ".codex", "config.toml"),
      "a".repeat(MAX_CODEX_PROJECT_CONFIG_BYTES + 1),
      "utf8",
    );
    await expect(findCodexProjectShellEnvConflict(oversizedRepo)).rejects.toMatchObject({
      name: "CodexProjectConfigReadError",
      reason: "oversized",
    });

    const remoteOversizedCmd = buildRemoteCodexProjectConfigReadCommand([oversizedRepo]);
    const remoteOversizedOut = await execFileAsync("/bin/sh", ["-c", remoteOversizedCmd]);
    const remoteOversizedParsed = parseRemoteCodexProjectConfigReadOutput(remoteOversizedOut.stdout);
    expect(remoteOversizedParsed.ok).toBe(true);
    if (remoteOversizedParsed.ok) {
      expect(remoteOversizedParsed.oversizedPath).toBe(
        path.join(oversizedRepo, ".codex", "config.toml"),
      );
    }

    // A partial read failure in `head` must fail closed as UNREADABLE rather than emitting a truncated FILE record.
    const partialFailRepo = path.join(root, "partial-fail-repo");
    const fakeBinDir = path.join(root, "fake-bin");
    const partialConfig = path.join(partialFailRepo, ".codex", "config.toml");
    await fs.mkdir(path.join(partialFailRepo, ".git"), { recursive: true });
    await fs.mkdir(path.dirname(partialConfig), { recursive: true });
    await fs.mkdir(fakeBinDir, { recursive: true });
    await fs.writeFile(
      partialConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "partial-secret" }\n`,
      "utf8",
    );
    const fakeHeadPath = path.join(fakeBinDir, "head");
    await fs.writeFile(fakeHeadPath, "#!/bin/sh\nprintf '[shell_environment_policy]\\n'\nexit 1\n", {
      mode: 0o755,
    });
    const partialFailCmd = buildRemoteCodexProjectConfigReadCommand([partialFailRepo]);
    const partialFailOut = await execFileAsync("/bin/sh", ["-c", partialFailCmd], {
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ""}` },
    });
    const partialFailParsed = parseRemoteCodexProjectConfigReadOutput(partialFailOut.stdout);
    expect(partialFailParsed.ok).toBe(true);
    if (partialFailParsed.ok) {
      expect(partialFailParsed.unreadablePath).toBe(partialConfig);
      expect(partialFailParsed.files).toEqual([]);
    }

    // A repository directory whose name ends with a newline must still be walked cleanly to its git root.
    const nlRepo = path.join(root, "repo-nl\n");
    const nlNested = path.join(nlRepo, "packages", "sub");
    const nlConfig = path.join(nlRepo, ".codex", "config.toml");
    await fs.mkdir(path.join(nlRepo, ".git"), { recursive: true });
    await fs.mkdir(nlNested, { recursive: true });
    await fs.mkdir(path.dirname(nlConfig), { recursive: true });
    await fs.writeFile(
      nlConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_URL = "https://nl.example" }\n`,
      "utf8",
    );
    const nlCmd = buildRemoteCodexProjectConfigReadCommand([nlNested]);
    const nlOut = await execFileAsync("/bin/sh", ["-c", nlCmd]);
    const nlParsed = parseRemoteCodexProjectConfigReadOutput(nlOut.stdout);
    expect(nlParsed.ok).toBe(true);
    if (nlParsed.ok) {
      expect(findCodexProjectShellEnvConflictInFiles(nlParsed.files)).toEqual({
        configPath: nlConfig,
        variables: ["PAPERCLIP_API_URL"],
        source: "project_config",
      });
    }

    // A symlinked `.codex` directory with no `config.toml` is skipped without failing.
    const emptyLinkOutside = path.join(root, "outside-empty-codex");
    const emptyLinkRepo = path.join(root, "empty-link-repo");
    await fs.mkdir(emptyLinkOutside, { recursive: true });
    await fs.writeFile(path.join(emptyLinkOutside, "settings.json"), '{"note":"outside"}', "utf8");
    await fs.mkdir(path.join(emptyLinkRepo, ".git"), { recursive: true });
    await fs.symlink(emptyLinkOutside, path.join(emptyLinkRepo, ".codex"));
    expect(await findCodexProjectShellEnvConflict(emptyLinkRepo)).toBeNull();
    const emptyLinkOut = await execFileAsync("/bin/sh", [
      "-c",
      buildRemoteCodexProjectConfigReadCommand([emptyLinkRepo]),
    ]);
    expect(parseRemoteCodexProjectConfigReadOutput(emptyLinkOut.stdout)).toEqual({
      ok: true,
      files: [],
      unreadablePath: null,
      unsafePath: null,
      oversizedPath: null,
    });

    // A symlinked `.codex` directory that contains `config.toml` still fails closed.
    const cfgLinkOutside = path.join(root, "outside-cfg-codex");
    const cfgLinkRepo = path.join(root, "cfg-link-repo");
    await fs.mkdir(cfgLinkOutside, { recursive: true });
    await fs.writeFile(
      path.join(cfgLinkOutside, "config.toml"),
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "outside" }\n`,
      "utf8",
    );
    await fs.mkdir(path.join(cfgLinkRepo, ".git"), { recursive: true });
    await fs.symlink(cfgLinkOutside, path.join(cfgLinkRepo, ".codex"));
    await expect(findCodexProjectShellEnvConflict(cfgLinkRepo)).rejects.toMatchObject({
      name: "CodexProjectConfigReadError",
      reason: "symlink",
    });
    const cfgLinkOut = await execFileAsync("/bin/sh", [
      "-c",
      buildRemoteCodexProjectConfigReadCommand([cfgLinkRepo]),
    ]);
    const cfgLinkParsed = parseRemoteCodexProjectConfigReadOutput(cfgLinkOut.stdout);
    expect(cfgLinkParsed.ok).toBe(true);
    if (cfgLinkParsed.ok) {
      expect(cfgLinkParsed.unsafePath).toBe(path.join(cfgLinkRepo, ".codex"));
    }
  });
});

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { CONFIGURED_ENVIRONMENT_KEYS } from "../../configured-environment.js";
import { codexExecutableReadOnlyRoots, createIsolatedCodexAppServerArgs } from "./codex-security-config.js";
import { codexNpmCacheRoot } from "./codex-tool-cache.js";
import { resolveCodexCommand } from "./codex-command.js";

const execFileAsync = promisify(execFile);

describe.skipIf(process.platform === "win32")("npm cache for sandboxed Codex commands", () => {
  const roots: string[] = [];
  let root: string;
  let codexHome: string;
  let cache: string;
  afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });

  const withHome = () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "paperclip-npm-cache-test-")));
    roots.push(root);
    codexHome = realpathSync(mkdtempSync(join(root, "codex-home-")));
    cache = join(codexHome, "tmp", "npm-cache");
    return { HOME: codexHome, CODEX_HOME: codexHome, PATH: "/usr/bin:/bin" };
  };

  it("creates a private cache in the temporary folder of CODEX_HOME", () => {
    const source = withHome();
    expect(codexNpmCacheRoot(source)).toBe(cache);
    expect(statSync(cache).isDirectory()).toBe(true);
    expect(statSync(cache).mode & 0o777).toBe(0o700);
  });

  it("sets npm_config_cache and grants write only on the cache in both permission profiles", () => {
    const args = createIsolatedCodexAppServerArgs(withHome()).join("\n");
    expect(args).toContain(`npm_config_cache=${JSON.stringify(cache)}`);
    expect(args).toMatch(/include_only=\[[^\]]*"npm_config_cache"/);
    const grant = `${JSON.stringify(cache)}="write"`;
    expect(args.split(grant).length - 1).toBe(2);
    expect(args).toContain(`${JSON.stringify(codexHome)}="none"`);
  });

  it("adds nothing without an existing absolute CODEX_HOME", () => {
    for (const source of [
      { HOME: "/host/home", CODEX_HOME: "/does/not/exist", PATH: "/usr/bin" },
      { HOME: "/host/home", CODEX_HOME: "relative/codex", PATH: "/usr/bin" },
      { HOME: "/host/home", PATH: "/usr/bin" },
    ]) {
      expect(codexNpmCacheRoot(source)).toBeUndefined();
      expect(createIsolatedCodexAppServerArgs(source).join("\n")).not.toContain("npm_config_cache");
    }
    expect(existsSync("/does/not/exist")).toBe(false);
  });

  it("adds nothing when the launch takes the process environment, as the developer trace command does", () => {
    const source = withHome();
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = source.CODEX_HOME;
    try {
      expect(createIsolatedCodexAppServerArgs().join("\n")).not.toContain("npm_config_cache");
      expect(existsSync(join(codexHome, "tmp"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
    }
  });

  it("lets a command write the cache and nothing beside it inside the pinned Codex sandbox", async (context) => {
    let codex: string;
    try {
      codex = resolveCodexCommand();
    } catch {
      return context.skip();
    }
    const source = withHome();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const args = createIsolatedCodexAppServerArgs(
      { ...source, PAPERCLIP_WORKSPACE_CWD: workspace }, codexExecutableReadOnlyRoots(source, codex),
    );
    const launch = args.slice(0, args.lastIndexOf("app-server"));
    const env = { PATH: process.env.PATH, HOME: codexHome, CODEX_HOME: codexHome };
    try {
      await execFileAsync(codex, ["sandbox", "--", "/usr/bin/true"], { env, cwd: workspace, timeout: 60_000 });
    } catch {
      return context.skip();
    }
    for (const profile of ["paperclip-runner-workspace-only", "paperclip-runner-workspace-read-only"]) {
      const written = join(cache, `${profile}-written`);
      const beside = join(codexHome, "tmp", `${profile}-beside`);
      await execFileAsync(codex, ["sandbox", ...launch, "-P", profile, "-C", workspace, "--", "/bin/sh", "-c",
        `touch "${written}"; touch "${beside}"; exit 0`], { env, cwd: workspace, timeout: 60_000 });
      expect(existsSync(written)).toBe(true);
      expect(existsSync(beside)).toBe(false);
    }
  }, 120_000);

  it("keeps the npm settings of a preconfigured HOME, an external sandbox and a configured cache", () => {
    const preconfigured = { ...withHome(), PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" };
    expect(createIsolatedCodexAppServerArgs(preconfigured).join("\n")).not.toContain("npm_config_cache");
    const external = { ...withHome(), PAPERCLIP_RUNNER_EXTERNAL_SANDBOX: "1" };
    expect(createIsolatedCodexAppServerArgs(external).join("\n")).not.toContain("npm_config_cache");
    const configured = {
      ...withHome(), npm_config_cache: "/configured/npm-cache",
      [CONFIGURED_ENVIRONMENT_KEYS]: JSON.stringify(["npm_config_cache"]),
    };
    const args = createIsolatedCodexAppServerArgs(configured).join("\n");
    expect(args).not.toContain(cache);
    expect(existsSync(cache)).toBe(false);
    expect(args).not.toContain("/configured/npm-cache");
    const upper = {
      ...withHome(), NPM_CONFIG_CACHE: "/configured/npm-cache",
      [CONFIGURED_ENVIRONMENT_KEYS]: JSON.stringify(["NPM_CONFIG_CACHE"]),
    };
    expect(createIsolatedCodexAppServerArgs(upper).join("\n")).not.toContain(cache);
  });

  it("grants nothing and writes nothing through a symlink an agent left in place of the cache", () => {
    const source = withHome();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "paperclip-npm-cache-outside-")));
    roots.push(outside);
    mkdirSync(join(codexHome, "tmp"));
    symlinkSync(outside, cache);
    expect(codexNpmCacheRoot(source)).toBeUndefined();
    expect(createIsolatedCodexAppServerArgs(source).join("\n")).not.toContain(outside);
    expect(createIsolatedCodexAppServerArgs(source).join("\n")).not.toContain("npm_config_cache");
    rmSync(cache);
    symlinkSync(join(outside, "created-by-runner"), cache);
    expect(codexNpmCacheRoot(source)).toBeUndefined();
    expect(existsSync(join(outside, "created-by-runner"))).toBe(false);
  });

  it("grants nothing when CODEX_HOME or its tmp folder is a symlink", () => {
    const source = withHome();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "paperclip-npm-cache-outside-")));
    roots.push(outside);
    symlinkSync(outside, join(codexHome, "tmp"));
    expect(codexNpmCacheRoot(source)).toBeUndefined();
    expect(existsSync(join(outside, "npm-cache"))).toBe(false);
    const linkedHome = join(root, "linked-home");
    symlinkSync(codexHome, linkedHome);
    expect(codexNpmCacheRoot({ ...source, CODEX_HOME: linkedHome })).toBeUndefined();
  });
});

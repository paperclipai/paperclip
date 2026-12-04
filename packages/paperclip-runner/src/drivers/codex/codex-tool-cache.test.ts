import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CONFIGURED_ENVIRONMENT_KEYS } from "../../configured-environment.js";
import { createIsolatedCodexAppServerArgs } from "./codex-security-config.js";
import { codexNpmCacheRoot } from "./codex-tool-cache.js";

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

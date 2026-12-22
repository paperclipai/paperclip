import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { antigravityPrivateEnvironment } from "./antigravity-process.js";

const PROXY_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
] as const;

describe("antigravityPrivateEnvironment", () => {
  let home: string;
  let savedEnvironment: Record<string, string | undefined>;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "antigravity-private-env-")));
    await chmod(home, 0o700);
    savedEnvironment = {};
    for (const key of [...PROXY_KEYS, "EXAMPLE_HOST_CREDENTIAL"]) {
      savedEnvironment[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });

  it("passes the host proxy variables to the setup child", async () => {
    process.env.HTTP_PROXY = "http://proxy.example:3128";
    process.env.HTTPS_PROXY = "http://proxy.example:3128";
    process.env.NO_PROXY = "127.0.0.1,localhost";
    process.env.ALL_PROXY = "http://proxy.example:3128";
    process.env.http_proxy = "http://proxy.example:3128";
    process.env.https_proxy = "http://proxy.example:3128";
    process.env.no_proxy = "127.0.0.1,localhost";
    process.env.all_proxy = "http://proxy.example:3128";

    const environment = await antigravityPrivateEnvironment(home);

    for (const key of PROXY_KEYS) {
      expect(environment[key]).toBe(process.env[key]);
    }
  });

  it("does not invent proxy variables when the host has none", async () => {
    const environment = await antigravityPrivateEnvironment(home);

    for (const key of PROXY_KEYS) {
      expect(environment).not.toHaveProperty(key);
    }
  });

  it("does not pass empty proxy variables", async () => {
    process.env.HTTPS_PROXY = "";

    const environment = await antigravityPrivateEnvironment(home);

    expect(environment).not.toHaveProperty("HTTPS_PROXY");
  });

  it("still does not inherit unrelated host variables", async () => {
    process.env.HTTPS_PROXY = "http://proxy.example:3128";
    process.env.EXAMPLE_HOST_CREDENTIAL = "must-not-cross";

    const environment = await antigravityPrivateEnvironment(home);

    expect(environment.HTTPS_PROXY).toBe("http://proxy.example:3128");
    expect(environment).not.toHaveProperty("EXAMPLE_HOST_CREDENTIAL");
    expect(Object.values(environment)).not.toContain("must-not-cross");
  });
});

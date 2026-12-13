import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspaceProcessEnv } from "../services/workspace-process-env.js";

afterEach(() => vi.unstubAllEnvs());
describe("workspace and smoke child environment", () => {
  it("passes only closed ambient context to a real child while preserving explicit operation bindings", () => {
    const env = workspaceProcessEnv({ HOST: "127.0.0.1", PORT: "12345", TASK_BINDING: "synthetic" }, {
      PATH: "/usr/bin", LANG: "C", UNKNOWN_AUTHORITY: "synthetic",
      GH_TOKEN: "synthetic", DATABASE_URL: "synthetic",
      PAPERCLIP_API_KEY: "synthetic", NODE_OPTIONS: "--require=/synthetic/module",
      MULTILINE_AUTHORITY: "first\nINJECTED_NAME=synthetic\nlast",
    });
    const names = JSON.parse(execFileSync(process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))"], { env, encoding: "utf8" }));
    expect(names).toEqual(["HOST", "LANG", "PATH", "PORT", "TASK_BINDING"]);
  });
  it("closes the default ambient environment and lets an authorized binding override it", () => {
    vi.stubEnv("UNLISTED_FUTURE_CREDENTIAL", "synthetic");
    const env = workspaceProcessEnv({ PATH: "/explicit/path", TASK_BINDING: "synthetic" });
    expect(Object.hasOwn(env, "UNLISTED_FUTURE_CREDENTIAL")).toBe(false);
    expect(env.PATH).toBe("/explicit/path");
    expect(env.TASK_BINDING).toBe("synthetic");
  });
  it("does not mutate inherited or explicit inputs", () => {
    const inherited = Object.freeze({ PATH: "/original", UNKNOWN: "synthetic" });
    const explicit = Object.freeze({ PORT: "12345" });
    const env = workspaceProcessEnv(explicit, inherited); env.PATH = "/changed";
    expect(inherited.PATH).toBe("/original"); expect(explicit).toEqual({ PORT: "12345" });
  });
});

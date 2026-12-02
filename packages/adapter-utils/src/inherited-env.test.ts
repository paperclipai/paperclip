import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { projectInheritedExecutionEnv } from "./inherited-env.js";

describe("closed host-helper environment", () => {
  it("passes only named runtime context and rejects unknown credentials and multiline values", () => {
    const projected = projectInheritedExecutionEnv({
      PATH: "/usr/bin", HOME: "/synthetic/home", LANG: "C", LC_ALL: "C",
      DATABASE_URL: "synthetic-private-database", GH_TOKEN: "synthetic-private-token",
      NODE_OPTIONS: "--require=/synthetic/untrusted.js", SSH_AUTH_SOCK: "/synthetic/socket",
      UNRECOGNIZED_AUTHORITY: "synthetic-value", MULTILINE_FIXTURE: "first\nPATH=synthetic-injection\nthird",
      HTTP_PROXY: "http://synthetic-user:synthetic-password@proxy.invalid",
    });
    expect(projected).toEqual({ PATH: "/usr/bin", HOME: "/synthetic/home", LANG: "C", LC_ALL: "C" });
  });
  it("does not mutate the source and does not retain absent values", () => {
    const source = Object.freeze({ PATH: "/usr/bin", HOME: undefined, UNKNOWN: "synthetic" });
    const projected = projectInheritedExecutionEnv(source);
    expect(projected).toEqual({ PATH: "/usr/bin" });
    projected.PATH = "/changed";
    expect(source.PATH).toBe("/usr/bin");
  });
  it("permits explicit task-scoped authority without restoring ambient authority in a real child", () => {
    const inherited = {
      PATH: "/usr/bin", LANG: "C", DATABASE_URL: "synthetic-db", UNLISTED_SECRET: "synthetic-secret",
      MULTILINE_FIXTURE: "first\nINJECTED_NAME=synthetic\nthird",
    };
    const env = { ...projectInheritedExecutionEnv(inherited), TASK_SCOPED_BINDING: "synthetic-explicit-value" };
    // The child emits names only, including for the multiline regression fixture.
    const names = JSON.parse(execFileSync(process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))"],
      { env, encoding: "utf8" }));
    expect(names).toEqual(["LANG", "PATH", "TASK_SCOPED_BINDING"]);
  });
});

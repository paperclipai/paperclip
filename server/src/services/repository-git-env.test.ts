import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { buildRepositoryGitEnv } from "./repository-git-env.js";

describe("managed repository Git environment", () => {
  it("does not pass ambient secrets or Git configuration to a child process", async () => {
    const host = {
      PATH: process.env.PATH,
      HOME: "/tmp/example-home",
      DATABASE_URL: "synthetic-db-secret",
      GH_TOKEN: "synthetic-pat",
      UNKNOWN_FUTURE_SERVICE_VALUE: "synthetic-future-secret",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.sshCommand",
      GIT_CONFIG_VALUE_0: "untrusted-command",
      GIT_DIR: "/tmp/other-repository",
      NODE_OPTIONS: "--require=/tmp/untrusted.cjs",
      SSH_AUTH_SOCK: "/tmp/other-identity",
    };
    const { stdout } = await promisify(execFile)(process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      { env: buildRepositoryGitEnv(host) });
    const child = JSON.parse(stdout);
    expect(child).toMatchObject({ HOME: host.HOME, GIT_TERMINAL_PROMPT: "0" });
    for (const key of Object.keys(host).filter(key => key !== "PATH" && key !== "HOME")) {
      expect(child).not.toHaveProperty(key);
    }
    expect(host.GH_TOKEN).toBe("synthetic-pat");
  });

  it("keeps selected repository credentials explicit and command-local", () => {
    const host = { PATH: "/usr/bin", GH_TOKEN: "ambient", SystemRoot: "C:\\Windows" };
    const selected = { GIT_ASKPASS: "/tmp/selected-askpass", PAPERCLIP_GIT_TOKEN: "selected" };
    expect(buildRepositoryGitEnv(host, selected)).toEqual({
      PATH: "/usr/bin", SystemRoot: "C:\\Windows", ...selected, GIT_TERMINAL_PROMPT: "0",
    });
    expect(buildRepositoryGitEnv(host)).not.toHaveProperty("PAPERCLIP_GIT_TOKEN");
    expect(buildRepositoryGitEnv(host)).not.toHaveProperty("GH_TOKEN");
  });
});

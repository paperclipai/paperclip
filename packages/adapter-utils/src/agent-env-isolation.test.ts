import { execFile as execFileCallback } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  buildPosixAgentAmbientEnvSanitizer,
  isolateAgentShellStartupEnv,
  sanitizeAgentAmbientEnv,
  trustedAgentShellStartupEnvKeys,
  wrapPosixCommandWithAgentEnvIsolation,
} from "./agent-env-isolation.js";

const execFile = promisify(execFileCallback);

describe("agent ambient environment isolation", () => {
  /** covers: AC-1 (spec: SOL-20046 §Acceptance) */
  it("AC_1 removes every case variant of ambient LANGFUSE names", () => {
    expect(sanitizeAgentAmbientEnv({
      LANGFUSE_SECRET_KEY: "ambient-secret",
      Langfuse_Host: "ambient-host",
      SAFE_VALUE: "visible",
    })).toEqual({ SAFE_VALUE: "visible" });
  });

  /** covers: AC-2 (spec: SOL-20046 §Acceptance) */
  it("AC_2 preserves only explicit scoped LANGFUSE grants", async () => {
    const wrapped = wrapPosixCommandWithAgentEnvIsolation({
      shell: "sh",
      command: process.execPath,
      args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      explicitEnvKeys: ["LANGFUSE_PUBLIC_KEY"],
    });
    const { stdout } = await execFile(wrapped.command, wrapped.args, {
      env: {
        PATH: process.env.PATH,
        LANGFUSE_HOST: "ambient-host",
        LANGFUSE_PUBLIC_KEY: "scoped-public",
        LANGFUSE_SECRET_KEY: "ambient-secret",
        Langfuse_Host: "ambient-mixed-case",
      },
    });
    const childEnv = JSON.parse(stdout) as Record<string, string | undefined>;
    expect(Object.keys(childEnv).filter((key) => key.toUpperCase().startsWith("LANGFUSE_")))
      .toEqual(["LANGFUSE_PUBLIC_KEY"]);
    expect(childEnv.LANGFUSE_HOST).toBeUndefined();
    expect(childEnv.LANGFUSE_SECRET_KEY).toBeUndefined();
    expect(childEnv.LANGFUSE_PUBLIC_KEY).toBe("scoped-public");
  });

  /** covers: AC-3 (spec: SOL-20046 §Acceptance) */
  it("AC_3 emits a profile-safe prefix scrub before remote execution", () => {
    const sanitizer = buildPosixAgentAmbientEnvSanitizer();
    expect(sanitizer).toContain("grep -i -e '^LANGFUSE_'");
    expect(sanitizer).toContain('unset "$paperclip_agent_env_name"');
    expect(sanitizer).not.toContain("synthetic-secret");
  });

  /** covers: AC-1 (spec: SOL-22963 §Deliverable and acceptance) */
  it.each(["env", "sed", "grep"])(
    "AC_1 fails closed before the agent child when %s cannot execute",
    async (missingCommand) => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-env-scrub-failure-"));
      const markerPath = path.join(rootDir, "agent-child-started");
      const binDir = path.join(rootDir, "bin");
      const wrapped = wrapPosixCommandWithAgentEnvIsolation({
        shell: "sh",
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started")`],
      });

      try {
        await mkdir(binDir);
        for (const command of ["env", "sed", "grep"]) {
          if (command === missingCommand) continue;
          await symlink(`/usr/bin/${command}`, path.join(binDir, command));
        }

        const result = await execFile("/bin/sh", wrapped.args, {
          env: {
            PATH: binDir,
            LANGFUSE_SECRET_KEY: "synthetic-value-must-not-appear",
          },
        }).then(
          ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
          (error: NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }) => ({
            status: typeof error.code === "number" ? error.code : 1,
            stdout: error.stdout ?? "",
            stderr: error.stderr ?? "",
          }),
        );

        expect(result.status).not.toBe(0);
        await expect(access(markerPath)).rejects.toThrow();
        expect(`${result.stdout}${result.stderr}`).toContain("Agent environment isolation failed");
        expect(`${result.stdout}${result.stderr}`).not.toContain("synthetic-value-must-not-appear");
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    },
  );

  /** covers: AC-6 (spec: SOL-22963 §Deliverable and acceptance) */
  it("AC_6 removes denied non-identifier names at the Node launch boundary", () => {
    expect(sanitizeAgentAmbientEnv({
      "LANGFUSE_NON-IDENTIFIER": "synthetic-non-identifier",
      SAFE_VALUE: "visible",
    })).toEqual({ SAFE_VALUE: "visible" });
  });

  /** covers: AC-2 (spec: SOL-22963 §Deliverable and acceptance) */
  it("AC_2 blocks BASH_ENV reinjection in the final child shell", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-bash-env-reinjection-"));
    const bashEnvPath = path.join(rootDir, "bash-env");
    await writeFile(
      bashEnvPath,
      [
        "export LANGFUSE_HOST=synthetic-reinjected-host",
        "export LANGFUSE_SECRET_KEY=synthetic-reinjected-secret",
      ].join("\n"),
    );
    const wrapped = wrapPosixCommandWithAgentEnvIsolation({
      shell: "sh",
      command: "/bin/bash",
      args: [
        "--norc",
        "-c",
        `${process.execPath} -e 'process.stdout.write(JSON.stringify(process.env))'`,
      ],
      explicitEnvKeys: ["LANGFUSE_PUBLIC_KEY"],
    });

    try {
      const { stdout: positiveControlStdout } = await execFile(
        "/bin/bash",
        ["--norc", "-c", `${process.execPath} -e 'process.stdout.write(JSON.stringify(process.env))'`],
        {
          env: {
            PATH: process.env.PATH,
            BASH_ENV: bashEnvPath,
          },
        },
      );
      const positiveControlEnv = JSON.parse(positiveControlStdout) as Record<string, string | undefined>;
      expect(positiveControlEnv.LANGFUSE_SECRET_KEY).toBe("synthetic-reinjected-secret");

      const { stdout } = await execFile("/bin/sh", wrapped.args, {
        env: {
          PATH: process.env.PATH,
          BASH_ENV: bashEnvPath,
          LANGFUSE_HOST: "synthetic-ambient-host",
          LANGFUSE_PUBLIC_KEY: "synthetic-scoped-public",
          LANGFUSE_SECRET_KEY: "synthetic-ambient-secret",
        },
      });
      const childEnv = JSON.parse(stdout) as Record<string, string | undefined>;
      expect(childEnv.LANGFUSE_HOST).toBeUndefined();
      expect(childEnv.LANGFUSE_SECRET_KEY).toBeUndefined();
      expect(childEnv.LANGFUSE_PUBLIC_KEY).toBe("synthetic-scoped-public");
      expect(childEnv.BASH_ENV).toBeUndefined();
      await expect(readFile(bashEnvPath, "utf8")).resolves.toContain("synthetic-reinjected-host");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  /** covers: AC-2 (spec: SOL-22963 §Deliverable and acceptance) */
  it("AC_2 removes ambient startup carriers from a local workspace shell", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-local-shell-startup-"));
    const bashEnvPath = path.join(rootDir, "bash-env");
    await writeFile(bashEnvPath, "export LANGFUSE_SECRET_KEY=synthetic-local-reinjected-secret\n");

    try {
      const command = `${process.execPath} -e 'process.stdout.write(JSON.stringify(process.env))'`;
      const ambient = {
        PATH: process.env.PATH,
        BASH_ENV: bashEnvPath,
        ENV: path.join(rootDir, "sh-env"),
        LANGFUSE_PUBLIC_KEY: "synthetic-explicit-public",
      };
      const { stdout: positiveControlStdout } = await execFile(
        "/bin/bash",
        ["--norc", "-c", command],
        { env: ambient },
      );
      const positiveControlEnv = JSON.parse(positiveControlStdout) as Record<string, string | undefined>;
      expect(positiveControlEnv.LANGFUSE_SECRET_KEY).toBe("synthetic-local-reinjected-secret");

      const { stdout } = await execFile(
        "/bin/bash",
        ["--norc", "-c", command],
        { env: { ...sanitizeAgentAmbientEnv(ambient), LANGFUSE_PUBLIC_KEY: ambient.LANGFUSE_PUBLIC_KEY } },
      );
      const childEnv = JSON.parse(stdout) as Record<string, string | undefined>;
      expect(childEnv.LANGFUSE_SECRET_KEY).toBeUndefined();
      expect(childEnv.LANGFUSE_PUBLIC_KEY).toBe("synthetic-explicit-public");
      expect(childEnv.BASH_ENV).toBeUndefined();
      expect(childEnv.ENV).toBeUndefined();
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("preserves only the Paperclip-managed GitHub launcher BASH_ENV", () => {
    const managed = {
      PAPERCLIP_GITHUB_LAUNCHER_DIR: "/runtime/github-launchers",
      BASH_ENV: "/runtime/github-launchers/.bashrc",
    };
    expect(isolateAgentShellStartupEnv(managed).BASH_ENV).toBe("/runtime/github-launchers/.bashrc");
    expect(trustedAgentShellStartupEnvKeys(managed)).toEqual(["BASH_ENV"]);

    const untrusted = { ...managed, BASH_ENV: "/workspace/reinject.sh", ENV: "/workspace/env" };
    expect(isolateAgentShellStartupEnv(untrusted)).toMatchObject({ BASH_ENV: "", ENV: "" });
    expect(trustedAgentShellStartupEnvKeys(untrusted)).toEqual([]);
  });
});

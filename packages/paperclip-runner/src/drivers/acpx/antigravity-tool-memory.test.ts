import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAcpxRuntimeRoot, type AcpxRecoveryBinding } from "./recovery-identity.js";
import { prepareAcpxRuntimeSandbox } from "./runtime-sandbox.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeSandboxFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-tool-oom-")));
  tempRoots.push(root);
  const runtimeDirectory = join(root, "runtime");
  const workspacePath = join(root, "workspace");
  await mkdir(runtimeDirectory, { recursive: true });
  await mkdir(workspacePath, { recursive: true });
  const runtimeRoot = await resolveAcpxRuntimeRoot(runtimeDirectory, "session-ag-oom-test");
  const binding: AcpxRecoveryBinding = {
    normalizedSessionId: "session-ag-oom-test",
    workspacePath,
    workspaceDigest: "workspace-digest",
    runtimeRoot,
    commandDigest: "command-digest",
    profileDigest: "profile-digest",
    requestedModel: "gemini-4-neon-high",
    effectiveModel: "gemini-4-neon-high",
    permissionMode: "approve-all",
    profileSessionKey: "profile-session-key",
  };
  return { root, binding };
}

describe("Antigravity sandbox tool OOM preference", () => {
  it("configures Linux tool shells to prefer OOM kills over the Antigravity process", async () => {
    const { binding } = await makeSandboxFixture();
    const sandbox = await prepareAcpxRuntimeSandbox({
      binding,
      agent: "antigravity",
      environment: { PATH: "/usr/bin:/bin" },
      platform: "linux",
    });

    const bashEnvPath = sandbox.launchEnvironment.BASH_ENV;
    expect(bashEnvPath).toBe(join(sandbox.homeDirectory, ".paperclip-tool-oom.sh"));
    expect(sandbox.persistedEnvironment.BASH_ENV).toBeUndefined();

    for (const filePath of [
      bashEnvPath!,
      join(sandbox.homeDirectory, ".bashrc"),
      join(sandbox.homeDirectory, ".zshenv"),
    ]) {
      const content = await readFile(filePath, "utf8");
      expect(content).toContain("/proc/self/oom_score_adj");
      expect(content).toContain("1000");
      const info = await stat(filePath);
      expect(info.mode & 0o777).toBe(0o600);
    }

    // Running a real bash command with the sandbox launchEnvironment must
    // succeed cleanly without polluting stdout/stderr or altering exit status.
    const { stdout, stderr } = await execFileAsync(
      "/bin/bash",
      ["-c", "printf 'tool-ok'"],
      { env: sandbox.launchEnvironment, timeout: 10_000 },
    );
    expect(stdout).toBe("tool-ok");
    expect(stderr).toBe("");

    if (process.platform === "linux") {
      const parentScore = (await readFile("/proc/self/oom_score_adj", "utf8")).trim();
      const nonInteractive = await execFileAsync(
        "/bin/bash",
        ["-c", 'cat /proc/self/oom_score_adj; /bin/sh -c "cat /proc/self/oom_score_adj"'],
        { env: sandbox.launchEnvironment, timeout: 10_000 },
      );
      expect(nonInteractive.stdout.trim().split(/\s+/)).toEqual(["1000", "1000"]);
      expect(nonInteractive.stderr).toBe("");

      const interactive = await execFileAsync(
        "/bin/bash",
        ["-i", "-c", 'printf "OOM_SCORE=%s\\n" "$(cat /proc/self/oom_score_adj)"'],
        { env: sandbox.launchEnvironment, timeout: 10_000 },
      );
      expect(interactive.stdout).toContain("OOM_SCORE=1000");

      expect((await readFile("/proc/self/oom_score_adj", "utf8")).trim()).toBe(parentScore);
    }
  });

  it("does not overwrite existing shell startup files or run on non-Linux", async () => {
    const { binding } = await makeSandboxFixture();
    const darwinSandbox = await prepareAcpxRuntimeSandbox({
      binding,
      agent: "antigravity",
      environment: { PATH: "/usr/bin:/bin" },
      platform: "darwin",
    });
    expect(darwinSandbox.launchEnvironment.BASH_ENV).toBeUndefined();

    const customBashrc = "# operator bashrc\n";
    await writeFile(join(darwinSandbox.homeDirectory, ".bashrc"), customBashrc, { mode: 0o600 });

    const linuxSandbox = await prepareAcpxRuntimeSandbox({
      binding,
      agent: "antigravity",
      environment: { PATH: "/usr/bin:/bin" },
      platform: "linux",
    });
    expect(linuxSandbox.launchEnvironment.BASH_ENV).toBe(
      join(linuxSandbox.homeDirectory, ".paperclip-tool-oom.sh"),
    );
    expect(await readFile(join(linuxSandbox.homeDirectory, ".bashrc"), "utf8")).toBe(customBashrc);
  });

  it("does not alter non-Antigravity agents", async () => {
    const { binding } = await makeSandboxFixture();
    const sandbox = await prepareAcpxRuntimeSandbox({
      binding,
      agent: "claude",
      environment: { PATH: "/usr/bin:/bin" },
      platform: "linux",
    });
    expect(sandbox.launchEnvironment.BASH_ENV).toBeUndefined();
  });
});

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, link, lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { createRemoteNativeArtifactPreparation, prepareRemoteExternalRunnerArtifact } from "./native-session-executor.js";

type Request = Parameters<CommandManagedRuntimeRunner["execute"]>[0];
const roots: string[] = [];
const metadata = {
  schema: "paperclip-runner/runnerd-build-metadata/v1",
  binaryName: "paperclip-runnerd",
  packageName: "@paperclipai/paperclip-runner",
  binaryContractVersion: 2,
  durableSessionCapabilities: ["unlimited_runtime", "connection_lease_renewal"],
  prpTransportModes: ["dial_ws_loopback", "dial_wss", "listen_ws"],
};

async function fixture(input: {
  concurrent?: boolean;
  imageBinInPath?: boolean;
  workspaceName?: string;
  before?: (request: Request) => Promise<void>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "native-artifact-preparation-"));
  roots.push(root);
  const home = join(root, "home");
  const bin = join(home, ".local", "bin");
  const cwd = join(root, input.workspaceName ?? "workspace");
  await mkdir(bin, { recursive: true });
  await mkdir(cwd);
  const runnerSource = join(bin, "paperclip-runnerd");
  const codexSource = join(bin, "codex");
  const runnerScript = `#!/bin/sh\n[ "$1" = --build-metadata ] || exit 17\nprintf '%s\\n' '${JSON.stringify(metadata)}'\n`;
  await writeFile(runnerSource, runnerScript, { mode: 0o700 });
  await writeFile(codexSource, "#!/bin/sh\nprintf '%s\\n' 'codex-cli 0.160.0'\n", { mode: 0o700 });
  let active = 0;
  let maxActive = 0;
  const requests: Request[] = [];
  const runner: CommandManagedRuntimeRunner = {
    allowConcurrentSyncOperations: input.concurrent ?? true,
    async execute(request) {
      requests.push(request);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await input.before?.(request);
        return await new Promise((resolve, reject) => {
          const startedAt = new Date().toISOString();
          const child = execFile(request.command, request.args ?? [], {
            cwd: request.cwd ?? cwd,
            env: { HOME: home, PATH: [input.imageBinInPath === false ? "" : bin, process.env.PATH ?? "/usr/bin:/bin"].filter(Boolean).join(":") },
            timeout: 10_000,
          }, (error, stdout, stderr) => {
            if (error && typeof error.code !== "number") return reject(error);
            resolve({ exitCode: typeof error?.code === "number" ? error.code : 0,
              signal: error?.signal ?? null, pid: child.pid ?? null, startedAt,
              timedOut: error?.killed === true, stdout, stderr });
          });
          child.stdin?.end(request.stdin);
        });
      } finally {
        active--;
      }
    },
  };
  const runtimeRoot = join(cwd, ".paperclip-runtime");
  const runnerTarget = join(runtimeRoot, "bin", "paperclip-runnerd");
  const codexTarget = join(runtimeRoot, "bin", "codex");
  const options: Parameters<typeof createRemoteNativeArtifactPreparation>[0] = {
    target: { kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd: cwd, runner },
    runner,
    remoteBinary: runnerTarget,
    controllerRunnerBinary: runnerSource,
    remoteRuntimeRoot: runtimeRoot,
    remoteCodexBinary: codexTarget,
    targetPlatformArtifactVerified: true,
  };
  return { options, requests, runnerSource, runnerTarget, codexSource, codexTarget,
    runnerScript, active: () => active, maxActive: () => maxActive };
}

const discovers = (request: Request, name: string) => request.command === "sh"
  && request.args?.some(value => value.includes(`for candidate in /opt/paperclip-runner/bin/${name} `));

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("remote native artifact preparation", () => {
  it("negotiates package staging from the current binary and drops it after a downgrade", async () => {
    const f = await fixture();
    const artifacts = createRemoteNativeArtifactPreparation(f.options);
    await artifacts.verifyRemoteRunner("listen_ws", f.runnerSource);
    expect(artifacts.supportsSkillPackages()).toBe(false);
    await writeFile(f.runnerSource, f.runnerScript.replace(JSON.stringify(metadata),
      JSON.stringify({ ...metadata, runtimeSkillPackagesVersion: 1 })));
    await artifacts.verifyRemoteRunner("listen_ws", f.runnerSource);
    expect(artifacts.supportsSkillPackages()).toBe(true);
    await writeFile(f.runnerSource, f.runnerScript);
    await artifacts.verifyRemoteRunner("listen_ws", f.runnerSource);
    expect(artifacts.supportsSkillPackages()).toBe(false);
  });

  it("overlaps the default runner and harness while retaining both executable checks", async () => {
    const f = await fixture();
    await createRemoteNativeArtifactPreparation(f.options).prepare("listen_ws");
    expect(f.maxActive()).toBe(2);
    expect(f.active()).toBe(0);
    expect(await readFile(f.runnerTarget, "utf8")).toBe(f.runnerScript);
    expect(await readFile(f.runnerSource, "utf8")).toBe(f.runnerScript);
    expect(f.requests.filter(request => request.command === f.runnerTarget && request.args?.[0] === "--build-metadata")).toHaveLength(1);
    expect(f.requests.filter(request => request.command === f.codexTarget && request.args?.[0] === "--version")).toHaveLength(1);
    expect(f.requests.some(request => request.command === "npm")).toBe(false);
  });

  it("reads installed pack metadata in the existing final runner probe", async () => {
    const f = await fixture();
    const installation = { root: "/opt/paperclip-runner/provider-pack", manifest: { digest: "selected" }, immutable: true };
    await writeFile(f.runnerSource, `#!/bin/sh\n[ "$1" = --build-metadata ] || exit 17\nprintf '%s\\n' '${JSON.stringify({ ...metadata, providerPacks: [installation, { ...installation, root: "/unrequested" }] })}'\n`, { mode: 0o700 });
    const artifacts = createRemoteNativeArtifactPreparation({ ...f.options, providerPackRoots: [installation.root] });
    await artifacts.prepare("listen_ws");
    expect(artifacts.providerPackInventory()).toEqual([installation]);
    const probes = f.requests.filter(request => request.command === f.runnerTarget && request.args?.[0] === "--build-metadata");
    expect(probes).toHaveLength(1);
    expect(probes[0].args).toEqual(["--build-metadata", "--provider-pack-root", installation.root]);
    expect(f.requests.some(request => request.args?.includes("--version") && request.command.includes("provider-pack"))).toBe(false);
  });

  it("reattaches an older runner without the optional pack metadata argument", async () => {
    const f = await fixture();
    await writeFile(f.runnerSource, `#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = --build-metadata ] || exit 17\nprintf '%s\\n' '${JSON.stringify(metadata)}'\n`, { mode: 0o700 });
    const artifacts = createRemoteNativeArtifactPreparation({ ...f.options, providerPackRoots: ["/opt/paperclip-runner/provider-pack"] });
    await artifacts.verifyRemoteRunner("listen_ws", f.runnerSource, true);
    expect(artifacts.providerPackInventory()).toEqual([]);
    expect(f.requests.map(request => request.args)).toEqual([
      ["--build-metadata", "--provider-pack-root", "/opt/paperclip-runner/provider-pack"], ["--build-metadata"],
    ]);
  });

  it("keeps providers without concurrent sync support serial", async () => {
    const f = await fixture({ concurrent: false });
    await createRemoteNativeArtifactPreparation(f.options).prepare("listen_ws");
    expect(f.maxActive()).toBe(1);
  });

  it("keeps an explicit harness install after runner verification", async () => {
    const f = await fixture();
    await createRemoteNativeArtifactPreparation({ ...f.options, runnerRemoteCodexPath: f.codexSource }).prepare("listen_ws");
    expect(f.maxActive()).toBe(1);
    const verified = f.requests.findIndex(request => request.command === f.runnerTarget);
    const harness = f.requests.findIndex(request => request.command === f.codexTarget);
    expect(verified).toBeGreaterThan(-1);
    expect(harness).toBeGreaterThan(verified);
  });

  it("waits for an admitted harness operation before returning the runner failure", async () => {
    const failure = new Error("runner discovery unavailable");
    let releaseHarness!: () => void;
    const harnessGate = new Promise<void>(resolve => { releaseHarness = resolve; });
    let harnessStarted = false;
    const f = await fixture({ before: async request => {
      if (discovers(request, "paperclip-runnerd")) throw failure;
      if (discovers(request, "codex")) { harnessStarted = true; await harnessGate; }
    } });
    let rejected = false;
    const work = createRemoteNativeArtifactPreparation(f.options).prepare("listen_ws").catch(error => {
      rejected = true;
      return error;
    });
    try {
      await setImmediate();
      expect(harnessStarted).toBe(true);
      expect(rejected).toBe(false);
    } finally {
      releaseHarness();
      expect(await work).toBe(failure);
    }
    expect(f.active()).toBe(0);
    expect(f.requests.some(request => request.command === f.codexTarget)).toBe(true);
  });

  it("preserves the runner failure when both concurrent preparations fail", async () => {
    const runnerFailure = new Error("runner discovery unavailable");
    const harnessFailure = new Error("harness discovery unavailable");
    const f = await fixture({ before: async request => {
      if (discovers(request, "paperclip-runnerd")) throw runnerFailure;
      if (discovers(request, "codex")) throw harnessFailure;
    } });
    await expect(createRemoteNativeArtifactPreparation(f.options).prepare("listen_ws")).rejects.toBe(runnerFailure);
    expect(f.active()).toBe(0);
  });
});

async function externalFixture(input: Parameters<typeof fixture>[0] = {}) {
  const f = await fixture(input);
  const remoteBinary = join(f.options.target.remoteCwd, ".paperclip-runtime", "paperclip-runner", "bin", "paperclip-runnerd");
  const runnerBinary = join(dirname(f.options.target.remoteCwd), "controller-runnerd");
  const script = f.runnerScript.replace(JSON.stringify(metadata),
    JSON.stringify({ ...metadata, externalProviderCapabilities: ["grok_bot_mcp", "openai_dot_mcp", "claude_duet_mcp", "muse_external_v1"] }));
  const expectedDigest = `sha256:${createHash("sha256").update(script).digest("hex")}`;
  await writeFile(runnerBinary, script, { mode: 0o700 });
  await writeFile(f.runnerSource, script, { mode: 0o700 });
  const options: Parameters<typeof prepareRemoteExternalRunnerArtifact>[0] = {
    target: f.options.target, runner: f.options.runner, runnerBinary, remoteBinary,
    requiredMode: "listen_ws", requiredProvider: "grok_bot_mcp", expectedDigest,
    explicitRunnerBinary: true,
  };
  return { ...f, options, remoteBinary, script };
}

describe("remote external Runner artifact preparation", () => {
  it.each(["grok_bot_mcp", "openai_dot_mcp", "claude_duet_mcp", "muse_external_v1"] as const)(
    "keeps the exact retained runnerd for %s without uploading",
    async requiredProvider => {
      const f = await externalFixture({ workspaceName: "workspace with 'quotes' and $shell" });
      await rm(f.runnerSource);
      const bin = dirname(f.remoteBinary);
      await mkdir(bin, { recursive: true });
      await chmod(bin, 0o755);
      await writeFile(f.remoteBinary, f.script, { mode: 0o700 });
      const original = await lstat(f.remoteBinary);
      await prepareRemoteExternalRunnerArtifact({ ...f.options, requiredProvider });
      expect(f.requests.some(request => request.stdin)).toBe(false);
      expect(f.requests).toHaveLength(2);
      expect((await lstat(f.remoteBinary)).ino).toBe(original.ino);
    },
  );

  it("copies the exact image artifact outside PATH to the managed path without uploading or linking", async () => {
    const f = await externalFixture({ imageBinInPath: false });
    await prepareRemoteExternalRunnerArtifact(f.options);
    expect(f.requests.some(request => request.stdin)).toBe(false);
    expect(await readFile(f.remoteBinary, "utf8")).toBe(f.script);
    const installed = await lstat(f.remoteBinary);
    expect(installed.isSymbolicLink()).toBe(false);
    expect(installed.ino).not.toBe((await lstat(f.runnerSource)).ino);
    expect(installed.mode & 0o777).toBe(0o700);
  });

  it.each(["missing", "stale", "symlink", "hardlink", "mode"])("uploads when the sandbox artifact is %s", async state => {
    const f = await externalFixture();
    await mkdir(dirname(f.remoteBinary), { recursive: true });
    await rm(f.runnerSource);
    if (state === "stale") {
      await writeFile(f.remoteBinary, f.script.replace("exit 17", "exit 98"), { mode: 0o700 });
      await writeFile(f.runnerSource, f.script.replace("exit 17", "exit 99"), { mode: 0o700 });
    } else if (state === "symlink") {
      await symlink(f.options.runnerBinary, f.remoteBinary);
      await symlink(f.options.runnerBinary, f.runnerSource);
    } else if (state === "hardlink") {
      await link(f.options.runnerBinary, f.remoteBinary);
    } else if (state === "mode") {
      await writeFile(f.remoteBinary, f.script, { mode: 0o755 });
    }
    await prepareRemoteExternalRunnerArtifact(f.options);
    expect(f.requests.filter(request => request.stdin)).toHaveLength(1);
    expect(await readFile(f.remoteBinary, "utf8")).toBe(f.script);
    const uploaded = await lstat(f.remoteBinary);
    expect(uploaded.isFile()).toBe(true);
    expect(uploaded.nlink).toBe(1);
    expect(uploaded.mode & 0o777).toBe(0o700);
  });

  it("refuses to stage through a symlinked runtime directory", async () => {
    const f = await externalFixture();
    const outside = join(dirname(f.options.target.remoteCwd), "outside");
    await mkdir(outside);
    await symlink(outside, join(f.options.target.remoteCwd, ".paperclip-runtime"));
    await expect(prepareRemoteExternalRunnerArtifact(f.options)).rejects.toThrow("runner_remote_artifact_directory_unsafe");
    expect(f.requests.some(request => request.stdin)).toBe(false);
    await expect(lstat(join(outside, "paperclip-runner"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([0o720, 0o702])("refuses a managed directory writable by other users (%s)", async mode => {
    const f = await externalFixture();
    const runtime = dirname(f.remoteBinary);
    await mkdir(runtime, { recursive: true });
    await chmod(runtime, mode);
    await writeFile(f.remoteBinary, f.script, { mode: 0o700 });
    await expect(prepareRemoteExternalRunnerArtifact(f.options)).rejects.toThrow("runner_remote_artifact_directory_unsafe");
    expect(f.requests.some(request => request.stdin)).toBe(false);
  });

  it.each(["malformed", "timed out", "unavailable"])("uploads for a %s reuse probe", async state => {
    const f = await externalFixture();
    const original = f.options.runner.execute;
    const runner = {
      ...f.options.runner,
      async execute(request: Request) {
        if (request.command !== "node") return original(request);
        if (state === "unavailable") throw new Error("Node unavailable");
        return { exitCode: 0, timedOut: state === "timed out", signal: null,
          pid: null, startedAt: new Date().toISOString(), stdout: state === "malformed" ? "garbage" : "retained", stderr: "" };
      },
    };
    await prepareRemoteExternalRunnerArtifact({ ...f.options, runner });
    expect(f.requests.filter(request => request.stdin)).toHaveLength(1);
  });

  it("checks provider metadata and the final digest after reuse", async () => {
    const f = await externalFixture();
    const oldScript = f.runnerScript;
    await writeFile(f.runnerSource, oldScript, { mode: 0o700 });
    await writeFile(f.options.runnerBinary, oldScript, { mode: 0o700 });
    const expectedDigest = `sha256:${createHash("sha256").update(oldScript).digest("hex")}`;
    await expect(prepareRemoteExternalRunnerArtifact({ ...f.options, expectedDigest }))
      .rejects.toThrow("runner_remote_dot_capability_missing");
    expect(f.requests.some(request => request.stdin)).toBe(false);

    const changingScript = `${f.script}printf '%s\\n' 'changed after metadata' > "$0"\n`;
    await writeFile(f.runnerSource, changingScript);
    await writeFile(f.options.runnerBinary, changingScript);
    const changingDigest = `sha256:${createHash("sha256").update(changingScript).digest("hex")}`;
    await expect(prepareRemoteExternalRunnerArtifact({ ...f.options, expectedDigest: changingDigest })).rejects.toThrow("digest mismatch");
    expect(f.requests.some(request => request.stdin)).toBe(false);
  });

  it("rejects malformed metadata even when the final digest matches", async () => {
    const f = await externalFixture();
    const invalidScript = f.script.replace("printf '%s\\n'", "printf '%b\\n'")
      .replace("runnerd-build-metadata", "runnerd-\\000build-metadata");
    await writeFile(f.runnerSource, invalidScript);
    await writeFile(f.options.runnerBinary, invalidScript);
    const expectedDigest = `sha256:${createHash("sha256").update(invalidScript).digest("hex")}`;
    await expect(prepareRemoteExternalRunnerArtifact({ ...f.options, expectedDigest })).rejects.toThrow(SyntaxError);
  });

  it("rejects truncated metadata with its original digest footer", async () => {
    const f = await externalFixture();
    const runner = {
      ...f.options.runner,
      async execute(request: Request) {
        const result = await f.options.runner.execute(request);
        if (request.args?.[2] !== "paperclip-dot-artifact") return result;
        return { ...result, stdout: result.stdout.replace("\n\npaperclip-artifact-v1", "\npaperclip-artifact-v1") };
      },
    };
    await expect(prepareRemoteExternalRunnerArtifact({ ...f.options, runner })).rejects.toThrow("runner_remote_artifact_metadata_invalid");
  });

  it("keeps the existing SSH staging path when the image binary matches", async () => {
    const f = await externalFixture();
    const remoteCwd = f.options.target.remoteCwd;
    await prepareRemoteExternalRunnerArtifact({
      ...f.options,
      target: { kind: "remote", transport: "ssh", remoteCwd, spec: {
        host: "test.example", port: 22, username: "runner", remoteWorkspacePath: remoteCwd, remoteCwd,
        privateKey: null, knownHosts: null, strictHostKeyChecking: true,
      } },
    });
    expect(f.requests.filter(request => request.stdin)).toHaveLength(1);
    expect(f.requests.some(request => request.command === "node")).toBe(false);
  });

  it("does not install or upload over an adopted Runner", async () => {
    const f = await externalFixture();
    await prepareRemoteExternalRunnerArtifact({ ...f.options, recovery: "reattach_verified" });
    expect(f.requests).toEqual([]);
    await expect(prepareRemoteExternalRunnerArtifact({ ...f.options, recovery: "reattach_unverified" })).rejects.toBeDefined();
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.stdin).toBeUndefined();
    await expect(lstat(f.remoteBinary)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

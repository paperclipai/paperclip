import { stat } from "node:fs/promises";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { REMOTE_HOME_BIN_SUBDIRECTORY, REMOTE_IMAGE_BIN_DIRECTORY } from "./codex-model-fallback.js";

// Keep the launch path stable for restart recovery. Install a private copy of
// the image binary and hash that copy before it can become executable.
const REUSE_SANDBOX_RUNNER_ARTIFACT_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const [workspace, destination, expected, sizeArg] = process.argv.slice(1);
const size = Number(sizeArg);
const owner = process.getuid();
const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const candidate = stats => stats?.isFile() && stats.size === size && (stats.mode & 0o111) !== 0;

async function matches(file) {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size !== size) return false;
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ end: size, autoClose: false })) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    return bytes === size && "sha256:" + hash.digest("hex") === expected;
  } finally {
    await handle.close();
  }
}

if (!path.isAbsolute(workspace) || !/^sha256:[0-9a-f]{64}$/.test(expected)
  || !Number.isSafeInteger(size) || size < 1) process.exit(1);
const managed = [".paperclip-runtime", "paperclip-runner", "bin"];
if (destination !== path.join(workspace, ...managed, "paperclip-runnerd")) process.exit(1);

class UnsafeRuntimeDirectory extends Error {}

function assertTrustedDirectory(stats) {
  // Providers can provision these directories as root before the sandbox user runs.
  if (!stats?.isDirectory() || (stats.uid !== owner && stats.uid !== 0) || (stats.mode & 0o022) !== 0) {
    throw new UnsafeRuntimeDirectory();
  }
}

function managedDirectory(create) {
  let directory = fs.realpathSync(workspace);
  assertTrustedDirectory(lstat(directory));
  for (const component of managed) {
    directory = path.join(directory, component);
    const stats = lstat(directory);
    if (!stats && !create) return null;
    if (!stats) {
      try { fs.mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    assertTrustedDirectory(lstat(directory));
  }
  return directory;
}

async function reuse() {
  const directory = managedDirectory(false);
  const retained = directory && path.join(directory, "paperclip-runnerd");
  const stats = retained && lstat(retained);
  if (candidate(stats) && stats.uid === owner && stats.nlink === 1 && (stats.mode & 0o7777) === 0o700 && await matches(retained)) {
    return "retained";
  }

  const home = process.env.HOME ?? "";
  const locations = [
    ${JSON.stringify(REMOTE_IMAGE_BIN_DIRECTORY)},
    path.join(home, ${JSON.stringify(REMOTE_HOME_BIN_SUBDIRECTORY)}),
    "/usr/local/bin",
    ...(process.env.PATH ?? "").split(path.delimiter),
  ];
  for (const location of new Set(locations.filter(dir => path.isAbsolute(dir)))) {
    const source = path.join(location, "paperclip-runnerd");
    if (!candidate(lstat(source))) continue;
    const destinationDirectory = managedDirectory(true);
    const tempDirectory = fs.mkdtempSync(path.join(destinationDirectory, ".runnerd-install-"));
    try {
      const copy = path.join(tempDirectory, "paperclip-runnerd");
      fs.copyFileSync(source, copy, fs.constants.COPYFILE_EXCL);
      if (!await matches(copy)) continue;
      fs.chmodSync(copy, 0o700);
      fs.renameSync(copy, path.join(destinationDirectory, "paperclip-runnerd"));
      return "preinstalled";
    } finally {
      fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
  }
}

reuse().then(result => {
  if (result) process.stdout.write(result + "\\n");
  else process.exitCode = 1;
}).catch(error => {
  if (error instanceof UnsafeRuntimeDirectory) process.stdout.write("unsafe-directory\\n");
  else process.exitCode = 1;
});
`;

export async function reuseSandboxRunnerArtifact(input: {
  runner: CommandManagedRuntimeRunner;
  workspace: string;
  source: string;
  destination: string;
  expectedDigest: string;
}): Promise<"retained" | "preinstalled" | "unsafe-directory" | null> {
  try {
    const source = await stat(input.source);
    if (!source.isFile() || source.size < 1) return null;
    const probe = await input.runner.execute({
      command: "node",
      args: ["-e", REUSE_SANDBOX_RUNNER_ARTIFACT_SCRIPT, input.workspace, input.destination, input.expectedDigest, String(source.size)],
      cwd: input.workspace,
      bypassSession: true,
      timeoutMs: 10_000,
    });
    if (probe.exitCode !== 0 || probe.timedOut || probe.signal) return null;
    const result = probe.stdout.trim();
    return result === "retained" || result === "preinstalled" || result === "unsafe-directory" ? result : null;
  } catch {
    return null;
  }
}

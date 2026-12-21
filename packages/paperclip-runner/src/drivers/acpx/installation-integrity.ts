import { MAX_ACPX_RUNTIME_EXECUTABLE_BYTES, ACPX_PRIVATE_SNAPSHOT_ENV, createAcpxPrivateSnapshot, type AcpxPrivateSnapshot } from "./private-snapshot.js";
import { createNativeAcpxDistributionSnapshot, NATIVE_ACPX_BOOTSTRAP_NAME, readNativeAcpxDistributionEntries, type NativeAcpxDistributionInput } from "./native-distribution-integrity.js";
import { admitOpenFileOnTrustedLaunchRoot } from "./trusted-launch-root.js";
export type { NativeAcpxDistributionInput } from "./native-distribution-integrity.js";
import { createHash } from "node:crypto";
import { executableDigestCache, type ExecutableFileIdentity } from "../../executable-digest-cache.js";
import {
  spawn as spawnChildProcess,
  type ChildProcess,
  type SpawnOptionsWithoutStdio,
  type IOType,
} from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import {
  lstat,
  open,
  readFile,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import { fileURLToPath } from "node:url";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Readable, Writable } from "node:stream";

import { assertAcpxProfileReleased, resolveQualifiedAcpxProfile, type QualifiedAcpxProfile } from "./qualified-profiles.js";
import { resolveInstalledProviderAuthority } from "./installed-provider-authority.js";
import {
  VERIFIED_RUNTIME_EXECUTABLE_ENV,
  verifiedRuntimeExecutableHandoff,
} from "./verified-runtime-executable.js";

const MAX_PACKAGE_JSON_BYTES = 256 * 1024;
const MAX_AGENT_COMMAND_BYTES = 16 * 1024 * 1024;
const COMMAND_SOURCE_FD = 3;
const COMMAND_DIRECTORY_FD = 4;
const DEPENDENCY_ANCESTOR_FD_START = 5;
const MAX_DEPENDENCY_ANCESTORS = 64;
const PROVIDER_WATCHDOG_HANDSHAKE_TIMEOUT_MS = 2_000;
const PROVIDER_GUARDIAN_HANDSHAKE_TIMEOUT_MS = 5_000;
// Cover bounded runtime close and TERM/KILL verification without allowing a
// surviving provider to hold the entire cleanup result indefinitely.
const NATIVE_SNAPSHOT_EXIT_TIMEOUT_MS = 10_000;
const VERIFIED_PROVIDER_RUNTIME_TARGET_ENV =
  "PAPERCLIP_ACPX_VERIFIED_PROVIDER_RUNTIME_TARGET";

const QUALIFIED_CLAUDE_LINUX_X64_RUNTIME = Object.freeze({
  runtimePackageName: "@anthropic-ai/claude-agent-sdk",
  runtimePackageVersion: "0.3.328",
  packageName: "@anthropic-ai/claude-agent-sdk-linux-x64",
  packageVersion: "0.3.328",
  dependencyDeclaration: "0.3.328",
  relativeExecutable: "claude",
  executableDigest:
    "sha256:a982d38030b97e750848add2cbb2df6d9a70d5544a22ca9b216a349ba25865e8",
  environmentVariable: "CLAUDE_CODE_EXECUTABLE",
});

const QUALIFIED_CLAUDE_LINUX_ARM64_RUNTIME = Object.freeze({
  ...QUALIFIED_CLAUDE_LINUX_X64_RUNTIME,
  packageName: "@anthropic-ai/claude-agent-sdk-linux-arm64",
  executableDigest: "sha256:307f8bada27b37db7553fac75e86004e3dbff5a931ffc611b54fe710ce1eb521",
});

const QUALIFIED_CLAUDE_DARWIN_RUNTIMES = {
  arm64: Object.freeze({
    ...QUALIFIED_CLAUDE_LINUX_X64_RUNTIME,
    packageName: "@anthropic-ai/claude-agent-sdk-darwin-arm64",
    executableDigest: "sha256:e85547190ef8cd983033ba61b17194045a6fea00035da349efeabed86badacc9",
  }),
  x64: Object.freeze({
    ...QUALIFIED_CLAUDE_LINUX_X64_RUNTIME,
    packageName: "@anthropic-ai/claude-agent-sdk-darwin-x64",
    executableDigest: "sha256:bf40a5555c01e6afe6c028fbe0782f93580f4f0835fd5d13022e039ec76507e1",
  }),
};

const QUALIFIED_CODEX_LINUX_X64_RUNTIME = Object.freeze({
  runtimePackageName: "@openai/codex",
  runtimePackageVersion: "0.177.4",
  packageName: "@openai/codex-linux-x64",
  packageVersion: "0.177.4-linux-x64",
  dependencyDeclaration: "npm:@openai/codex@0.177.4-linux-x64",
  relativeExecutable: "vendor/x86_64-unknown-linux-musl/bin/codex",
  executableDigest:
    "sha256:3a06dba71debee8e224a2456767df20081b94478eae5341af05a8ba5f132885f",
  environmentVariable: "CODEX_PATH",
});

// Claude's ACP server is not a self-contained bundle: its entrypoint imports
// these three packages directly from pnpm's real store paths. Keep that exact
// package graph version-bound and descriptor-pinned instead of granting the
// provider ambient access to the workspace's complete node_modules ancestry.
const QUALIFIED_CLAUDE_PROVIDER_DEPENDENCIES = Object.freeze([
  Object.freeze({
    packageName: "@agentclientprotocol/sdk",
    packageVersion: "1.4.0",
    dependencyDeclaration: "1.4.0",
  }),
  Object.freeze({
    packageName: "@anthropic-ai/claude-agent-sdk",
    packageVersion: "0.3.328",
    // The package's own package.json still declares 0.3.257 — 0.3.328 is
    // only what pnpm resolves, forced by the
    // "claude-agent-acp@0.73.0>@anthropic-ai/claude-agent-sdk" override in
    // the workspace root. This field binds the declared string, not the
    // resolved one; packageVersion above binds the resolved install.
    dependencyDeclaration: "0.3.257",
  }),
  Object.freeze({
    packageName: "zod",
    packageVersion: "4.6.7",
    dependencyDeclaration: "^4.0.0",
  }),
]);

const PROVIDER_LIFETIME_WATCHDOG_SOURCE = `
const fs = require("node:fs");
let reaped = false;
const reap = () => {
  if (reaped) return;
  reaped = true;
  try {
    // Resolve the watchdog's current group at signal-delivery time. The live
    // watchdog itself pins that identity until this atomic reap.
    process.kill(0, "SIGKILL");
  } catch {
    try {
      process.kill(process.pid, "SIGKILL");
    } catch {
      process.exit(1);
    }
  }
};
const owner = fs.createReadStream("", { fd: 3, autoClose: false });
owner.once("end", reap);
owner.once("error", reap);
owner.resume();
try {
  fs.writeSync(4, "armed\\n");
} catch {
  reap();
}
`;

export const PROVIDER_LIFETIME_GUARDIAN_SOURCE = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const WATCHDOG_SOURCE = ${JSON.stringify(PROVIDER_LIFETIME_WATCHDOG_SOURCE)};
const runtimeExecutable = process.env.${VERIFIED_RUNTIME_EXECUTABLE_ENV} || process.execPath;
const dependencyAncestorCount = Number.parseInt(process.argv[4], 10);
const providerRuntimeExecutableCount = Number.parseInt(process.argv[8], 10);
if (!Number.isSafeInteger(dependencyAncestorCount) || dependencyAncestorCount < 0 || dependencyAncestorCount > ${MAX_DEPENDENCY_ANCESTORS}) throw new Error("ACPX provider dependency ancestry is invalid");
if (providerRuntimeExecutableCount !== 0 && providerRuntimeExecutableCount !== 1) throw new Error("ACPX provider runtime executable count is invalid");
const PROVIDER_RUNTIME_EXECUTABLE_FD = ${DEPENDENCY_ANCESTOR_FD_START} + dependencyAncestorCount;
const OWNER_FD = PROVIDER_RUNTIME_EXECUTABLE_FD + providerRuntimeExecutableCount;
const OWNERSHIP_FD = OWNER_FD + 1;
const PROVIDER_EXIT_FD = OWNERSHIP_FD + 1;
const CREDENTIAL_FENCE_FD_START = PROVIDER_EXIT_FD + 1;
const VERIFIED_RUNTIME_FD = CREDENTIAL_FENCE_FD_START + 2;
const dependencyAncestorFds = Array.from({ length: dependencyAncestorCount }, (_, index) => ${DEPENDENCY_ANCESTOR_FD_START} + index);
const runtimeDescriptorMatch = /^\\/proc\\/self\\/fd\\/([0-9]+)$/.exec(runtimeExecutable);
const runtimeDescriptorFd = runtimeDescriptorMatch === null ? null : Number.parseInt(runtimeDescriptorMatch[1], 10);
if (runtimeDescriptorFd !== null && runtimeDescriptorFd !== VERIFIED_RUNTIME_FD) throw new Error("ACPX verified runtime descriptor is misplaced");
if (runtimeDescriptorFd !== null) fs.fstatSync(runtimeDescriptorFd);
let provider;
let watchdog;
let reaped = false;
let shutdownStarted = false;
const reap = () => {
  if (reaped) return;
  reaped = true;
  // This sentinel is the provider group's leader. It remains alive until this
  // one atomic signal, pinning the numeric group identity against PID reuse.
  process.kill(-process.pid, "SIGKILL");
};
const owner = fs.createReadStream("", { fd: OWNER_FD, autoClose: false });
owner.once("end", reap);
owner.once("error", reap);
owner.resume();
// Fail before provider code exists unless both inherited quorum fences are live.
fs.fstatSync(CREDENTIAL_FENCE_FD_START);
fs.fstatSync(CREDENTIAL_FENCE_FD_START + 1);
const shutdown = () => {
  if (shutdownStarted || reaped) return;
  shutdownStarted = true;
  try {
    provider?.kill("SIGTERM");
  } catch {
    reap();
    return;
  }
  setTimeout(reap, 1_000);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGHUP", shutdown);
const startProvider = () => {
  if (provider || reaped || shutdownStarted) return;
  try {
    provider = spawn(
      runtimeExecutable,
      ["--eval", process.argv[1], ...process.argv.slice(2)],
      {
        cwd: process.cwd(),
        detached: false,
        env: process.env,
        shell: false,
        // The provider observes this guardian-owned pipe directly. Kernel EOF
        // therefore revokes it even when SIGKILL/OOM prevents our JS reap path.
        // It also inherits both quorum fences until that self-reap completes.
        stdio: [0, 1, 2, ${COMMAND_SOURCE_FD}, ${COMMAND_DIRECTORY_FD}, ...dependencyAncestorFds, ...(providerRuntimeExecutableCount === 1 ? [PROVIDER_RUNTIME_EXECUTABLE_FD] : []), "pipe", PROVIDER_EXIT_FD, CREDENTIAL_FENCE_FD_START, CREDENTIAL_FENCE_FD_START + 1, ...(runtimeDescriptorFd === null ? [] : ["ignore", runtimeDescriptorFd])],
        windowsHide: true,
      },
    );
    provider.once("error", reap);
    provider.once("exit", reap);
    provider.once("spawn", () => {
      try {
        if (reaped || shutdownStarted) {
          reap();
          return;
        }
        // The provider now owns the only child-side copy. Parent-side EOF is an
        // independent kernel observation of provider exit even if this guardian
        // is killed before it can reap the group.
        fs.closeSync(PROVIDER_EXIT_FD);
        fs.writeSync(OWNERSHIP_FD, "owned\\n");
      } catch {
        reap();
      }
    });
  } catch {
    reap();
  }
};
try {
  // A credential-free peer in this same process group reaps the group through
  // its live identity if this guardian is killed before it can run its reap.
  // Its private owner pipe reaches kernel EOF on guardian death even while the
  // provider is stopped and unable to process its own guardian-loss callback.
  const watchdogStdio = ["ignore", "ignore", "ignore", "pipe", "pipe"];
  if (runtimeDescriptorFd !== null) {
    while (watchdogStdio.length < runtimeDescriptorFd) watchdogStdio.push("ignore");
    watchdogStdio.push(runtimeDescriptorFd);
  }
  watchdog = spawn(runtimeExecutable, ["--eval", WATCHDOG_SOURCE], {
    cwd: process.cwd(),
    detached: false,
    env: {},
    shell: false,
    stdio: watchdogStdio,
    windowsHide: true,
  });
  const watchdogOwnerPipe = watchdog.stdio[3];
  const watchdogReady = watchdog.stdio[4];
  if (watchdogOwnerPipe == null) throw new Error("ACPX provider lifetime watchdog omitted its owner pipe");
  if (watchdogReady == null) throw new Error("ACPX provider lifetime watchdog omitted its readiness pipe");
  watchdogOwnerPipe.once("error", reap);
  watchdog.once("error", reap);
  watchdog.once("exit", reap);
  let watchdogOutput = "";
  let watchdogArmed = false;
  const watchdogReadyTimeout = setTimeout(reap, ${PROVIDER_WATCHDOG_HANDSHAKE_TIMEOUT_MS});
  watchdogReadyTimeout.unref();
  const rejectUnarmedWatchdog = () => {
    if (!watchdogArmed) reap();
  };
  watchdogReady.once("error", rejectUnarmedWatchdog);
  watchdogReady.once("close", rejectUnarmedWatchdog);
  watchdogReady.on("data", (chunk) => {
    watchdogOutput += chunk.toString();
    if (watchdogOutput.length > 64) {
      reap();
      return;
    }
    if (!watchdogOutput.includes("armed\\n")) return;
    watchdogArmed = true;
    clearTimeout(watchdogReadyTimeout);
    watchdogReady.removeAllListeners("data");
    startProvider();
  });
} catch {
  reap();
}
`;

const providerGuardianOwnership = new WeakMap<ChildProcess, Promise<void>>();
const providerExitProof = new WeakMap<ChildProcess, Promise<void>>();

export type AcpxPackageJsonResolver = (
  packageName: string,
  issuerPackageJsonPath?: string,
) => string;

const rootedPackageResolvers = new WeakMap<AcpxPackageJsonResolver, {
  root: string;
  manifest: string;
}>();

export function createAcpxPackageJsonResolver(
  providerPackageRoot: string | undefined,
  providerPackageManifest?: string,
): AcpxPackageJsonResolver {
  const root = providerPackageRoot?.trim();
  if (
    !root ||
    !isAbsolute(root) ||
    root.includes("\0") ||
    resolve(root) !== root
  ) {
    throw new Error(
      "ACPX provider package root must be an explicit normalized absolute path",
    );
  }
  const manifest = (
    providerPackageManifest ?? resolve(root, "package.json")
  ).trim();
  if (
    !manifest ||
    !isAbsolute(manifest) ||
    manifest.includes("\0") ||
    resolve(manifest) !== manifest
  ) {
    throw new Error(
      "ACPX provider package manifest must be an explicit normalized absolute path",
    );
  }
  const canonicalRoot = realpathSync(root);
  const canonicalManifest = realpathSync(manifest);
  if (!pathIsInside(canonicalRoot, canonicalManifest)) {
    throw new Error(
      "ACPX provider package manifest resolves outside the selected provider root",
    );
  }
  const canonicalNodeModules = realpathSync(
    resolve(canonicalRoot, "node_modules"),
  );
  if (!pathIsInside(canonicalRoot, canonicalNodeModules)) {
    throw new Error(
      "ACPX provider node_modules resolves outside the selected provider root",
    );
  }
  const resolver: AcpxPackageJsonResolver = (packageName, issuerPackageJsonPath) => {
    const canonicalIssuer =
      issuerPackageJsonPath === undefined
        ? canonicalManifest
        : realpathSync(issuerPackageJsonPath);
    if (!pathIsInside(canonicalRoot, canonicalIssuer)) {
      throw new Error(
        `ACPX provider package issuer for ${packageName} resolves outside the selected provider root`,
      );
    }
    const packageJsonPath = realpathSync(
      resolvePackageJsonFromIssuer(packageName, canonicalIssuer),
    );
    if (!pathIsInside(canonicalNodeModules, packageJsonPath)
      && !isDeclaredHoistedProviderPlatform(canonicalRoot, canonicalManifest, canonicalIssuer, packageName, packageJsonPath)) {
      throw new Error(
        `ACPX provider package ${packageName} resolves outside the selected provider root`,
      );
    }
    return packageJsonPath;
  };
  rootedPackageResolvers.set(resolver, { root: canonicalRoot, manifest: canonicalManifest });
  return resolver;
}

function hasPublishedProviderPlatformDeclaration(
  resolver: AcpxPackageJsonResolver,
  runtimeManifest: string,
  qualified: { runtimePackageName: string; runtimePackageVersion: string; packageName: string; dependencyDeclaration: string },
): boolean {
  const authority = rootedPackageResolvers.get(resolver);
  if (!authority || !pathIsInside(authority.root, runtimeManifest)) return false;
  const selected = readResolverPackageJson(authority.manifest);
  const runtime = readResolverPackageJson(runtimeManifest);
  const declarations = selected.optionalDependencies as Record<string, unknown> | undefined;
  return selected.name === "@paperclipai/server"
    && runtime.name === qualified.runtimePackageName
    && runtime.version === qualified.runtimePackageVersion
    && runtime.optionalDependencies === undefined
    && declarations?.[qualified.packageName] === qualified.dependencyDeclaration;
}

// npm installs an optional platform alias outside a bundled server graph.
// Admit only the qualified executable package through its declared npm slot;
// all executable bytes still pass the existing digest/no-follow admission.
function isDeclaredHoistedProviderPlatform(root: string, manifest: string, issuer: string, packageName: string, packageJsonPath: string): boolean {
  const platformQualification = [
    { qualified: QUALIFIED_CODEX_LINUX_X64_RUNTIME, os: "linux", cpu: "x64", alias: true },
    { qualified: QUALIFIED_CLAUDE_LINUX_X64_RUNTIME, os: "linux", cpu: "x64", alias: false },
    { qualified: QUALIFIED_CLAUDE_LINUX_ARM64_RUNTIME, os: "linux", cpu: "arm64", alias: false },
    { qualified: QUALIFIED_CLAUDE_DARWIN_RUNTIMES.arm64, os: "darwin", cpu: "arm64", alias: false },
    { qualified: QUALIFIED_CLAUDE_DARWIN_RUNTIMES.x64, os: "darwin", cpu: "x64", alias: false },
  ].find(value => value.qualified.packageName === packageName);
  if (!platformQualification || issuer === manifest) return false;
  const { qualified, os, cpu, alias } = platformQualification;
  try {
    const selected = readResolverPackageJson(manifest);
    const runtime = readResolverPackageJson(issuer);
    const optional = (value: Record<string, unknown>) => value.optionalDependencies as Record<string, unknown> | undefined;
    if (selected.name !== "@paperclipai/server" || runtime.name !== qualified.runtimePackageName
      || runtime.version !== qualified.runtimePackageVersion
      || optional(selected)?.[packageName] !== qualified.dependencyDeclaration
      || (runtime.optionalDependencies !== undefined && optional(runtime)?.[packageName] !== qualified.dependencyDeclaration)) return false;
    if (realpathSync(resolvePackageJsonFromIssuer(packageName, manifest)) !== packageJsonPath) return false;
    const declaredSlot = (createRequire(manifest).resolve.paths(packageName) ?? []).some((directory) => {
      if (!pathIsInside(dirname(directory), root)) return false;
      try {
        return realpathSync(directory) === directory
          && pathIsInside(directory, packageJsonPath)
          && realpathSync(resolve(directory, packageName, "package.json")) === packageJsonPath
          && realpathSync(resolve(directory, packageName)) === resolve(directory, packageName);
      } catch { return false; }
    });
    if (!declaredSlot) return false;
    const platform = readResolverPackageJson(packageJsonPath);
    return (platform.name === qualified.packageName || (alias && platform.name === qualified.runtimePackageName))
      && platform.version === qualified.packageVersion
      && Array.isArray(platform.os) && platform.os.includes(os)
      && Array.isArray(platform.cpu) && platform.cpu.includes(cpu);
  } catch { return false; }
}

function readResolverPackageJson(path: string): Record<string, unknown> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > BigInt(MAX_PACKAGE_JSON_BYTES)) throw new Error("Invalid provider package manifest");
    const bytes = readFileSync(fd), after = fstatSync(fd, { bigint: true });
    if (bytes.length !== Number(before.size) || !sameIdentity(fileIdentity(before), fileIdentity(after))) throw new Error("Provider package manifest changed during resolution");
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid provider package metadata");
    return value as Record<string, unknown>;
  } finally { closeSync(fd); }
}

function resolvePackageJsonFromIssuer(
  packageName: string,
  issuerPackageJsonPath: string,
): string {
  const issuerRequire = createRequire(issuerPackageJsonPath);
  try {
    return issuerRequire.resolve(`${packageName}/package.json`);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ERR_PACKAGE_PATH_NOT_EXPORTED"
    )
      throw error;
  }

  const packageSegments = packageName.split("/");
  if (
    packageSegments.length < 1 ||
    packageSegments.length > 2 ||
    packageSegments.some((segment) => segment.length === 0)
  ) {
    throw new Error(`ACPX provider package name is invalid: ${packageName}`);
  }
  let directory = dirname(realpathSync(issuerRequire.resolve(packageName)));
  for (let count = 0; count < MAX_DEPENDENCY_ANCESTORS; count += 1) {
    const matchesPackage =
      basename(directory) === packageSegments.at(-1) &&
      (packageSegments.length === 1 ||
        basename(dirname(directory)) === packageSegments[0]);
    if (matchesPackage) return resolve(directory, "package.json");
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(
    `ACPX provider package manifest could not be located for ${packageName}`,
  );
}

function pathIsInside(root: string, candidate: string): boolean {
  const candidateRelativePath = relative(root, candidate);
  return (
    candidateRelativePath !== "" &&
    candidateRelativePath !== ".." &&
    !candidateRelativePath.startsWith(`..${sep}`) &&
    !isAbsolute(candidateRelativePath)
  );
}

export interface VerifiedAcpxInstallation {
  readonly commandDigest: string;
  readonly agentServerPackageJsonPath: string | null;
  readonly agentRuntimePackageJsonPath: string | null;
  openCommand(options?: { signal?: AbortSignal }): Promise<VerifiedAcpxCommandLease>;
}

/**
 * Native candidate distribution primitive. This verifies bytes and lifetime
 * ownership; it does not qualify or enable a provider profile. The caller must
 * source every expected value from its trusted, versioned profile declaration.
 */
export async function verifyNativeAcpxInstallation(
  input: NativeAcpxDistributionInput,
  options?: { resolveExtraArguments?: () => readonly string[] },
): Promise<VerifiedAcpxInstallation> {
  const declaration: NativeAcpxDistributionInput = Object.freeze({
    ...input, fixedArguments: Object.freeze([...input.fixedArguments]),
  });
  const entries = await readNativeAcpxDistributionEntries(declaration);
  return Object.freeze({
    commandDigest: `sha256:${declaration.expectedClosureSha256}`,
    agentServerPackageJsonPath: declaration.manifestPath,
    agentRuntimePackageJsonPath: null,
    async openCommand(open?: { signal?: AbortSignal }): Promise<VerifiedAcpxCommandLease> {
      const extraArgs = options?.resolveExtraArguments ? options.resolveExtraArguments() : [];
      if (!Array.isArray(extraArgs) || extraArgs.length > 64 || extraArgs.some(arg => typeof arg !== "string" || arg.length > 16_384 || arg.includes("\0"))) {
        throw new Error("Native ACPX launch arguments are invalid");
      }
      const effectiveDeclaration = extraArgs.length > 0
        ? Object.freeze({ ...declaration, fixedArguments: Object.freeze([...declaration.fixedArguments, ...extraArgs]) })
        : declaration;
      const native = await createNativeAcpxDistributionSnapshot(effectiveDeclaration, entries, open?.signal);
      const lease = commandLease(
        native.snapshot.roots[0]!, NATIVE_ACPX_BOOTSTRAP_NAME, "commonjs",
        native.bootstrap, native.commandDirectory, [], 0, "commonjs", [],
        null, null, native.snapshot,
      );
      return {
        spawn(args = [], options = {}, lifetime, sandbox) {
          if (args.length !== 0) throw new Error("Native ACPX distribution accepts only its fixed profile arguments");
          return lease.spawn([], { ...options, env: {
            ...(options.env ?? process.env),
            PAPERCLIP_ACPX_NATIVE_GUARDED: lifetime === undefined ? "0" : "1",
          } }, lifetime, sandbox);
        },
        close: () => lease.close(),
      };
    },
  });
}

export interface VerifiedAcpxCommandLease {
  /**
   * Launch with a Linux descriptor-backed entry identity. Callers must not
   * admit a provider that requires its mutable installation pathname; that
   * compatibility belongs to the later provider-specific adapter gate.
   */
  spawn(
    args?: readonly string[],
    options?: SpawnOptionsWithoutStdio,
    lifetime?: VerifiedAcpxProviderLifetime,
    sandbox?: VerifiedAcpxSandboxLaunch,
  ): ChildProcess;
  close(): Promise<void>;
}

export interface VerifiedAcpxSandboxLaunch {
  command: string;
  /** The runtime to start inside the sandbox; sourceFd is set when the verified runtime is a descriptor. */
  runtime(executable: string, sourceFd: number | null): string;
  args(fdCount: number, readablePaths: readonly string[], runtimeExecutable: string): string[];
}

export interface VerifiedAcpxProviderLifetime {
  /** Two listening sockets that fence the canonical Codex credential home. */
  credentialFenceFds: readonly [number, number];
  /** Validate the guardian before provider admission can succeed. */
  activateCredentialFenceOwner(pid: number): Promise<void>;
}

/** Fail closed where verified provider-group ownership cannot be guaranteed. */
export function assertVerifiedAcpxProviderPlatform(
  platform: NodeJS.Platform,
): void {
  if (platform === "win32") {
    throw new Error(
      "The production ACPX runtime is unavailable on Windows because verified provider launch requires atomic no-follow file opening",
    );
  }
}

/** Reap only the group the live provider belongs to at signal-delivery time. */
export function reapCurrentProviderProcessGroup(
  kill: (pid: number, signal: NodeJS.Signals) => unknown,
  currentPid: number,
  exit: (code: number) => unknown,
): void {
  try {
    // POSIX pid zero names the caller's current process group. Unlike a saved
    // guardian PGID, the kernel resolves this ownership at the instant of the
    // signal, so a dead guardian's recycled identifier can never be targeted.
    kill(0, "SIGKILL");
  } catch {
    try {
      // The caller's own live PID cannot be recycled out from under it. This
      // fallback still revokes the provider if whole-group signaling fails.
      kill(currentPid, "SIGKILL");
    } catch {
      exit(1);
    }
  }
}

/** Wait until the verified wrapper has armed owner-death and credential fencing. */
export async function awaitVerifiedAcpxProviderOwnership(
  child: ChildProcess,
): Promise<void> {
  await (providerGuardianOwnership.get(child) ?? Promise.resolve());
}

/** Wait for kernel EOF on the descriptor held only by the provider process. */
export async function awaitVerifiedAcpxProviderExit(
  child: ChildProcess,
): Promise<void> {
  const exitProof = providerExitProof.get(child);
  if (!exitProof) {
    throw new Error("ACPX provider exit proof is unavailable");
  }
  await exitProof;
}

type VerifiedAcpxCommandIdentity = ExecutableFileIdentity;

interface VerifiedAcpxRuntimeExecutable {
  path: string;
  digest: string;
  identity: VerifiedAcpxCommandIdentity;
  environmentVariable: "CLAUDE_CODE_EXECUTABLE" | "CODEX_PATH" | "PAPERCLIP_GROK_VERIFIED_EXECUTABLE";
}

interface AcpxPackageMetadata {
  version?: string;
  bin?: unknown;
  type?: unknown;
  dependencies?: unknown;
  optionalDependencies?: unknown;
}

interface VerifiedAcpxDirectoryIdentity {
  device: string;
  inode: string;
}

interface VerifiedAcpxDependencyAncestor {
  path: string;
  identity: VerifiedAcpxDirectoryIdentity;
}

type AcpxCommandFormat = "commonjs" | "module";

const COMMONJS_SNAPSHOT_BOOTSTRAP = snapshotBootstrap("commonjs");
const MODULE_SNAPSHOT_BOOTSTRAP = snapshotBootstrap("module");
const GUARDED_COMMONJS_SNAPSHOT_BOOTSTRAP = snapshotBootstrap("commonjs", true);
const GUARDED_MODULE_SNAPSHOT_BOOTSTRAP = snapshotBootstrap("module", true);

/** Resolve and verify every installed artifact bound by a qualified profile. */
export async function verifyQualifiedAcpxInstallation(
  profile: QualifiedAcpxProfile,
  resolvePackageJson: AcpxPackageJsonResolver = defaultPackageJsonResolver,
): Promise<VerifiedAcpxInstallation> {
  assertAcpxProfileReleased(profile.agent);
  // Keep the selected package authority available when its bundled provider
  // wrapper delegates platform installation to the published server manifest.
  if ((profile.agent === "codex" || profile.agent === "claude") && resolvePackageJson === defaultPackageJsonResolver) {
    const boundRoot = process.env.PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT;
    const authority = boundRoot === undefined ? resolveInstalledProviderAuthority(import.meta.url) : {
      root: boundRoot,
      manifest: process.env.PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST,
    };
    if (authority) resolvePackageJson = createAcpxPackageJsonResolver(authority.root, authority.manifest);
  }
  const builtin = profile.agent === "grok";
  if (builtin && (profile.agentServerPackage !== "builtin:grok-acp" || profile.agentServerVersion !== "1" || profile.agentRuntimePackage !== "native:grok" || profile.agentRuntimeVersion !== "1.0.13")) {
    throw new Error("Grok builtin profile identity mismatch");
  }
  let serverPackageJsonPath: string | null = null;
  if (!builtin) {
    try {
      serverPackageJsonPath = await realpath(resolvePackageJson(profile.agentServerPackage));
    } catch (error) {
      if ((profile.agent === "claude" || profile.agent === "codex") &&
          error instanceof Error && "code" in error &&
          (error.code === "MODULE_NOT_FOUND" || error.code === "ERR_MODULE_NOT_FOUND")) {
        throw Object.assign(new Error(
          `The ACPX ${profile.agent} runtime is incomplete: required package ${profile.agentServerPackage} is missing. ` +
          "Reinstall or rebuild Paperclip with its bundled provider dependencies, restart the server, then test the agent's runtime before retrying.",
        ), { code: "ACPX_RUNTIME_PACKAGE_MISSING" });
      }
      throw error;
    }
  }
  const serverPackage: AcpxPackageMetadata = builtin
    ? { version: "1", bin: "launcher.cjs", type: "commonjs" }
    : await readPackageJson(serverPackageJsonPath!, profile.agentServerPackage);
  if (serverPackage.version !== profile.agentServerVersion) {
    throw new Error(
      `ACPX ${profile.agent} package version mismatch: expected ${profile.agentServerVersion}, received ${serverPackage.version ?? "unknown"}`,
    );
  }
  const relativeCommand = oneExecutable(serverPackage.bin, profile.agent);
  const commandFormat = executableFormat(
    relativeCommand,
    serverPackage.type,
    profile.agent,
  );
  const serverPackageFormat = packageModuleFormat(serverPackage.type);
  const packageDirectory = builtin ? await realpath(dirname(builtinGrokLauncherPath())) : dirname(serverPackageJsonPath!);
  const unresolvedCommandPath = resolve(packageDirectory, relativeCommand);
  if (!isInside(packageDirectory, unresolvedCommandPath)) {
    throw new Error(`ACPX ${profile.agent} executable escapes its package`);
  }
  const commandDirectory = await realpath(dirname(unresolvedCommandPath));
  if (!isInsideOrEqual(packageDirectory, commandDirectory)) {
    throw new Error(`ACPX ${profile.agent} executable escapes its package`);
  }
  const commandPath = resolve(
    commandDirectory,
    basename(unresolvedCommandPath),
  );
  const [
    directoryResult,
    commandResult,
    runtimeResult,
    supplementalResult,
    ancestorsResult,
  ] = await Promise.allSettled([
    openVerifiedCommandDirectory(commandDirectory, profile.agent).then(async (verifiedDirectory) => {
      const identity = verifiedDirectory.identity;
      await verifiedDirectory.handle.close();
      return identity;
    }),
    inspectCommand(commandPath, profile.commandDigest, profile.agent),
    (async (): Promise<{
      runtimePackageJsonPath: string | null;
      runtimePackageFormat: AcpxCommandFormat | null;
      runtimeExecutable: VerifiedAcpxRuntimeExecutable | null;
    }> => {
      if (builtin) {
        return {
          runtimePackageJsonPath: null,
          runtimePackageFormat: null,
          runtimeExecutable: await verifyProvisionedGrokExecutable(),
        };
      }
      if (profile.agentRuntimePackage === null) {
        if (profile.agentRuntimeVersion !== null) {
          throw new Error("Qualified ACPX runtime version omitted its package");
        }
        return {
          runtimePackageJsonPath: null,
          runtimePackageFormat: null,
          runtimeExecutable: null,
        };
      }
      if (profile.agentRuntimeVersion === null) {
        throw new Error("Qualified ACPX runtime package omitted its version");
      }
      const resolvedRuntimePath = await realpath(
        resolvePackageJson(profile.agentRuntimePackage, serverPackageJsonPath!),
      );
      const resolvedRuntimePackage = await readPackageJson(
        resolvedRuntimePath,
        profile.agentRuntimePackage,
      );
      if (resolvedRuntimePackage.version !== profile.agentRuntimeVersion) {
        throw new Error(
          `ACPX ${profile.agent} runtime version mismatch: expected ${profile.agentRuntimeVersion}, received ${resolvedRuntimePackage.version ?? "unknown"}`,
        );
      }
      const resolvedRuntimeFormat = packageModuleFormat(resolvedRuntimePackage.type);
      const resolvedRuntimeExecutable = await verifyQualifiedRuntimeExecutable({
        profile,
        runtimePackage: resolvedRuntimePackage,
        runtimePackageJsonPath: resolvedRuntimePath,
        resolvePackageJson,
      });
      return {
        runtimePackageJsonPath: resolvedRuntimePath,
        runtimePackageFormat: resolvedRuntimeFormat,
        runtimeExecutable: resolvedRuntimeExecutable,
      };
    })(),
    (async (): Promise<Array<{ directory: string; format: AcpxCommandFormat }>> => {
      if (profile.agent !== "claude") return [];
      const declaredDependencies = serverPackage.dependencies;
      if (
        typeof declaredDependencies !== "object" ||
        declaredDependencies === null ||
        Array.isArray(declaredDependencies)
      ) {
        throw new Error("ACPX claude package omitted its qualified dependencies");
      }
      const dependencyResults = await Promise.allSettled(
        QUALIFIED_CLAUDE_PROVIDER_DEPENDENCIES.map(async (expected) => {
          if (
            (declaredDependencies as Record<string, unknown>)[
              expected.packageName
            ] !== expected.dependencyDeclaration
          ) {
            throw new Error(
              `ACPX claude package dependency mismatch for ${expected.packageName}`,
            );
          }
          const dependencyPackageJsonPath = await realpath(
            resolvePackageJson(expected.packageName, serverPackageJsonPath!),
          );
          const dependencyPackage = await readPackageJson(
            dependencyPackageJsonPath,
            expected.packageName,
          );
          if (dependencyPackage.version !== expected.packageVersion) {
            throw new Error(
              `ACPX claude dependency package version mismatch for ${expected.packageName}: expected ${expected.packageVersion}, received ${dependencyPackage.version ?? "unknown"}`,
            );
          }
          return {
            directory: dirname(dependencyPackageJsonPath),
            format: packageModuleFormat(dependencyPackage.type),
          };
        }),
      );
      const resolvedDependencies: Array<{ directory: string; format: AcpxCommandFormat }> = [];
      for (const result of dependencyResults) {
        if (result.status === "rejected") throw result.reason;
        resolvedDependencies.push(result.value);
      }
      return resolvedDependencies;
    })(),
    inspectDependencyAncestors(commandDirectory, packageDirectory, profile.agent),
  ]);

  if (directoryResult.status === "rejected") throw directoryResult.reason;
  if (commandResult.status === "rejected") throw commandResult.reason;
  if (runtimeResult.status === "rejected") throw runtimeResult.reason;
  if (supplementalResult.status === "rejected") throw supplementalResult.reason;
  if (ancestorsResult.status === "rejected") throw ancestorsResult.reason;

  const commandDirectoryIdentity = directoryResult.value;
  const command = commandResult.value;
  const { runtimePackageJsonPath, runtimePackageFormat, runtimeExecutable } = runtimeResult.value;
  const supplementalPackages = supplementalResult.value;
  const serverDependencyAncestors = ancestorsResult.value;
  const dependencyAncestors = [...serverDependencyAncestors];
  const dependencyAncestorFormats = serverDependencyAncestors.map(
    () => serverPackageFormat,
  );
  const explicitRoots: Array<{ directory: string; label: string; format: AcpxCommandFormat }> = [];
  const seenRoots = new Set<string>([
    commandDirectory,
    ...dependencyAncestors.map((ancestor) => ancestor.path),
  ]);
  if (runtimePackageJsonPath !== null) {
    const runtimeDirectory = dirname(runtimePackageJsonPath);
    // A separately qualified runtime is an explicit trust root. We do not
    // retain arbitrary package-manager ancestors: hoisted dependencies must
    // be qualified by a provider-specific layer instead of becoming ambient
    // executable authority here.
    if (!seenRoots.has(runtimeDirectory)) {
      seenRoots.add(runtimeDirectory);
      explicitRoots.push({
        directory: runtimeDirectory,
        label: `${profile.agent} runtime`,
        format: runtimePackageFormat ?? "commonjs",
      });
    }
  }
  for (const supplemental of supplementalPackages) {
    if (!seenRoots.has(supplemental.directory)) {
      seenRoots.add(supplemental.directory);
      explicitRoots.push({
        directory: supplemental.directory,
        label: `${profile.agent} dependency`,
        format: supplemental.format,
      });
    }
  }
  if (explicitRoots.length > 0) {
    const inspectedRootResults = await Promise.allSettled(
      explicitRoots.map((root) => inspectExplicitDependencyRoot(root.directory, root.label)),
    );
    for (let index = 0; index < inspectedRootResults.length; index++) {
      const result = inspectedRootResults[index]!;
      if (result.status === "rejected") throw result.reason;
      dependencyAncestors.push(result.value);
      dependencyAncestorFormats.push(explicitRoots[index]!.format);
    }
  }
  if (dependencyAncestors.length > MAX_DEPENDENCY_ANCESTORS) {
    throw new Error("ACPX provider dependency ancestry exceeds its bound");
  }
  const serverDependencyAncestorCount = serverDependencyAncestors.length;

  const commandDigest = command.digest;
  const commandIdentity = command.identity;
  return Object.freeze({
    commandDigest,
    agentServerPackageJsonPath: serverPackageJsonPath,
    agentRuntimePackageJsonPath: runtimePackageJsonPath,
    async openCommand(): Promise<VerifiedAcpxCommandLease> {
      let currentDirectory: Awaited<ReturnType<typeof openVerifiedCommandDirectory>> | null = null;
      let currentDependencyAncestors: FileHandle[] = [];
      let currentRuntimeExecutable: FileHandle | null = null;
      let currentCommandBytes: Buffer | null = null;
      try {
        const [directoryResult, ancestorsResult, runtimeResult, commandResult] =
          await Promise.allSettled([
            openVerifiedCommandDirectory(commandDirectory, "provider"),
            openDependencyAncestors(dependencyAncestors),
            runtimeExecutable !== null
              ? openVerifiedRuntimeExecutable(
                  runtimeExecutable.path,
                  runtimeExecutable.digest,
                  profile.agent,
                )
              : Promise.resolve(null),
            inspectCommand(commandPath, commandDigest, "provider"),
          ]);
        if (directoryResult.status === "fulfilled") currentDirectory = directoryResult.value;
        if (ancestorsResult.status === "fulfilled") currentDependencyAncestors = ancestorsResult.value;
        if (runtimeResult.status === "fulfilled" && runtimeResult.value !== null) {
          currentRuntimeExecutable = runtimeResult.value.handle;
        }
        if (commandResult.status === "fulfilled") currentCommandBytes = commandResult.value.bytes;

        if (directoryResult.status === "rejected") throw directoryResult.reason;
        if (
          !sameDirectoryIdentity(
            currentDirectory!.identity,
            commandDirectoryIdentity,
          )
        ) {
          throw new Error(
            "ACPX provider executable directory identity changed after verification",
          );
        }
        if (ancestorsResult.status === "rejected") throw ancestorsResult.reason;
        if (runtimeResult.status === "rejected") throw runtimeResult.reason;
        if (
          runtimeExecutable !== null &&
          runtimeResult.value !== null &&
          !sameIdentity(runtimeResult.value.identity, runtimeExecutable.identity)
        ) {
          throw new Error(
            "ACPX provider runtime executable identity changed after verification",
          );
        }
        if (commandResult.status === "rejected") throw commandResult.reason;
        const current = commandResult.value;
        if (!sameIdentity(current.identity, commandIdentity)) {
          throw new Error(
            "ACPX provider executable identity changed after verification",
          );
        }
        const privateSnapshot = process.platform === "darwin"
          ? await createAcpxPrivateSnapshot([commandDirectory, ...dependencyAncestors.map((root) => root.path)], currentRuntimeExecutable)
          : null;
        if (privateSnapshot) {
          try {
            // Bind copied trees to the identities retained by the verified lease.
            const paths = [commandDirectory, ...dependencyAncestors.map((root) => root.path)];
            const handles = [currentDirectory!.handle, ...currentDependencyAncestors];
            for (let index = 0; index < paths.length; index++) {
              const lexical = await lstat(paths[index]!, { bigint: true });
              const held = await handles[index]!.stat({ bigint: true });
              if (lexical.isSymbolicLink() || !sameIdentity(fileIdentity(lexical), fileIdentity(held))) {
                throw new Error("ACPX package directory changed while snapshotting");
              }
            }
            if (runtimeExecutable && privateSnapshot.executable &&
              `sha256:${privateSnapshot.digests[privateSnapshot.executable]}` !== runtimeExecutable.digest) {
              throw new Error("ACPX runtime snapshot digest mismatch");
            }
          } catch (error) { await privateSnapshot.close(); throw error; }
        }
        currentCommandBytes = null;
        return commandLease(
          commandDirectory,
          basename(commandPath),
          commandFormat,
          current.bytes,
          currentDirectory!.handle,
          currentDependencyAncestors,
          serverDependencyAncestorCount,
          serverPackageFormat,
          dependencyAncestorFormats,
          currentRuntimeExecutable,
          runtimeExecutable?.environmentVariable ?? null,
          privateSnapshot,
        );
      } catch (error) {
        currentCommandBytes?.fill(0);
        await Promise.all([
          ...(currentDirectory === null ? [] : [currentDirectory.handle.close()]),
          ...currentDependencyAncestors.map((handle) => handle.close()),
          ...(currentRuntimeExecutable === null
            ? []
            : [currentRuntimeExecutable.close()]),
        ]);
        throw error;
      }
    },
  });
}

function defaultPackageJsonResolver(
  packageName: string,
  issuerPackageJsonPath?: string,
): string {
  const providerPackageRoot = process.env.PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT;
  if (providerPackageRoot !== undefined) {
    return createAcpxPackageJsonResolver(
      providerPackageRoot,
      process.env.PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST,
    )(packageName, issuerPackageJsonPath);
  }
  // Source-mode and direct runtimes still have a stable module URL. The
  // descriptor-backed runner sidecar always receives the explicit root above.
  return resolvePackageJsonFromIssuer(
    packageName,
    issuerPackageJsonPath ?? import.meta.url,
  );
}

async function readPackageJson(
  packageJsonPath: string,
  packageName: string,
): Promise<AcpxPackageMetadata> {
  const bytes = await readBoundedRegularFile(
    packageJsonPath,
    MAX_PACKAGE_JSON_BYTES,
    `${packageName} package.json`,
  );
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`ACPX package ${packageName} has malformed package.json`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`ACPX package ${packageName} has invalid package metadata`);
  }
  return value as AcpxPackageMetadata;
}

// Same layout in source, compiled modules, bundled sidecar, and vendored npm output.
export function builtinGrokLauncherPath(moduleUrl: string = import.meta.url): string {
  // Only the controller supplies this path to the descriptor-loaded sidecar;
  // createSanitizedAcpxSpawnInput excludes it from provider environments.
  const root = process.env.PAPERCLIP_ACPX_BUILTIN_ROOT;
  if (root !== undefined) {
    if (!isAbsolute(root) || root.includes("\0") || resolve(root) !== root) throw new Error("Invalid builtin provider root");
    return resolve(root, "grok/launcher.cjs");
  }
  for (const relativePath of ["../../providers/grok/launcher.cjs", "../providers/grok/launcher.cjs"]) {
    const candidate = fileURLToPath(new URL(relativePath, moduleUrl));
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Grok builtin launcher is missing from the Paperclip installation");
}

export const GROK_PREREQUISITE_PATH = "/opt/paperclip/providers/grok/1.0.13/grok";

export async function verifyProvisionedGrokExecutable(executablePath = GROK_PREREQUISITE_PATH): Promise<VerifiedAcpxRuntimeExecutable> {
  const digests: Record<string, string> = {
    "darwin-arm64": "8669e0fdadceec25b8c159c355f427ffbd82583525d774b6ab1522197ea83b80",
    "linux-x64": "edf79521581bb5e6b95abef848491a6a742e860da3e237ebe86a280d30dce4c1",
  };
  const digest = digests[`${process.platform}-${process.arch}`];
  if (!digest) throw new Error(`Grok prerequisite unavailable for ${process.platform}-${process.arch}`);
  if (!existsSync(executablePath)) throw new Error(`Grok Build 1.0.13 prerequisite missing: provision ${GROK_PREREQUISITE_PATH} in the execution environment`);
  const verified = await openVerifiedRuntimeExecutable(executablePath, `sha256:${digest}`, "grok");
  await verified.handle.close();
  return { path: executablePath, digest: `sha256:${digest}`, identity: verified.identity,
    environmentVariable: "PAPERCLIP_GROK_VERIFIED_EXECUTABLE" };
}

async function verifyQualifiedRuntimeExecutable(input: {
  profile: QualifiedAcpxProfile;
  runtimePackage: AcpxPackageMetadata;
  runtimePackageJsonPath: string;
  resolvePackageJson: AcpxPackageJsonResolver;
}): Promise<VerifiedAcpxRuntimeExecutable | null> {
  const qualification =
    input.profile.agent === "claude"
      ? process.platform === "darwin" && (process.arch === "arm64" || process.arch === "x64")
        ? QUALIFIED_CLAUDE_DARWIN_RUNTIMES[process.arch]
        : process.platform === "linux" && process.arch === "arm64"
          ? QUALIFIED_CLAUDE_LINUX_ARM64_RUNTIME
          : QUALIFIED_CLAUDE_LINUX_X64_RUNTIME
      : input.profile.agent === "codex"
        ? QUALIFIED_CODEX_LINUX_X64_RUNTIME
        : null;
  if (qualification === null) return null;
  if (
    input.profile.agentRuntimePackage !== qualification.runtimePackageName ||
    input.profile.agentRuntimeVersion !== qualification.runtimePackageVersion
  ) {
    throw new Error(
      `ACPX ${input.profile.agent} runtime does not match its qualified profile`,
    );
  }
  if (!((process.platform === "linux" && process.arch === "x64")
    || (input.profile.agent === "claude" && ["linux", "darwin"].includes(process.platform) && (process.arch === "arm64" || process.arch === "x64")))) {
    throw new Error(
      `ACPX ${input.profile.agent} verified runtime executable is unavailable for ${process.platform} ${process.arch}`,
    );
  }

  const optionalDependencies = input.runtimePackage.optionalDependencies;
  const ownDeclaration = typeof optionalDependencies === "object"
    && optionalDependencies !== null && !Array.isArray(optionalDependencies)
    && (optionalDependencies as Record<string, unknown>)[qualification.packageName] === qualification.dependencyDeclaration;
  const publishedDeclaration = optionalDependencies === undefined
    && hasPublishedProviderPlatformDeclaration(input.resolvePackageJson, input.runtimePackageJsonPath, qualification);
  if (!ownDeclaration && !publishedDeclaration) {
    throw new Error(
      `ACPX ${input.profile.agent} runtime omitted its verified platform executable package`,
    );
  }

  const executablePackageJsonPath = await realpath(
    input.resolvePackageJson(
      qualification.packageName,
      input.runtimePackageJsonPath,
    ),
  );
  const executablePackage = await readPackageJson(
    executablePackageJsonPath,
    qualification.packageName,
  );
  if (executablePackage.version !== qualification.packageVersion) {
    throw new Error(
      `ACPX ${input.profile.agent} runtime executable package version mismatch: expected ${qualification.packageVersion}, received ${executablePackage.version ?? "unknown"}`,
    );
  }

  const packageDirectory = dirname(executablePackageJsonPath);
  const unresolvedExecutablePath = resolve(
    packageDirectory,
    qualification.relativeExecutable,
  );
  if (!isInside(packageDirectory, unresolvedExecutablePath)) {
    throw new Error(
      `ACPX ${input.profile.agent} runtime executable escapes its package`,
    );
  }
  const executableDirectory = await realpath(dirname(unresolvedExecutablePath));
  if (!isInsideOrEqual(packageDirectory, executableDirectory)) {
    throw new Error(
      `ACPX ${input.profile.agent} runtime executable escapes its package`,
    );
  }
  const executablePath = resolve(
    executableDirectory,
    basename(unresolvedExecutablePath),
  );
  const verified = await openVerifiedRuntimeExecutable(
    executablePath,
    qualification.executableDigest,
    input.profile.agent,
  );
  await verified.handle.close();
  return {
    path: executablePath,
    digest: qualification.executableDigest,
    identity: verified.identity,
    environmentVariable: qualification.environmentVariable,
  };
}

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const metadata = await stat(filePath);
  if (!metadata.isFile() || metadata.size < 1 || metadata.size > maxBytes) {
    throw new Error(`${label} must be a bounded regular file`);
  }
  const bytes = await readFile(filePath);
  if (bytes.length < 1 || bytes.length > maxBytes) {
    throw new Error(`${label} changed outside its bounded size`);
  }
  return bytes;
}

async function inspectCommand(
  commandPath: string,
  expectedDigest: string,
  agent: string,
): Promise<{
  bytes: Buffer;
  digest: string;
  identity: VerifiedAcpxCommandIdentity;
}> {
  const lexicalBefore = await lstat(commandPath, { bigint: true }).catch(
    () => null,
  );
  if (
    lexicalBefore === null ||
    lexicalBefore.isSymbolicLink() ||
    !lexicalBefore.isFile()
  ) {
    throw new Error(`ACPX ${agent} executable must be a real regular file`);
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      commandPath,
      verifiedExecutableOpenFlags(process.platform, constants.O_NOFOLLOW),
    );
  } catch {
    throw new Error(
      `ACPX ${agent} executable could not be opened as a no-follow regular file`,
    );
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.size < 1n ||
      before.size > BigInt(MAX_AGENT_COMMAND_BYTES)
    ) {
      throw new Error(
        `ACPX ${agent} executable must be a bounded regular file`,
      );
    }
    const bytes = await readHandleAtStart(handle, Number(before.size));
    const after = await handle.stat({ bigint: true });
    const lexicalAfter = await lstat(commandPath, { bigint: true }).catch(
      () => null,
    );
    const beforeIdentity = fileIdentity(before);
    const afterIdentity = fileIdentity(after);
    if (
      bytes.length < 1 ||
      bytes.length > MAX_AGENT_COMMAND_BYTES ||
      lexicalAfter === null ||
      lexicalAfter.isSymbolicLink() ||
      !lexicalAfter.isFile() ||
      !sameIdentity(fileIdentity(lexicalBefore), fileIdentity(lexicalAfter)) ||
      !sameIdentity(fileIdentity(lexicalAfter), afterIdentity) ||
      !sameIdentity(beforeIdentity, afterIdentity) ||
      after.size !== BigInt(bytes.length)
    ) {
      throw new Error(`ACPX ${agent} executable changed while it was verified`);
    }
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (digest !== expectedDigest) {
      throw new Error(`ACPX ${agent} executable digest mismatch`);
    }
    return { bytes, digest, identity: afterIdentity };
  } catch (error) {
    throw error;
  } finally {
    await handle.close();
  }
}

export async function openVerifiedRuntimeExecutable(
  executablePath: string,
  expectedDigest: string,
  agent: string,
): Promise<{ handle: FileHandle; identity: VerifiedAcpxCommandIdentity }> {
  const lexicalBefore = await lstat(executablePath, { bigint: true }).catch(
    () => null,
  );
  if (
    lexicalBefore === null ||
    lexicalBefore.isSymbolicLink() ||
    !lexicalBefore.isFile()
  ) {
    throw new Error(
      `ACPX ${agent} runtime executable must be a real regular file`,
    );
  }

  let handle: FileHandle;
  try {
    handle = await open(
      executablePath,
      verifiedExecutableOpenFlags(process.platform, constants.O_NOFOLLOW),
    );
  } catch {
    throw new Error(
      `ACPX ${agent} runtime executable could not be opened as a no-follow regular file`,
    );
  }

  try {
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.size < 1n ||
      before.size > BigInt(MAX_ACPX_RUNTIME_EXECUTABLE_BYTES) ||
      (before.mode & 0o111n) === 0n
    ) {
      throw new Error(
        `ACPX ${agent} runtime executable must be a bounded executable file`,
      );
    }
    const cachedDigest = await executableDigestCache.read(fileIdentity(before));
    let digest = cachedDigest;
    let position = 0;
    let trustedRomAdmitted = false;
    if (digest === null && (await admitOpenFileOnTrustedLaunchRoot(handle, before, executablePath))) {
      trustedRomAdmitted = true;
      digest = expectedDigest;
    }
    if (digest === null) {
      const hash = createHash("sha256");
      const totalSize = Number(before.size);
      const chunkSize = Math.min(4 * 1024 * 1024, Math.max(1, totalSize));
      let currentBuffer = Buffer.allocUnsafe(chunkSize);
      let nextBuffer = totalSize > chunkSize ? Buffer.allocUnsafe(chunkSize) : null;
      try {
        let readResult = await handle.read(
          currentBuffer,
          0,
          Math.min(chunkSize, totalSize),
          0,
        );
        while (position < totalSize) {
          if (readResult.bytesRead === 0) break;
          const bytesRead = readResult.bytesRead;
          const nextPosition = position + bytesRead;
          const hasMore = nextPosition < totalSize;
          const nextReadPromise = hasMore && nextBuffer !== null
            ? handle.read(
                nextBuffer,
                0,
                Math.min(chunkSize, totalSize - nextPosition),
                nextPosition,
              )
            : null;
          hash.update(currentBuffer.subarray(0, bytesRead));
          position = nextPosition;
          if (nextReadPromise !== null) {
            readResult = await nextReadPromise;
            const swapped = currentBuffer;
            currentBuffer = nextBuffer!;
            nextBuffer = swapped;
          } else if (hasMore) {
            readResult = await handle.read(
              currentBuffer,
              0,
              Math.min(chunkSize, totalSize - position),
              position,
            );
          }
        }
      } finally {
        currentBuffer.fill(0);
        nextBuffer?.fill(0);
      }
      digest = `sha256:${hash.digest("hex")}`;
    }
    if (cachedDigest === null && !trustedRomAdmitted && position === Number(before.size) && digest === expectedDigest) {
      await executableDigestCache.write(fileIdentity(before), digest);
    }
    const after = await handle.stat({ bigint: true });
    const lexicalAfter = await lstat(executablePath, { bigint: true }).catch(
      () => null,
    );
    const beforeIdentity = fileIdentity(before);
    const afterIdentity = fileIdentity(after);
    if (
      (cachedDigest === null && !trustedRomAdmitted && position !== Number(before.size)) ||
      lexicalAfter === null ||
      lexicalAfter.isSymbolicLink() ||
      !lexicalAfter.isFile() ||
      !sameIdentity(fileIdentity(lexicalBefore), fileIdentity(lexicalAfter)) ||
      !sameIdentity(fileIdentity(lexicalAfter), afterIdentity) ||
      !sameIdentity(beforeIdentity, afterIdentity)
    ) {
      throw new Error(
        `ACPX ${agent} runtime executable changed while it was verified`,
      );
    }
    if (digest !== expectedDigest) {
      throw new Error(`ACPX ${agent} runtime executable digest mismatch`);
    }
    return { handle, identity: afterIdentity };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Fail closed where Node cannot atomically refuse a final symlink component. */
export function verifiedExecutableOpenFlags(
  platform: NodeJS.Platform,
  noFollowFlag: number | undefined,
): number {
  if (
    platform === "win32" ||
    typeof noFollowFlag !== "number" ||
    noFollowFlag === 0
  ) {
    throw new Error(
      "ACPX verified executable launch requires atomic no-follow file opening",
    );
  }
  return constants.O_RDONLY | noFollowFlag;
}

async function openVerifiedCommandDirectory(
  commandDirectory: string,
  agent: string,
): Promise<{
  handle: FileHandle;
  identity: VerifiedAcpxDirectoryIdentity;
}> {
  const lexicalBefore = await lstat(commandDirectory, { bigint: true }).catch(
    () => null,
  );
  if (
    lexicalBefore === null ||
    lexicalBefore.isSymbolicLink() ||
    !lexicalBefore.isDirectory()
  ) {
    throw new Error(
      `ACPX ${agent} executable directory must be a real directory`,
    );
  }
  let handle: FileHandle;
  try {
    handle = await open(
      commandDirectory,
      verifiedDirectoryOpenFlags(
        process.platform,
        constants.O_NOFOLLOW,
        constants.O_DIRECTORY,
      ),
    );
  } catch {
    throw new Error(
      `ACPX ${agent} executable directory could not be opened as a no-follow directory`,
    );
  }
  try {
    const opened = await handle.stat({ bigint: true });
    const lexicalAfter = await lstat(commandDirectory, { bigint: true }).catch(
      () => null,
    );
    const beforeIdentity = directoryIdentity(lexicalBefore);
    const openedIdentity = directoryIdentity(opened);
    if (
      !opened.isDirectory() ||
      lexicalAfter === null ||
      lexicalAfter.isSymbolicLink() ||
      !lexicalAfter.isDirectory() ||
      !sameDirectoryIdentity(beforeIdentity, directoryIdentity(lexicalAfter)) ||
      !sameDirectoryIdentity(directoryIdentity(lexicalAfter), openedIdentity)
    ) {
      throw new Error(
        `ACPX ${agent} executable directory changed while it was verified`,
      );
    }
    return { handle, identity: openedIdentity };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function inspectDependencyAncestors(
  commandDirectory: string,
  packageDirectory: string,
  agent: string,
): Promise<VerifiedAcpxDependencyAncestor[]> {
  const ancestors: VerifiedAcpxDependencyAncestor[] = [];
  if (commandDirectory === packageDirectory) return ancestors;
  let ancestor = dirname(commandDirectory);
  for (let count = 0; count < MAX_DEPENDENCY_ANCESTORS; count += 1) {
    if (!isInsideOrEqual(packageDirectory, ancestor)) {
      throw new Error("ACPX provider dependency ancestry escaped its package");
    }
    const verified = await openVerifiedCommandDirectory(ancestor, agent);
    ancestors.push({ path: ancestor, identity: verified.identity });
    await verified.handle.close();
    if (ancestor === packageDirectory) return ancestors;
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  throw new Error("ACPX provider dependency ancestry exceeds its bound");
}

async function openDependencyAncestors(
  ancestors: readonly VerifiedAcpxDependencyAncestor[],
): Promise<FileHandle[]> {
  const handles: FileHandle[] = [];
  try {
    for (const expected of ancestors) {
      const current = await openVerifiedCommandDirectory(
        expected.path,
        "provider dependency ancestor",
      );
      if (!sameDirectoryIdentity(current.identity, expected.identity)) {
        await current.handle.close();
        throw new Error(
          "ACPX provider dependency ancestor identity changed after verification",
        );
      }
      handles.push(current.handle);
    }
    return handles;
  } catch (error) {
    await Promise.all(handles.map((handle) => handle.close()));
    throw error;
  }
}

async function inspectExplicitDependencyRoot(
  path: string,
  label: string,
): Promise<VerifiedAcpxDependencyAncestor> {
  const verified = await openVerifiedCommandDirectory(path, label);
  const ancestor = { path, identity: verified.identity };
  await verified.handle.close();
  return ancestor;
}

/** Fail closed where Node cannot atomically pin a real directory inode. */
function verifiedDirectoryOpenFlags(
  platform: NodeJS.Platform,
  noFollowFlag: number | undefined,
  directoryFlag: number | undefined,
): number {
  if (
    platform === "win32" ||
    typeof noFollowFlag !== "number" ||
    noFollowFlag === 0 ||
    typeof directoryFlag !== "number" ||
    directoryFlag === 0
  ) {
    throw new Error(
      "ACPX verified executable launch requires atomic no-follow directory opening",
    );
  }
  return constants.O_RDONLY | noFollowFlag | directoryFlag;
}

async function readHandleAtStart(
  handle: FileHandle,
  size: number,
): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const read = await handle.read(bytes, offset, size - offset, offset);
    if (read.bytesRead === 0) break;
    offset += read.bytesRead;
  }
  if (offset !== size) {
    throw new Error("ACPX provider executable ended during verification");
  }
  return bytes;
}

function commandLease(
  commandDirectoryPath: string,
  commandName: string,
  format: AcpxCommandFormat,
  verifiedBytes: Buffer,
  commandDirectory: FileHandle,
  dependencyAncestors: readonly FileHandle[],
  serverDependencyAncestorCount: number,
  serverPackageFormat: AcpxCommandFormat,
  dependencyAncestorFormats: readonly AcpxCommandFormat[],
  providerRuntimeExecutable: FileHandle | null,
  providerRuntimeEnvironmentVariable:
    VerifiedAcpxRuntimeExecutable["environmentVariable"] | null,
  privateSnapshot: AcpxPrivateSnapshot | null,
): VerifiedAcpxCommandLease {
  let consumed = false;
  let directoriesRelease: Promise<void> | undefined;
  let spawnedChild: ChildProcess | null = null;
  let childExit: Promise<void> | null = null;
  let snapshotCleanup: Promise<void> | null = null;
  const cleanSnapshot = (): Promise<void> => {
    if (snapshotCleanup === null) {
      snapshotCleanup = Promise.resolve().then(() => privateSnapshot?.close());
      // Exit-triggered cleanup remains observable at the authoritative close.
      void snapshotCleanup.catch(() => undefined);
    }
    return snapshotCleanup;
  };
  const releaseDirectories = (): Promise<void> => {
    return (directoriesRelease ??= Promise.all([
      commandDirectory.close(),
      ...dependencyAncestors.map((handle) => handle.close()),
      ...(providerRuntimeExecutable === null
        ? []
        : [providerRuntimeExecutable.close()]),
    ]).then(() => undefined));
  };
  const releaseDirectoriesBestEffort = (): void => {
    void releaseDirectories().catch(() => undefined);
  };
  const close = async (): Promise<void> => {
    const wasConsumed = consumed;
    consumed = true;
    // A spawned command owns its source buffer until its pipe write completes.
    if (!wasConsumed) verifiedBytes.fill(0);
    await releaseDirectories();
    // A spawned provider may still read the snapshot. Runtime shutdown runs in
    // parallel and retires that child; do not remove its bytes or report command
    // retirement until observed exit and complete snapshot deletion.
    if (childExit !== null) {
      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          childExit,
          new Promise<never>((_, reject) => {
            exitTimer = setTimeout(() => reject(new Error(
              "ACPX provider survived native snapshot retirement deadline",
            )), NATIVE_SNAPSHOT_EXIT_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (exitTimer !== undefined) clearTimeout(exitTimer);
      }
    }
    const cleanup = cleanSnapshot();
    try {
      await cleanup;
    } catch (error) {
      if (snapshotCleanup === cleanup) snapshotCleanup = null;
      throw error;
    }
  };
  return {
    spawn(
      args: readonly string[] = [],
      options: SpawnOptionsWithoutStdio = {},
      lifetime?: VerifiedAcpxProviderLifetime,
      sandbox?: VerifiedAcpxSandboxLaunch,
    ): ChildProcess {
      if (consumed) throw new Error("Verified ACPX command lease is closed");
      consumed = true;
      let child: ChildProcess;
      try {
        const guarded = lifetime !== undefined;
        if (guarded) assertVerifiedAcpxProviderPlatform(process.platform);
        const providerBootstrap = guarded
          ? format === "module"
            ? GUARDED_MODULE_SNAPSHOT_BOOTSTRAP
            : GUARDED_COMMONJS_SNAPSHOT_BOOTSTRAP
          : format === "module"
            ? MODULE_SNAPSHOT_BOOTSTRAP
            : COMMONJS_SNAPSHOT_BOOTSTRAP;
        const providerRuntimeExecutableCount =
          providerRuntimeExecutable === null ? 0 : 1;
        const providerGuardianFd =
          DEPENDENCY_ANCESTOR_FD_START +
          dependencyAncestors.length +
          providerRuntimeExecutableCount;
        const providerOwnershipFd = providerGuardianFd + 1;
        const providerExitFd = providerOwnershipFd + 1;
        if (
          guarded &&
          (!Array.isArray(lifetime.credentialFenceFds) ||
            lifetime.credentialFenceFds.length !== 2 ||
            lifetime.credentialFenceFds.some(
              (fd) => !Number.isSafeInteger(fd) || fd < 0,
            ) ||
            lifetime.credentialFenceFds[0] === lifetime.credentialFenceFds[1] ||
            typeof lifetime.activateCredentialFenceOwner !== "function")
        ) {
          throw new Error("ACPX provider credential fence is invalid");
        }
        const runtimeTargetFd = guarded
          ? providerExitFd + 3
          : DEPENDENCY_ANCESTOR_FD_START +
            dependencyAncestors.length +
            providerRuntimeExecutableCount;
        const runtimeHandoff =
          verifiedRuntimeExecutableHandoff(runtimeTargetFd);
        const environment = sanitizedNodeEnvironment(options.env);
        delete environment[ACPX_PRIVATE_SNAPSHOT_ENV];
        if (privateSnapshot) environment[ACPX_PRIVATE_SNAPSHOT_ENV] = JSON.stringify(privateSnapshot.handoff);
        if (runtimeHandoff.environmentValue === undefined) {
          delete environment[VERIFIED_RUNTIME_EXECUTABLE_ENV];
        } else {
          environment[VERIFIED_RUNTIME_EXECUTABLE_ENV] =
            runtimeHandoff.environmentValue;
        }
        if (
          (providerRuntimeExecutable === null) !==
          (providerRuntimeEnvironmentVariable === null)
        ) {
          throw new Error("ACPX provider runtime executable lease is invalid");
        }
        if (providerRuntimeEnvironmentVariable === null) {
          delete environment[VERIFIED_PROVIDER_RUNTIME_TARGET_ENV];
        } else {
          environment[VERIFIED_PROVIDER_RUNTIME_TARGET_ENV] =
            providerRuntimeEnvironmentVariable;
        }
        const launchArgs =
          guarded
            ? [
                // Keep resolved module URLs on the retained descriptor paths
                // so the hook can distinguish them from host ancestry.
                "--preserve-symlinks",
                "--eval",
                PROVIDER_LIFETIME_GUARDIAN_SOURCE,
                providerBootstrap,
                commandDirectoryPath,
                commandName,
                String(dependencyAncestors.length),
                String(serverDependencyAncestorCount),
                serverPackageFormat,
                JSON.stringify(dependencyAncestorFormats),
                String(providerRuntimeExecutableCount),
                ...args,
              ]
            : [
                "--preserve-symlinks",
                "--eval",
                providerBootstrap,
                commandDirectoryPath,
                commandName,
                String(dependencyAncestors.length),
                String(serverDependencyAncestorCount),
                serverPackageFormat,
                JSON.stringify(dependencyAncestorFormats),
                String(providerRuntimeExecutableCount),
                ...args,
              ];
        const stdio: Array<IOType | number> =
            guarded
              ? [
                  "pipe",
                  "pipe",
                  "pipe",
                  "pipe",
                  commandDirectory.fd,
                  ...dependencyAncestors.map((handle) => handle.fd),
                  ...(providerRuntimeExecutable === null
                    ? []
                    : [providerRuntimeExecutable.fd]),
                  "pipe",
                  "pipe",
                  "pipe",
                  ...lifetime.credentialFenceFds,
                  ...(runtimeHandoff.sourceFd === null
                    ? []
                    : [runtimeHandoff.sourceFd]),
                ]
              : [
                  "pipe",
                  "pipe",
                  "pipe",
                  "pipe",
                  commandDirectory.fd,
                  ...dependencyAncestors.map((handle) => handle.fd),
                  ...(providerRuntimeExecutable === null
                    ? []
                    : [providerRuntimeExecutable.fd]),
                  ...(runtimeHandoff.sourceFd === null
                    ? []
                    : [runtimeHandoff.sourceFd]),
                ];
        let launchCommand = runtimeHandoff.executable;
        let launchArgv = launchArgs;
        if (sandbox !== undefined) {
          const sandboxRuntime = sandbox.runtime(runtimeHandoff.executable, runtimeHandoff.sourceFd);
          const verifiedLaunchPaths = [
            ...(privateSnapshot?.roots ?? []),
            ...[commandDirectory, ...dependencyAncestors, ...(providerRuntimeExecutable ? [providerRuntimeExecutable] : [])]
              .map((handle) => readlinkSync(`/proc/self/fd/${handle.fd}`)),
          ];
          launchCommand = sandbox.command;
          launchArgv = [...sandbox.args(stdio.length, verifiedLaunchPaths, sandboxRuntime), sandboxRuntime, ...launchArgs];
          if (environment[VERIFIED_RUNTIME_EXECUTABLE_ENV] !== undefined) environment[VERIFIED_RUNTIME_EXECUTABLE_ENV] = sandboxRuntime;
        }
        child = spawnedChild = spawnChildProcess(
          launchCommand,
          launchArgv,
          {
            ...options,
            // In production this process is a persistent sentinel and group
            // leader. It arms owner-death before spawning provider code, keeps
            // both credential quorum listeners inherited, and pins the PGID
            // until its single whole-group reap.
            detached: process.platform !== "win32",
            env: environment,
            shell: false,
            stdio,
          },
        );
        spawnedChild = child;
        if (sandbox !== undefined) child.kill = sandboxedKill(child);
        if (privateSnapshot !== null) {
          childExit = new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            child.once("error", () => {
              // A failed spawn has no process. Errors from an admitted child
              // do not prove it exited and must retain its snapshot.
              if (child.pid === undefined) resolve();
            });
          });
          child.once("exit", () => { void cleanSnapshot(); });
          child.once("error", () => {
            if (child.pid === undefined) void cleanSnapshot();
          });
        }
        if (guarded) {
          const guardianOwnerPipe = child.stdio[
            providerOwnershipFd - 1
          ] as Writable | null;
          if (guardianOwnerPipe === null) {
            throw new Error(
              "ACPX provider lifetime guardian omitted its owner pipe",
            );
          }
          protectProviderGroupKill(child, guardianOwnerPipe);
          const exitProof = providerExitHandshake(child, providerExitFd);
          void exitProof.catch(() => undefined);
          providerExitProof.set(child, exitProof);
          const guardianPid = child.pid!;
          const ownership = Promise.all([
            providerOwnershipHandshake(child, providerOwnershipFd),
            Promise.resolve().then(() =>
              lifetime.activateCredentialFenceOwner(guardianPid),
            ),
          ]).then(() => undefined);
          // Session construction can reject before the adapter reaches its
          // explicit ownership await. Observe that early rejection now while
          // preserving it for the admission boundary.
          void ownership.catch(() => undefined);
          providerGuardianOwnership.set(child, ownership);
        }
      } catch (error) {
        verifiedBytes.fill(0);
        releaseDirectoriesBestEffort();
        spawnedChild?.kill();
        void Promise.resolve(childExit).then(cleanSnapshot).catch(() => undefined);
        throw error;
      }
      releaseDirectoriesBestEffort();
      const sourceInput = child.stdio[COMMAND_SOURCE_FD] as Writable | null;
      if (sourceInput === null) {
        verifiedBytes.fill(0);
        child.kill();
        throw new Error("Verified ACPX command source pipe was not created");
      }
      const release = (): void => {
        verifiedBytes.fill(0);
      };
      sourceInput.once("error", release);
      sourceInput.end(verifiedBytes, release);
      return child;
    },
    close,
  };
}

/** Host PIDs below a process, from the kernel's per-thread child lists. */
export function processDescendants(pid: number): number[] {
  const found: number[] = [];
  const visit = (parent: number) => {
    let tasks: string[] = [];
    try { tasks = readdirSync(`/proc/${parent}/task`); } catch { return; }
    for (const task of tasks) {
      let children = "";
      try { children = readFileSync(`/proc/${parent}/task/${task}/children`, "utf8"); } catch { continue; }
      for (const child of children.split(" ").filter(Boolean).map(Number)) {
        found.push(child);
        visit(child);
      }
    }
  };
  visit(pid);
  return found;
}

/** The sandbox bridge: the first process below bubblewrap that bubblewrap did not start for itself. */
function sandboxBridgePid(pid: number): number | null {
  for (const descendant of processDescendants(pid)) {
    try {
      if (readFileSync(`/proc/${descendant}/comm`, "utf8").trim() !== "bwrap") return descendant;
    } catch { /* Already exited. */ }
  }
  return null;
}

const { SIGCONT, SIGHUP, SIGINT, SIGTERM } = osConstants.signals;
const SANDBOX_FORWARDED_SIGNALS = new Set<number>([SIGTERM, SIGINT, SIGHUP]);

/**
 * Bubblewrap forwards no signals. Stop signals go to the sandbox bridge, which
 * passes them to the guardian, and SIGCONT resumes every process inside.
 */
function sandboxedKill(child: ChildProcess): ChildProcess["kill"] {
  const kill = child.kill.bind(child);
  return (signal?: NodeJS.Signals | number): boolean => {
    const pid = child.pid;
    const requested = typeof signal === "number" ? signal : osConstants.signals[signal ?? "SIGTERM"];
    if (pid !== undefined && SANDBOX_FORWARDED_SIGNALS.has(requested)) {
      const bridge = sandboxBridgePid(pid);
      if (bridge !== null) {
        try {
          process.kill(bridge, requested);
          return true;
        } catch { /* The bridge exited: signal bubblewrap instead. */ }
      }
    }
    const sent = kill(signal);
    if (requested === SIGCONT && pid !== undefined) {
      for (const descendant of processDescendants(pid)) {
        try { process.kill(descendant, "SIGCONT"); } catch { /* Already exited. */ }
      }
    }
    return sent;
  };
}

function protectProviderGroupKill(
  child: ChildProcess,
  guardianOwnerPipe: Writable,
): void {
  const signalGuardian = child.kill.bind(child);
  let groupReaped = false;
  let revocationStarted = false;
  child.once("exit", () => {
    groupReaped = true;
  });
  child.kill = (signal?: NodeJS.Signals | number): boolean => {
    if (signal !== "SIGKILL" && signal !== 9) {
      return signalGuardian(signal);
    }
    if (groupReaped) return false;
    if (!revocationStarted) {
      revocationStarted = true;
      // Revocation closes the retained parent-to-guardian owner pipe. Resume
      // the exact direct child as well: SIGCONT is harmless for a running
      // guardian and lets a stopped guardian observe EOF and reap its own
      // still-pinned group. Do not mark the group reaped until exit is seen.
      guardianOwnerPipe.destroy();
    }
    try {
      // Every retry wakes the exact live guardian so it can observe the owner
      // pipe EOF and reap the whole group itself. Never SIGKILL the guardian:
      // a stopped real provider could otherwise survive after the adapter
      // forgets the only process that still pins its group identity.
      signalGuardian("SIGCONT");
    } catch {
      // The pipe close remains the primary revocation operation. Retained
      // cleanup keeps waiting for observed guardian exit and may retry wakeup.
    }
    return true;
  };
}

function providerOwnershipHandshake(
  child: ChildProcess,
  ownershipFd: number,
): Promise<void> {
  const output = (child.stdio as Array<Readable | Writable | null | undefined>)[
    ownershipFd
  ] as Readable | null | undefined;
  if (output == null) {
    return Promise.reject(
      new Error("ACPX provider lifetime guardian omitted its ownership pipe"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let buffered = "";
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("error", onError);
      child.off("close", onClose);
      output.off("data", onData);
      if (error) reject(error);
      else resolve();
    };
    const onError = (): void =>
      finish(new Error("ACPX provider lifetime guardian failed to start"));
    const onClose = (): void =>
      finish(
        new Error(
          "ACPX provider lifetime guardian exited before ownership transfer",
        ),
      );
    const onData = (chunk: Buffer | string): void => {
      buffered += chunk.toString();
      if (buffered.includes("owned\n")) finish();
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error("ACPX provider lifetime guardian ownership timed out"),
        ),
      PROVIDER_GUARDIAN_HANDSHAKE_TIMEOUT_MS,
    );
    timer.unref();
    child.once("error", onError);
    child.once("close", onClose);
    output.on("data", onData);
  });
}

function providerExitHandshake(
  child: ChildProcess,
  providerExitFd: number,
): Promise<void> {
  const output = (child.stdio as Array<Readable | Writable | null | undefined>)[
    providerExitFd
  ] as Readable | null | undefined;
  if (output == null) {
    return Promise.reject(
      new Error("ACPX provider lifetime proof pipe was not created"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      output.off("end", onEnd);
      output.off("close", onClose);
      output.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onEnd = (): void => finish();
    const onClose = (): void =>
      finish(
        output.readableEnded
          ? undefined
          : new Error("ACPX provider lifetime proof pipe closed before EOF"),
      );
    const onError = (): void =>
      finish(new Error("ACPX provider lifetime proof pipe failed"));
    output.once("end", onEnd);
    output.once("close", onClose);
    output.once("error", onError);
    output.resume();
  });
}

export function sanitizedNodeEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  const sanitized = { ...(environment ?? process.env) };
  for (const key of Object.keys(sanitized)) {
    // Environment keys are case-insensitive on Windows. Dropping every case
    // variant also keeps a context portable instead of admitting a preload or
    // an unverified package-search root on one runner host but not another.
    const normalizedKey = key.toUpperCase();
    if (
      normalizedKey === "NODE_OPTIONS" ||
      normalizedKey === "NODE_PATH" ||
      normalizedKey === "GCONV_PATH" ||
      normalizedKey === "GLIBC_TUNABLES" ||
      normalizedKey === "OPENSSL_CONF" ||
      normalizedKey === "OPENSSL_ENGINES" ||
      normalizedKey === "OPENSSL_MODULES" ||
      normalizedKey.startsWith("LD_") ||
      normalizedKey.startsWith("DYLD_")
    ) {
      delete sanitized[key];
    }
  }
  return sanitized;
}

function snapshotBootstrap(format: AcpxCommandFormat, guarded = false): string {
  return [
    'const fs = require("node:fs");',
    'const { isBuiltin, registerHooks } = require("node:module");',
    'const { dirname, extname, join, normalize, relative, resolve } = require("node:path");',
    'const { fileURLToPath, pathToFileURL } = require("node:url");',
    "const commandDirectory = process.argv[1];",
    "const commandName = process.argv[2];",
    "const dependencyAncestorCount = Number.parseInt(process.argv[3], 10);",
    "const serverDependencyAncestorCount = Number.parseInt(process.argv[4], 10);",
    "const serverPackageFormat = process.argv[5];",
    "const dependencyAncestorFormats = JSON.parse(process.argv[6]);",
    "const providerRuntimeExecutableCount = Number.parseInt(process.argv[7], 10);",
    `const providerRuntimeEnvironmentVariable = process.env.${VERIFIED_PROVIDER_RUNTIME_TARGET_ENV};`,
    `delete process.env.${VERIFIED_PROVIDER_RUNTIME_TARGET_ENV};`,
    `const snapshotHandoff = process.platform === "darwin" ? JSON.parse(process.env.${ACPX_PRIVATE_SNAPSHOT_ENV} || "null") : null;`,
    'let privateSnapshot = null; if (snapshotHandoff) { const manifest = fs.readFileSync(snapshotHandoff.path); if (require("node:crypto").createHash("sha256").update(manifest).digest("hex") !== snapshotHandoff.digest) throw new Error("ACPX snapshot manifest digest mismatch"); privateSnapshot = JSON.parse(manifest); }',
    `delete process.env.${ACPX_PRIVATE_SNAPSHOT_ENV};`,
    'if (process.platform !== "linux" && !(process.platform === "darwin" && privateSnapshot && Array.isArray(privateSnapshot.roots) && privateSnapshot.roots.length === dependencyAncestorCount + 1)) throw new Error("ACPX provider requires verified package snapshots");',
    'const verifySnapshotBytes = (path, bytes) => { if (privateSnapshot && require("node:crypto").createHash("sha256").update(bytes).digest("hex") !== privateSnapshot.digests[path]) throw new Error("ACPX private snapshot digest mismatch"); };',
    'if (privateSnapshot && providerRuntimeExecutableCount === 1) verifySnapshotBytes(privateSnapshot.executable, fs.readFileSync(privateSnapshot.executable));',
    `if (!Number.isSafeInteger(dependencyAncestorCount) || dependencyAncestorCount < 0 || dependencyAncestorCount > ${MAX_DEPENDENCY_ANCESTORS}) throw new Error("ACPX provider dependency ancestry is invalid");`,
    'if (!Number.isSafeInteger(serverDependencyAncestorCount) || serverDependencyAncestorCount < 0 || serverDependencyAncestorCount > dependencyAncestorCount) throw new Error("ACPX provider package ancestry is invalid");',
    'if ((serverPackageFormat !== "module" && serverPackageFormat !== "commonjs") || !Array.isArray(dependencyAncestorFormats) || dependencyAncestorFormats.length !== dependencyAncestorCount || dependencyAncestorFormats.some((value) => value !== "module" && value !== "commonjs")) throw new Error("ACPX provider package formats are invalid");',
    'if (providerRuntimeExecutableCount !== 0 && providerRuntimeExecutableCount !== 1) throw new Error("ACPX provider runtime executable count is invalid");',
    `const providerRuntimeExecutableFd = ${DEPENDENCY_ANCESTOR_FD_START} + dependencyAncestorCount;`,
    'if (providerRuntimeExecutableCount === 1) { if (providerRuntimeEnvironmentVariable !== "CODEX_PATH" && providerRuntimeEnvironmentVariable !== "CLAUDE_CODE_EXECUTABLE" && providerRuntimeEnvironmentVariable !== "PAPERCLIP_GROK_VERIFIED_EXECUTABLE") throw new Error("ACPX provider runtime environment target is invalid"); fs.fstatSync(providerRuntimeExecutableFd); process.env[providerRuntimeEnvironmentVariable] = privateSnapshot ? privateSnapshot.executable : "/proc/" + process.pid + "/fd/" + providerRuntimeExecutableFd; } else if (providerRuntimeEnvironmentVariable !== undefined) throw new Error("ACPX provider runtime environment target is unexpected");',
    ...(guarded
      ? [
          `const guardianFd = ${DEPENDENCY_ANCESTOR_FD_START} + dependencyAncestorCount + providerRuntimeExecutableCount;`,
          'const guardian = fs.createReadStream("", { fd: guardianFd, autoClose: false });',
          `const reapCurrentProviderProcessGroup = ${reapCurrentProviderProcessGroup.toString()};`,
          "const killProviderProcess = process.kill.bind(process);",
          "const providerProcessId = process.pid;",
          "const exitProviderProcess = process.exit.bind(process);",
          "let guardianLost = false;",
          "const reapOnGuardianLoss = () => { if (guardianLost) return; guardianLost = true; reapCurrentProviderProcessGroup(killProviderProcess, providerProcessId, exitProviderProcess); };",
          'guardian.once("end", reapOnGuardianLoss);',
          'guardian.once("error", reapOnGuardianLoss);',
          "guardian.resume();",
          "fs.fstatSync(guardianFd + 1);",
          "fs.fstatSync(guardianFd + 2);",
          "fs.fstatSync(guardianFd + 3);",
        ]
      : []),
    "const commandPath = resolve(commandDirectory, commandName);",
    `const guardSnapshotModuleLookupImpl = ${guardSnapshotModuleLookup.toString()};`,
    "const guardSnapshotModuleLookup = (platform, filesystemLookup, lookup) => guardSnapshotModuleLookupImpl(platform, filesystemLookup, lookup, privateSnapshot !== null);",
    `const directory = process.platform === "linux" ? "/proc/self/fd/${COMMAND_DIRECTORY_FD}" : privateSnapshot.roots[0];`,
    "const directoryUrl = pathToFileURL(`${directory}/`).href;",
    "const pinnedTarget = new URL(commandName, directoryUrl).href;",
    'const target = pinnedTarget;',
    "process.argv.splice(1, 7, fileURLToPath(target));",
    `const dependencyDirectoryUrls = Array.from({ length: dependencyAncestorCount }, (_, index) => pathToFileURL((privateSnapshot ? privateSnapshot.roots[index + 1] : "/proc/self/fd/" + (${DEPENDENCY_ANCESTOR_FD_START} + index)) + "/").href);`,
    'const canonicalRootUrl = (url) => pathToFileURL(fs.realpathSync(fileURLToPath(url))).href.replace(/\\/?$/, "/");',
    'const canonicalDirectoryUrl = process.platform === "linux" ? canonicalRootUrl(directoryUrl) : directoryUrl;',
    'const canonicalDependencyDirectoryUrls = process.platform === "linux" ? dependencyDirectoryUrls.map(canonicalRootUrl) : dependencyDirectoryUrls;',
    "const dependencyAncestorByUrl = new Map([[target, 0]]);",
    `const descriptorFormatByUrl = new Map([[target, ${JSON.stringify(format)}]]);`,
    `const snapshotDescriptorAncestorIndex = ${snapshotDescriptorAncestorIndex.toString()};`,
    `const snapshotDescriptorResolution = ${snapshotDescriptorResolution.toString()};`,
    "const dependencyAncestorIndex = (url) => { const recorded = dependencyAncestorByUrl.get(url); return recorded === undefined ? snapshotDescriptorAncestorIndex(url, directoryUrl, dependencyDirectoryUrls) : recorded; };",
    `const guardSnapshotModuleResolution = ${guardSnapshotModuleResolution.toString()};`,
    'const canonicalizeDescriptorResolution = (url) => { if (typeof url !== "string" || !url.startsWith("file:") || snapshotDescriptorAncestorIndex(url, directoryUrl, dependencyDirectoryUrls) < 0) return url; try { return pathToFileURL(fs.realpathSync(fileURLToPath(url))).href; } catch { const error = new Error("ACPX provider module could not be canonicalized through its retained descriptor"); error.code = "ERR_ACPX_UNVERIFIED_MODULE"; throw error; } };',
    'const rememberDependencyAncestor = (specifier, resolution) => { const canonicalUrl = canonicalizeDescriptorResolution(resolution?.url); const pinned = snapshotDescriptorResolution(canonicalUrl, directoryUrl, dependencyDirectoryUrls, canonicalDirectoryUrl, canonicalDependencyDirectoryUrls); guardSnapshotModuleResolution(isBuiltin(specifier), resolution?.url, pinned !== null); if (pinned !== null && typeof resolution?.url === "string") { for (const rememberedUrl of [resolution.url, canonicalUrl, pinned.url]) { if (typeof rememberedUrl !== "string") continue; dependencyAncestorByUrl.set(rememberedUrl, pinned.ancestorIndex); if (typeof resolution.format === "string") descriptorFormatByUrl.set(rememberedUrl, resolution.format); } } return pinned === null || pinned.url === resolution?.url ? resolution : { ...resolution, url: pinned.url }; };',
    `const source = fs.readFileSync(${COMMAND_SOURCE_FD});`,
    "let resolvingDescriptorBare = false;",
    "const resolveBareFromDescriptor = (specifier, dependencyDirectoryUrl) => { resolvingDescriptorBare = true; try { return require.resolve(specifier, { paths: [fileURLToPath(dependencyDirectoryUrl)] }); } finally { resolvingDescriptorBare = false; } };",
    "registerHooks({ resolve(specifier, context, nextResolve) {",
    "if (resolvingDescriptorBare) return nextResolve(specifier, context);",
    "if (specifier === target) return { url: target, shortCircuit: true };",
    "const entryImport = context.parentURL === target;",
    "const parentDependencyAncestorIndex = entryImport ? 0 : dependencyAncestorIndex(context.parentURL);",
    'const relativeImport = (entryImport || parentDependencyAncestorIndex >= 0) && (specifier.startsWith("./") || specifier.startsWith("../"));',
    "const pinRelativeSpecifier = () => {",
    "const parentDescriptorIndex = context.parentURL.startsWith(directoryUrl) ? -1 : dependencyDirectoryUrls.findIndex((dependencyDirectoryUrl) => context.parentURL.startsWith(dependencyDirectoryUrl));",
    "if (parentDescriptorIndex < -1) return null;",
    "const parentRootUrl = parentDescriptorIndex === -1 ? directoryUrl : dependencyDirectoryUrls[parentDescriptorIndex];",
    "const parentDirectoryWithinRoot = relative(fileURLToPath(parentRootUrl), dirname(fileURLToPath(context.parentURL)));",
    "const relativePath = normalize(join(parentDirectoryWithinRoot, specifier));",
    'if (relativePath === "" || (!relativePath.startsWith("../") && relativePath !== "..")) return new URL(relativePath || ".", parentRootUrl);',
    "if (parentDescriptorIndex >= serverDependencyAncestorCount) return null;",
    'const segments = relativePath.split("/");',
    'let ancestorLevels = 0; while (segments[ancestorLevels] === "..") ancestorLevels += 1;',
    "const targetAncestorIndex = parentDescriptorIndex + ancestorLevels;",
    "if (ancestorLevels < 1 || targetAncestorIndex < 0 || targetAncestorIndex >= serverDependencyAncestorCount) return null;",
    'return new URL(segments.slice(ancestorLevels).join("/") || ".", dependencyDirectoryUrls[targetAncestorIndex]);',
    "};",
    "const pinnedSpecifier = relativeImport ? pinRelativeSpecifier() : null;",
    'if (relativeImport && pinnedSpecifier === null) { const error = new Error("ACPX provider relative module escaped its verified package"); error.code = "ERR_ACPX_UNVERIFIED_MODULE"; throw error; }',
    'const lookupSpecifier = pinnedSpecifier === null ? specifier : context.conditions?.includes("require") ? fileURLToPath(pinnedSpecifier) : pinnedSpecifier.href;',
    "const snapshotImport = entryImport || parentDependencyAncestorIndex >= 0;",
    'const bareImport = snapshotImport && !isBuiltin(specifier) && !specifier.startsWith("./") && !specifier.startsWith("../") && !specifier.startsWith("/") && !specifier.includes(":");',
    "const filesystemLookup = snapshotImport && !isBuiltin(specifier);",
    "const lookupContext = entryImport && pinnedSpecifier === null && !isBuiltin(specifier) ? { ...context, parentURL: pinnedTarget } : context;",
    'const isMissingModuleError = (error) => error?.code === "MODULE_NOT_FOUND" || error?.code === "ERR_MODULE_NOT_FOUND";',
    "return guardSnapshotModuleLookup(process.platform, filesystemLookup, () => {",
    "try { return rememberDependencyAncestor(specifier, nextResolve(lookupSpecifier, lookupContext)); } catch (error) {",
    "if (!bareImport || !isMissingModuleError(error)) throw error;",
    "let dependencyError = error;",
    "for (let dependencyIndex = Math.max(0, parentDependencyAncestorIndex); dependencyIndex < dependencyDirectoryUrls.length; dependencyIndex += 1) {",
    "const dependencyDirectoryUrl = dependencyDirectoryUrls[dependencyIndex];",
    'try { const candidateResolution = context.conditions?.includes("require") ? nextResolve(resolveBareFromDescriptor(specifier, dependencyDirectoryUrl), context) : nextResolve(specifier, { ...context, parentURL: new URL("package.json", dependencyDirectoryUrl).href }); return rememberDependencyAncestor(specifier, candidateResolution); } catch (candidateError) {',
    "if (!isMissingModuleError(candidateError)) throw candidateError;",
    "dependencyError = candidateError;",
    "}",
    "}",
    "throw dependencyError;",
    "}",
    "});",
    "}, load(url, context, nextLoad) {",
    `if (url === target) return { format: ${JSON.stringify(format)}, source, shortCircuit: true };`,
    "const dependencyDescriptorIndex = dependencyDirectoryUrls.findIndex((dependencyDirectoryUrl) => url.startsWith(dependencyDirectoryUrl));",
    "const descriptorLookup = url.startsWith(directoryUrl) || dependencyDescriptorIndex >= 0;",
    "guardSnapshotModuleResolution(false, url, descriptorLookup);",
    "return guardSnapshotModuleLookup(process.platform, descriptorLookup, () => {",
    "if (!descriptorLookup) return nextLoad(url, context);",
    "const canonicalRootUrl = url.startsWith(directoryUrl) ? canonicalDirectoryUrl : canonicalDependencyDirectoryUrls[dependencyDescriptorIndex];",
    "let moduleFd;",
    'try { moduleFd = fs.openSync(fileURLToPath(url), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch { const error = new Error("ACPX provider module could not be opened without following its final component"); error.code = "ERR_ACPX_UNVERIFIED_MODULE"; throw error; }',
    "try {",
    "const metadataBefore = fs.fstatSync(moduleFd, { bigint: true });",
    `if (!metadataBefore.isFile() || metadataBefore.size > BigInt(${MAX_AGENT_COMMAND_BYTES})) { const error = new Error("ACPX provider module is not a bounded regular file"); error.code = "ERR_ACPX_UNVERIFIED_MODULE"; throw error; }`,
    'const openedUrl = pathToFileURL(fs.realpathSync(privateSnapshot ? fileURLToPath(url) : "/proc/self/fd/" + moduleFd)).href;',
    'if (typeof canonicalRootUrl !== "string" || !openedUrl.startsWith(canonicalRootUrl)) { const error = new Error("ACPX provider module escaped descriptor-pinned ancestry"); error.code = "ERR_ACPX_UNVERIFIED_MODULE"; throw error; }',
    "const packageFormat = url.startsWith(directoryUrl) ? serverPackageFormat : dependencyAncestorFormats[dependencyDescriptorIndex];",
    "const hintedFormat = descriptorFormatByUrl.get(url) || context.format;",
    "const extension = extname(fileURLToPath(url));",
    'const moduleFormat = extension === ".mjs" ? "module" : extension === ".cjs" ? "commonjs" : extension === ".json" ? "json" : extension === ".node" ? "addon" : extension === ".js" ? (hintedFormat === "module" || hintedFormat === "commonjs" ? hintedFormat : packageFormat) : hintedFormat;',
    'if (moduleFormat !== "module" && moduleFormat !== "commonjs" && moduleFormat !== "json") { const error = new Error("ACPX provider module format is not supported by descriptor-pinned loading"); error.code = "ERR_ACPX_UNVERIFIED_MODULE"; throw error; }',
    "const admittedModuleBytes = Number(metadataBefore.size);",
    "const moduleBuffer = Buffer.alloc(admittedModuleBytes + 1);",
    "let moduleBytesRead = 0;",
    "while (moduleBytesRead < moduleBuffer.length) { const bytesRead = fs.readSync(moduleFd, moduleBuffer, moduleBytesRead, moduleBuffer.length - moduleBytesRead, moduleBytesRead); if (bytesRead === 0) break; moduleBytesRead += bytesRead; }",
    "const moduleSource = moduleBuffer.subarray(0, moduleBytesRead);",
    "const metadataAfter = fs.fstatSync(moduleFd, { bigint: true });",
    "verifySnapshotBytes(fileURLToPath(url), moduleSource);",
    `if (moduleSource.length > ${MAX_AGENT_COMMAND_BYTES} || moduleSource.length !== admittedModuleBytes || BigInt(moduleSource.length) !== metadataAfter.size || metadataBefore.dev !== metadataAfter.dev || metadataBefore.ino !== metadataAfter.ino || metadataBefore.size !== metadataAfter.size || metadataBefore.mtimeNs !== metadataAfter.mtimeNs || metadataBefore.ctimeNs !== metadataAfter.ctimeNs) { const error = new Error("ACPX provider module changed while it was read"); error.code = "ERR_ACPX_UNVERIFIED_MODULE"; throw error; }`,
    "return { format: moduleFormat, source: moduleSource, shortCircuit: true };",
    "} finally { fs.closeSync(moduleFd); }",
    "});",
    "} });",
    "import(target).catch((error) => { console.error(error); process.exitCode = 1; });",
  ].join("");
}

export function guardSnapshotModuleLookup<T>(
  platform: NodeJS.Platform,
  filesystemLookup: boolean,
  lookup: () => T,
  privateSnapshot = false,
): T {
  if (platform !== "linux" && !(platform === "darwin" && privateSnapshot) && filesystemLookup) {
    throw new Error(
      "ACPX provider relative module loading requires Linux descriptor-pinned paths",
    );
  }
  return lookup();
}

/** Refuse filesystem modules that are not reached through a retained directory. */
export function guardSnapshotModuleResolution(
  builtin: boolean,
  resolvedUrl: unknown,
  descriptorAuthorized: boolean,
): void {
  if (
    !builtin &&
    typeof resolvedUrl === "string" &&
    resolvedUrl.startsWith("file:") &&
    !descriptorAuthorized
  ) {
    const error = new Error(
      "ACPX provider module escaped descriptor-pinned ancestry",
    );
    Object.assign(error, { code: "ERR_ACPX_UNVERIFIED_MODULE" });
    throw error;
  }
}

/** Locate a module URL within the command directory or retained ancestry. */
export function snapshotDescriptorAncestorIndex(
  resolvedUrl: unknown,
  commandDirectoryUrl: string,
  dependencyDirectoryUrls: readonly string[],
): number {
  if (typeof resolvedUrl !== "string") return -1;
  if (resolvedUrl.startsWith(commandDirectoryUrl)) return 0;
  return dependencyDirectoryUrls.findIndex((dependencyDirectoryUrl) =>
    resolvedUrl.startsWith(dependencyDirectoryUrl),
  );
}

/** Classify a canonical resolution and repin it to its retained descriptor. */
export function snapshotDescriptorResolution(
  resolvedUrl: unknown,
  commandDirectoryUrl: string,
  dependencyDirectoryUrls: readonly string[],
  canonicalCommandDirectoryUrl: string,
  canonicalDependencyDirectoryUrls: readonly string[],
): { url: string; ancestorIndex: number } | null {
  if (typeof resolvedUrl !== "string") return null;
  const descriptorIndex = snapshotDescriptorAncestorIndex(
    resolvedUrl,
    commandDirectoryUrl,
    dependencyDirectoryUrls,
  );
  if (descriptorIndex >= 0) {
    return { url: resolvedUrl, ancestorIndex: descriptorIndex };
  }
  if (
    canonicalDependencyDirectoryUrls.length !==
      dependencyDirectoryUrls.length ||
    !canonicalCommandDirectoryUrl.startsWith("file:") ||
    canonicalDependencyDirectoryUrls.some(
      (canonicalUrl) =>
        typeof canonicalUrl !== "string" || !canonicalUrl.startsWith("file:"),
    ) ||
    resolvedUrl.startsWith(new URL("../", commandDirectoryUrl).href)
  ) {
    return null;
  }
  if (resolvedUrl.startsWith(canonicalCommandDirectoryUrl)) {
    return {
      url:
        commandDirectoryUrl +
        resolvedUrl.slice(canonicalCommandDirectoryUrl.length),
      ancestorIndex: 0,
    };
  }
  const ancestorIndex = canonicalDependencyDirectoryUrls.findIndex(
    (canonicalUrl) => resolvedUrl.startsWith(canonicalUrl),
  );
  if (ancestorIndex < 0) return null;
  return {
    url:
      dependencyDirectoryUrls[ancestorIndex]! +
      resolvedUrl.slice(
        canonicalDependencyDirectoryUrls[ancestorIndex]!.length,
      ),
    ancestorIndex,
  };
}

function executableFormat(
  relativeCommand: string,
  packageType: unknown,
  agent: string,
): AcpxCommandFormat {
  const extension = extname(relativeCommand);
  if (extension === ".mjs") return "module";
  if (extension === ".cjs") return "commonjs";
  if (extension === ".js") {
    if (packageType === undefined || packageType === "commonjs") {
      return "commonjs";
    }
    if (packageType === "module") return "module";
  }
  throw new Error(`ACPX ${agent} package exposes an unsupported executable`);
}

function packageModuleFormat(packageType: unknown): AcpxCommandFormat {
  return packageType === "module" ? "module" : "commonjs";
}

function fileIdentity(metadata: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): VerifiedAcpxCommandIdentity {
  return {
    device: metadata.dev.toString(),
    inode: metadata.ino.toString(),
    size: metadata.size.toString(),
    modifiedNanoseconds: metadata.mtimeNs.toString(),
    changedNanoseconds: metadata.ctimeNs.toString(),
  };
}

function directoryIdentity(metadata: {
  dev: bigint;
  ino: bigint;
}): VerifiedAcpxDirectoryIdentity {
  return {
    device: metadata.dev.toString(),
    inode: metadata.ino.toString(),
  };
}

function sameDirectoryIdentity(
  left: VerifiedAcpxDirectoryIdentity,
  right: VerifiedAcpxDirectoryIdentity,
): boolean {
  return left.device === right.device && left.inode === right.inode;
}

function sameIdentity(
  left: VerifiedAcpxCommandIdentity,
  right: VerifiedAcpxCommandIdentity,
): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.modifiedNanoseconds === right.modifiedNanoseconds &&
    left.changedNanoseconds === right.changedNanoseconds
  );
}

function oneExecutable(value: unknown, agent: string): string {
  const candidates =
    typeof value === "string"
      ? [value]
      : typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.values(value).filter(
            (candidate): candidate is string => typeof candidate === "string",
          )
        : [];
  const unique = Array.from(new Set(candidates));
  if (
    unique.length !== 1 ||
    unique[0]!.length === 0 ||
    unique[0]!.includes("\0") ||
    isAbsolute(unique[0]!)
  ) {
    throw new Error(
      `ACPX ${agent} package must expose one relative executable`,
    );
  }
  return unique[0]!;
}

function isInside(parent: string, child: string): boolean {
  const relativePath = relative(resolve(parent), resolve(child));
  return (
    relativePath.length > 0 &&
    relativePath !== ".." &&
    !relativePath.startsWith(
      `..${process.platform === "win32" ? "\\" : "/"}`,
    ) &&
    !isAbsolute(relativePath)
  );
}

function isInsideOrEqual(parent: string, child: string): boolean {
  return resolve(parent) === resolve(child) || isInside(parent, child);
}

/** Verify the installed platform artifacts without starting a billable session. */
export async function probeAcpxClaudeInstallation(model: string): Promise<void> {
  const installation = await verifyQualifiedAcpxInstallation(resolveQualifiedAcpxProfile("claude", model));
  const lease = await installation.openCommand();
  await lease.close();
}

export async function probeAcpxGrokInstallation(model: string): Promise<void> {
  await verifyQualifiedAcpxInstallation(resolveQualifiedAcpxProfile("grok", model));
}

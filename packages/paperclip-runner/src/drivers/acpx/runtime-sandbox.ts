import { kimiManagedConfiguration } from "./kimi-config.js";
import { kimiInstructionBinding } from "./kimi-instructions.js";
import { acpxInstructionsAdmissionError } from "./admission-diagnostics.js";
import { AGENT_OBSERVABILITY_ENV_KEYS, codexObservabilityToml } from "../agent-observability.js";
import { piProviderConfiguration } from "./pi-provider-config.js";
import { CERTIFICATE_ENVIRONMENT_KEYS, configuredEnvironmentKeys } from "../../configured-environment.js";
import { COPILOT_SYSTEM_INSTRUCTIONS_FILE } from "./copilot-profile.js";
import { preparedHarnessHome, preconfiguredHomeEnvironment, preconfiguredIdentityEnvironment, preconfiguredLaunchEnvironment, usesPreconfiguredHome } from "../preconfigured-home.js";
import { randomBytes } from "node:crypto";
import {
  constants,
  fstatSync,
  lstatSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import {
  lstat,
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  resolve,
} from "node:path";

import { createSanitizedAcpxSpawnInput } from "./environment.js";
import { ANTIGRAVITY_CLI_TOKEN_DIR } from "./antigravity-auth.js";
import { antigravityUsePaidCredits } from "./antigravity-swarm-route.js";
import { cursorInstructionBinding } from "./cursor-instructions.js";
import { CLAUDE_SELF_SCHEDULING_TOOLS, claudePaperclipPermissionRules } from "./permission-policy.js";
import type { QualifiedAcpxAgent } from "./qualified-profiles.js";
import {
  resolveAcpxRuntimeRoot,
  type AcpxRecoveryBinding,
} from "./recovery-identity.js";
import { ensurePrivateDirectory, isInside, prepareHarnessStateSessionRoot, syncDirectory } from "../harness-state-directory.js";

const PRIVATE_FILE_MODE = 0o600;
const MAX_SANDBOX_ENVIRONMENT_BYTES = 512 * 1024;
const MAX_WORKSPACE_RECORD_BYTES = 64 * 1024;
const MAX_PROVIDER_INSTRUCTIONS_BYTES = 32 * 1024;

export interface AcpxRuntimeSandbox {
  root: string;
  stateDirectory: string;
  homeDirectory: string;
  configDirectory: string;
  dataDirectory: string;
  cacheDirectory: string;
  agentHomeDirectory: string;
  workspaceRecordPath: string;
  initializeOwnedConfiguration?: () => Promise<void>;
  launchEnvironment: Readonly<NodeJS.ProcessEnv>;
  persistedEnvironment: Readonly<NodeJS.ProcessEnv>;
  /** The host sandbox must protect these runtime/config paths from tools. */
  protectedPaths: readonly string[];
  harnessStateRoot?: string;
}

/** A recovered workspace pinned until the provider process is admitted. */
export interface AcpxRecoveryWorkspaceLease {
  readonly path: string;
  assertHeld(): void;
  close(): Promise<void>;
}

export interface AcpxRecoveryWorkspaceReadDependencies {
  /** Internal seam for racing a parent-directory replacement in tests. */
  afterRuntimeRootPinned?: () => Promise<void>;
}

/** Read the private workspace binding used to reopen one exact ACPX session. */
export async function readAcpxRecoveryWorkspace(
  input: {
    runtimeDirectory: string;
    normalizedSessionId: string;
  },
  dependencies: AcpxRecoveryWorkspaceReadDependencies = {},
): Promise<AcpxRecoveryWorkspaceLease> {
  const runtimeRoot = await resolveAcpxRuntimeRoot(
    input.runtimeDirectory,
    input.normalizedSessionId,
  );
  const namespace = dirname(runtimeRoot);
  let physicalNamespace: string;
  let physicalRuntimeRoot: string;
  try {
    const [namespaceMetadata, rootMetadata] = await Promise.all([
      lstat(namespace),
      lstat(runtimeRoot),
    ]);
    if (
      namespaceMetadata.isSymbolicLink() ||
      !namespaceMetadata.isDirectory() ||
      rootMetadata.isSymbolicLink() ||
      !rootMetadata.isDirectory()
    ) {
      throw new Error("invalid recovery directory");
    }
    [physicalNamespace, physicalRuntimeRoot] = await Promise.all([
      realpath(namespace),
      realpath(runtimeRoot),
    ]);
  } catch {
    throw new Error("ACPX recovery runtime directory is unavailable");
  }
  if (!isInside(physicalNamespace, physicalRuntimeRoot)) {
    throw new Error("ACPX recovery runtime directory escaped its namespace");
  }

  let namespaceHandle: FileHandle | null = null;
  let rootHandle: FileHandle | null = null;
  let workspaceHandle: FileHandle | null = null;
  try {
    namespaceHandle = await openPinnedDirectory(physicalNamespace);
    rootHandle = await openPinnedDirectory(physicalRuntimeRoot);
    assertPinnedDirectory(
      physicalNamespace,
      physicalNamespace,
      namespaceHandle,
      "ACPX recovery namespace changed during admission",
    );
    assertPinnedDirectory(
      physicalRuntimeRoot,
      physicalRuntimeRoot,
      rootHandle,
      "ACPX recovery runtime directory changed during admission",
    );
    await dependencies.afterRuntimeRootPinned?.();

    const recordPath = join(physicalRuntimeRoot, "workspace");
    let recordHandle: FileHandle;
    try {
      assertPinnedDirectory(
        physicalRuntimeRoot,
        physicalRuntimeRoot,
        rootHandle,
        "ACPX recovery runtime directory changed before record open",
      );
      recordHandle = await open(
        recordPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
    } catch {
      throw new Error("ACPX recovery workspace record is unavailable");
    }
    try {
      assertPinnedDirectory(
        physicalRuntimeRoot,
        physicalRuntimeRoot,
        rootHandle,
        "ACPX recovery runtime directory changed during record open",
      );
      const before = await recordHandle.stat({ bigint: true });
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        before.size < 2n ||
        before.size > BigInt(MAX_WORKSPACE_RECORD_BYTES)
      ) {
        throw new Error("ACPX recovery workspace record is invalid");
      }
      assertPinnedFile(recordPath, before);
      const bytes = await readFile(recordHandle);
      const after = await recordHandle.stat({ bigint: true });
      if (
        bytes.length !== Number(before.size) ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs
      ) {
        throw new Error("ACPX recovery workspace record changed while read");
      }
      assertPinnedFile(recordPath, after);
      assertPinnedDirectory(
        physicalRuntimeRoot,
        physicalRuntimeRoot,
        rootHandle,
        "ACPX recovery runtime directory changed while record was read",
      );

      const workspace = bytes.toString("utf8").replace(/\n$/, "");
      if (!workspace || /[\u0000\r\n]/.test(workspace)) {
        throw new Error("ACPX recovery workspace record is invalid");
      }
      let physicalWorkspace: string;
      try {
        physicalWorkspace = await realpath(workspace);
        workspaceHandle = await openPinnedDirectory(physicalWorkspace);
      } catch {
        throw new Error("ACPX recovery workspace is unavailable");
      }
      if (physicalWorkspace === dirname(physicalWorkspace)) {
        throw new Error("ACPX recovery workspace is not a non-root directory");
      }
      if (!namespaceHandle || !rootHandle || !workspaceHandle) {
        throw new Error("ACPX recovery workspace handles are unavailable");
      }
      const pinnedNamespace = namespaceHandle;
      const pinnedRoot = rootHandle;
      const pinnedWorkspace = workspaceHandle;
      let closed = false;
      const lease: AcpxRecoveryWorkspaceLease = {
        path: physicalWorkspace,
        assertHeld() {
          if (closed) throw new Error("ACPX recovery workspace lease is closed");
          assertPinnedDirectory(
            physicalNamespace,
            physicalNamespace,
            pinnedNamespace,
            "ACPX recovery namespace changed before provider admission",
          );
          assertPinnedDirectory(
            physicalRuntimeRoot,
            physicalRuntimeRoot,
            pinnedRoot,
            "ACPX recovery runtime directory changed before provider admission",
          );
          assertPinnedDirectory(
            physicalWorkspace,
            physicalWorkspace,
            pinnedWorkspace,
            "ACPX recovery workspace changed before provider admission",
          );
        },
        async close() {
          if (closed) return;
          closed = true;
          await closeRecoveryHandles([
            pinnedWorkspace,
            pinnedRoot,
            pinnedNamespace,
          ]);
        },
      };
      lease.assertHeld();
      namespaceHandle = null;
      rootHandle = null;
      workspaceHandle = null;
      return lease;
    } finally {
      await recordHandle.close();
    }
  } finally {
    await closeRecoveryHandles([
      workspaceHandle,
      rootHandle,
      namespaceHandle,
    ]);
  }
}

async function openPinnedDirectory(path: string): Promise<FileHandle> {
  return await open(
    path,
    constants.O_RDONLY |
      (constants.O_DIRECTORY ?? 0) |
      (constants.O_NOFOLLOW ?? 0),
  );
}

function assertPinnedDirectory(
  path: string,
  expectedPhysicalPath: string,
  handle: FileHandle,
  message: string,
): void {
  try {
    const descriptor = fstatSync(handle.fd, { bigint: true });
    const entry = lstatSync(path, { bigint: true });
    if (
      !descriptor.isDirectory() ||
      entry.isSymbolicLink() ||
      !entry.isDirectory() ||
      !sameBigIntFile(descriptor, entry) ||
      realpathSync(path) !== expectedPhysicalPath
    ) {
      throw new Error(message);
    }
  } catch (error) {
    if (error instanceof Error && error.message === message) throw error;
    throw new Error(message);
  }
}

function assertPinnedFile(path: string, descriptor: BigIntStats): void {
  let entry: BigIntStats;
  try {
    entry = lstatSync(path, { bigint: true });
  } catch {
    throw new Error("ACPX recovery workspace record changed while read");
  }
  if (
    entry.isSymbolicLink() ||
    !entry.isFile() ||
    !sameBigIntFile(descriptor, entry)
  ) {
    throw new Error("ACPX recovery workspace record changed while read");
  }
}

function sameBigIntFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function closeRecoveryHandles(
  handles: readonly (FileHandle | null)[],
): Promise<void> {
  const results = await Promise.allSettled(
    handles
      .filter((handle): handle is FileHandle => handle !== null)
      .map((handle) => handle.close()),
  );
  const errors = results
    .filter(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected",
    )
    .map((result) => result.reason);
  if (errors.length > 0) {
    throw new AggregateError(errors, "Failed to close ACPX recovery handles");
  }
}

export interface AcpxProviderRuntimePolicy {
  /** Task execution policy, independent of provider permission auto-approval. */
  readOnly: boolean;
  /** Assigned, verified skill roots. Never taken from ambient provider config. */
  readRoots?: readonly string[];
  systemInstructions?: string;
  protectedPaths?: readonly string[];
}

/** Prepare the private filesystem and environment visible to an ACPX agent. */
export async function prepareAcpxRuntimeSandbox(input: {
  binding: AcpxRecoveryBinding;
  agent: QualifiedAcpxAgent;
  environment?: NodeJS.ProcessEnv;
  /** Public operations on the runner-owned Paperclip MCP bridge only. */
  tools?: readonly Readonly<Record<string, unknown>>[];
  providerPolicy?: AcpxProviderRuntimePolicy;
  platform?: NodeJS.Platform;
}): Promise<AcpxRuntimeSandbox> {
  if (input.agent === "pi" && (input.providerPolicy === undefined || typeof input.providerPolicy.readOnly !== "boolean")) {
    throw new Error("Pi admission requires an explicit task execution policy");
  }
  const policy = await validateProviderPolicy(input.providerPolicy, input.agent);
  const expectedRoot = input.binding.runtimeRoot;
  if (resolve(expectedRoot) !== expectedRoot) {
    throw new Error("ACPX runtime root must be an absolute normalized path");
  }
  const acpxDirectory = dirname(expectedRoot);
  const runtimeDirectory = dirname(acpxDirectory);
  if (basename(acpxDirectory) !== "acpx") {
    throw new Error("ACPX runtime root is outside its expected namespace");
  }
  const physicalRuntimeDirectory = await realpath(runtimeDirectory);
  const physicalAcpxDirectory = await ensurePrivateDirectory(
    acpxDirectory,
    physicalRuntimeDirectory,
  );
  const root = await ensurePrivateDirectory(
    expectedRoot,
    physicalAcpxDirectory,
  );
  const harnessState = await prepareAcpxHarnessStateRoot(input.binding);
  const stateRoot = harnessState?.root ?? root;
  const runtimeProtectedPaths = [physicalRuntimeDirectory, ...(harnessState ? [harnessState.directory] : [])];
  const stateDirectory = await ensurePrivateDirectory(
    join(stateRoot, "acpx-state"),
    stateRoot,
  );
  if (usesPreconfiguredHome(input.environment)) {
    if (input.agent !== "claude" && input.agent !== "codex") throw new Error("preconfigured_home_unsupported_provider");
    const preconfiguredEnv = preconfiguredLaunchEnvironment(input.environment, { acpxAgent: input.agent });
    const workspaceRecordPath = join(root, "workspace");
    await writePrivateFile(workspaceRecordPath, `${input.binding.workspacePath}\n`);
    const launchEnvironment = {
      ...createSanitizedAcpxSpawnInput(input.environment, input.agent).env,
      ...preconfiguredEnv,
      PAPERCLIP_ACPX_PROFILE: input.agent,
    };
    const { ACPX_CLAUDE_INCLUDE_USER_SETTINGS: _includeUserSettings, ...persistedPreconfigured } = preconfiguredEnv;
    return {
      root, stateDirectory, workspaceRecordPath,
      homeDirectory: preconfiguredEnv.HOME,
      configDirectory: preconfiguredEnv.XDG_CONFIG_HOME ?? join(preconfiguredEnv.HOME, ".config"),
      dataDirectory: preconfiguredEnv.XDG_DATA_HOME ?? join(preconfiguredEnv.HOME, ".local/share"),
      cacheDirectory: preconfiguredEnv.XDG_CACHE_HOME ?? join(preconfiguredEnv.HOME, ".cache"),
      agentHomeDirectory: input.agent === "claude"
        ? preconfiguredEnv.CLAUDE_CONFIG_DIR ?? join(preconfiguredEnv.HOME, ".claude")
        : preconfiguredEnv.CODEX_HOME ?? join(preconfiguredEnv.HOME, ".codex"),
      protectedPaths: Object.freeze([...runtimeProtectedPaths, ...policy.protectedPaths]),
      ...(harnessState ? { harnessStateRoot: harnessState.root } : {}),
      launchEnvironment: Object.freeze(launchEnvironment),
      persistedEnvironment: Object.freeze(persistedPreconfigured),
    };
  }
  const preparedHome = preparedHarnessHome(input.environment, input.agent);
  const preparedIdentity = preparedHome ? preconfiguredIdentityEnvironment(input.environment) : undefined;
  const workspaceRecordPath = join(root, "workspace");
  // Wait for every sibling directory/file operation to settle before throwing
  // so no background mkdir or writePrivateFile outlives a failed sandbox open.
  const sandboxResults = await Promise.allSettled([
    preparedHome
      ? Promise.resolve(preconfiguredHomeEnvironment(input.environment).HOME)
      : ensurePrivateDirectory(join(root, "home"), root),
    ensurePrivateDirectory(join(root, "config"), root),
    ensurePrivateDirectory(join(stateRoot, "data"), stateRoot),
    ensurePrivateDirectory(join(root, "cache"), root),
    preparedHome
      ? Promise.resolve(preparedHome)
      : ensurePrivateDirectory(join(stateRoot, `${input.agent}-home`), stateRoot),
    writePrivateFile(workspaceRecordPath, `${input.binding.workspacePath}\n`),
  ]);
  const failedSandboxOp = sandboxResults.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failedSandboxOp !== undefined) throw failedSandboxOp.reason;
  const homeDirectory = (sandboxResults[0] as PromiseFulfilledResult<string>).value;
  const configDirectory = (sandboxResults[1] as PromiseFulfilledResult<string>).value;
  const dataDirectory = (sandboxResults[2] as PromiseFulfilledResult<string>).value;
  const cacheDirectory = (sandboxResults[3] as PromiseFulfilledResult<string>).value;
  const agentHomeDirectory = (sandboxResults[4] as PromiseFulfilledResult<string>).value;
  const protectedPaths = Object.freeze([...new Set([...runtimeProtectedPaths, ...(preparedHome ? [preparedHome] : []), ...policy.protectedPaths])]);
  if (input.agent === "kimi") {
    await writePrivateFile(join(agentHomeDirectory, "config.toml"), kimiManagedConfiguration(input.binding.requestedModel));
  }
  if (input.agent === "pi") {
    const configuration = piProviderConfiguration(input.environment);
    if (configuration) await writePrivateFile(join(agentHomeDirectory, "models.json"), configuration.json);
  }
  const initializeOwnedConfiguration = input.agent === "claude" ? async () => {
    // ACP otherwise rewrites exact IDs (including user-entered model IDs) to
    // picker aliases such as "sonnet". Its supported availableModels setting
    // preserves our requested ID through selection and model verification.
    await writePrivateFile(
      join(agentHomeDirectory, "settings.json"),
      `${JSON.stringify({
        model: input.binding.requestedModel,
        availableModels: [input.binding.requestedModel],
        ...(input.binding.claudeEffort ? { effortLevel: input.binding.claudeEffort } : {}),
        permissions: {
          ...((input.binding.permissionMode === "approve-reads" || input.binding.permissionMode === "approve-paperclip")
            ? { allow: claudePaperclipPermissionRules(input.tools ?? [], input.binding.permissionMode) }
            : {}),
          deny: [...CLAUDE_SELF_SCHEDULING_TOOLS],
        },
      })}\n`,
    );
  } : input.agent === "antigravity" ? async () => {
    await writeAntigravityOwnedConfiguration(agentHomeDirectory, input.environment);
  } : undefined;
  if (input.agent === "grok") {
    // Native project rules merge with global rules. Ask rules win over project
    // allows, keeping operation approval at the runner's authenticated boundary.
    // Always-approve may otherwise be enabled by compatible project settings.
    // Even approve-all runs use one host decision per requested operation.
    const grokConfigResults = await Promise.allSettled([
      writePrivateFile(join(agentHomeDirectory, "config.toml"), [
        `disable_web_search = ${input.binding.grokDisableWebSearch === true}`,
        "[permission]",
        'ask = ["Bash", "Read", "Edit", "Grep", "MCPTool", "WebFetch", "WebSearch"]',
        "[ui]", 'permission_mode = "ask"',
        "[compat.claude]", "hooks = false", "mcps = false",
        "[compat.cursor]", "hooks = false", "mcps = false",
        "[managed_mcps]", "enabled = false", "gateway_tools_enabled = false",
        "[toolset.bash]", "login_shell_capture = false",
        "[shell_environment_policy]", 'exclude = ["XAI_API_KEY"]',
        "[subagents]", "enabled = true",
        "[workflows]", "enabled = false",
        "[goal]", "enabled = false", "",
      ].join("\n")),
      writePrivateFile(join(agentHomeDirectory, "requirements.toml"),
        `${input.binding.grokDisableWebSearch === true ? "disable_web_search = true\n" : ""}[ui]\ndisable_bypass_permissions_mode = true\n`),
    ]);
    const failedGrokConfig = grokConfigResults.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failedGrokConfig !== undefined) throw failedGrokConfig.reason;
  }
  if (input.agent === "pi") {
    await writePrivateFile(
      join(agentHomeDirectory, "settings.json"),
      `${JSON.stringify({
        quietStartup: true,
        defaultProjectTrust: "never",
        enableInstallTelemetry: false,
      })}\n`,
    );
  }
  if (input.agent === "copilot") {
    await writePrivateFile(join(agentHomeDirectory, "config.json"), `${JSON.stringify({
      autoUpdate: false,
      trustedFolders: [],
      disableAllHooks: true,
      memory: false,
      ide: { autoConnect: false, openDiffOnEdit: false },
    })}\n`);
  }
  if (input.agent === "codex") {
    const taskEnvironmentKeys = configuredEnvironmentKeys(input.environment);
    await writePrivateFile(
      join(agentHomeDirectory, "config.toml"),
      [
        // Codex shell snapshots serialize the provider process environment.
        // The ACPX sidecar receives a short-lived managed credential only so
        // it can authenticate the provider; that value must never become
        // durable runtime state. Keep this identical to the proven native
        // Codex isolation policy: broader shell-environment filtering can
        // also affect provider startup and belongs at the launch boundary.
        ...(input.environment?.PAPERCLIP_OBSERVABILITY_CODEX_CONFIG ? [codexObservabilityToml(JSON.parse(input.environment.PAPERCLIP_OBSERVABILITY_CODEX_CONFIG))] : []),
        "[features]",
        "shell_snapshot = false",
        ...(input.environment?.PAPERCLIP_AGENT_KEY_ID || taskEnvironmentKeys.length > 0 ? [
          "[shell_environment_policy]", 'inherit = "all"', "ignore_default_excludes = true",
          `include_only = ${JSON.stringify([...new Set([
            "PATH", "HOME", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TEMP", "TMP", "CODEX_HOME",
            "PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_AGENT_PUBLIC_KEY", "PAPERCLIP_AGENT_PRIVATE_KEY",
            // Certificate-trust names stay inheritable for execution-side injection.
            ...CERTIFICATE_ENVIRONMENT_KEYS,
            ...taskEnvironmentKeys,
            // Unselected provider/config secrets keep Codex's default shell exclusions;
            // only Paperclip's scoped API token is required by Bash/curl skills.
            ...Object.keys(input.environment ?? {}).filter(key => !(AGENT_OBSERVABILITY_ENV_KEYS as readonly string[]).includes(key) && (key === "PAPERCLIP_API_KEY" || !/key|secret|token/i.test(key))),
          ])])}`,
        ] : []),
        "",
      ].join("\n"),
    );
  }

  const sanitizedSpawnInput = createSanitizedAcpxSpawnInput(
    input.environment,
    input.agent,
  );
  // The sanitizer deliberately returns an opaque, frozen launch boundary.
  // Build the sandbox-owned mutable copy only from that projected environment
  // before adding paths that were created and validated above.
  const launchEnvironment: NodeJS.ProcessEnv = {
    ...sanitizedSpawnInput.env,
  };
  Object.assign(launchEnvironment, {
    ...(preparedIdentity ?? {}),
    HOME: homeDirectory,
    XDG_CONFIG_HOME: configDirectory,
    XDG_DATA_HOME: dataDirectory,
    XDG_CACHE_HOME: cacheDirectory,
    PAPERCLIP_ACPX_PROFILE: input.agent,
    PAPERCLIP_ACPX_ISOLATED_CONTEXT: "1",
    ...(input.agent === "kimi" ? { KIMI_CODE_HOME: agentHomeDirectory, PAPERCLIP_KIMI_INSTRUCTIONS: kimiInstructionBinding(policy.systemInstructions).payload } : {}),
    ...(input.agent === "antigravity" ? {
      GEMINI_HOME: agentHomeDirectory,
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    } : {}),
    ...(input.agent === "grok" ? { GROK_HOME: agentHomeDirectory, NO_BROWSER: "1", GROK_DISABLE_AUTOUPDATER: "1" } : {}),
    ...(input.agent === "pi"
      ? {
          PI_CODING_AGENT_DIR: agentHomeDirectory,
          PI_SKIP_VERSION_CHECK: "1",
          PI_TELEMETRY: "0",
          PAPERCLIP_PI_READ_ONLY: policy.readOnly ? "1" : "0",
          PAPERCLIP_PI_READ_ROOTS: JSON.stringify(policy.readRoots),
          PAPERCLIP_PI_PROTECTED_ROOTS: JSON.stringify(protectedPaths),
          PAPERCLIP_PI_SYSTEM_INSTRUCTIONS: policy.systemInstructions,
        }
      : {}),
    ...(input.agent === "cursor"
      ? {
          CURSOR_CONFIG_DIR: agentHomeDirectory,
          CURSOR_DATA_DIR: dataDirectory,
          AGENT_CLI_CREDENTIAL_STORE: "memory",
          NO_OPEN_BROWSER: "1",
          NODE_DISABLE_COMPILE_CACHE: "1",
          PAPERCLIP_CURSOR_INSTRUCTIONS: cursorInstructionBinding(policy.systemInstructions).payload,
        }
      : {}),
    ...(input.agent === "copilot"
      ? {
          COPILOT_HOME: agentHomeDirectory,
          COPILOT_CACHE_HOME: cacheDirectory,
          COPILOT_AUTO_UPDATE: "false",
          COPILOT_ALLOW_ALL: "false",
          COPILOT_DISABLE_TERMINAL_TITLE: "true",
          NO_COLOR: "1",
          // COPILOT_PKG_CACHE_HOME belongs to the per-spawn immutable command
          // lease. Reusing a persistent extraction cache invalidates its proof.
        }
      : {}),
    ...(input.agent === "claude"
      ? { CLAUDE_CONFIG_DIR: agentHomeDirectory }
      : {}),
    ...(input.agent === "codex"
      ? {
          CODEX_HOME: agentHomeDirectory,
          NO_BROWSER: "1",
          ...(launchEnvironment.CODEX_API_KEY ||
          launchEnvironment.OPENAI_API_KEY
            ? { DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }) }
            : {}),
        }
      : {}),
  });
  if (input.agent === "antigravity" && (input.platform ?? process.platform) === "linux") {
    await installAntigravityToolMemoryPreference(homeDirectory, launchEnvironment);
  }
  validateEnvironmentSize(launchEnvironment);
  const persistedEnvironment = Object.fromEntries(
    Object.entries(launchEnvironment).filter(
      ([name, value]) =>
        typeof value === "string" && isPersistableEnvironmentName(name),
    ),
  );
  return {
    root,
    stateDirectory,
    homeDirectory,
    configDirectory,
    dataDirectory,
    cacheDirectory,
    agentHomeDirectory,
    workspaceRecordPath,
    ...(harnessState ? { harnessStateRoot: harnessState.root } : {}),
    ...(initializeOwnedConfiguration ? { initializeOwnedConfiguration } : {}),
    protectedPaths,
    launchEnvironment: Object.freeze({ ...launchEnvironment }),
    persistedEnvironment: Object.freeze(persistedEnvironment),
  };
}

async function prepareAcpxHarnessStateRoot(
  binding: AcpxRecoveryBinding,
): Promise<{ directory: string; root: string } | null> {
  const expected = binding.harnessStateRoot;
  if (expected === undefined) return null;
  if (resolve(expected) !== expected || basename(dirname(expected)) !== "acpx") {
    throw new Error("ACPX harness state root is outside its expected namespace");
  }
  const directory = dirname(dirname(expected));
  if (directory === binding.workspacePath || isInside(directory, binding.workspacePath)
    || isInside(binding.workspacePath, directory)) {
    throw new Error("Harness state directory must not overlap the ACPX workspace");
  }
  const prepared = await prepareHarnessStateSessionRoot(directory, "acpx", basename(expected));
  if (prepared.root !== expected) throw new Error("ACPX harness state root changed during preparation");
  return prepared;
}

async function validateProviderPolicy(policy: AcpxProviderRuntimePolicy | undefined, agent: QualifiedAcpxAgent): Promise<{
  readOnly: boolean; readRoots: string[]; protectedPaths: string[]; systemInstructions: string;
}> {
  if (policy !== undefined && typeof policy.readOnly !== "boolean") throw new Error("Provider task execution policy is invalid");
  const paths = async (values: readonly string[] | undefined, requireExisting: boolean): Promise<string[]> => {
    if (values !== undefined && (!Array.isArray(values) || values.length > 128)) throw new Error("Provider runtime paths are invalid");
    return await Promise.all((values ?? []).map(async (value) => {
      if (typeof value !== "string" || !isAbsolute(value) || value === dirname(value) || /[\0\r\n]/.test(value)) throw new Error("Provider runtime path is invalid");
      const normalized = resolve(value);
      return requireExisting ? await realpath(normalized) : normalized;
    }));
  };
  const systemInstructions = policy?.systemInstructions ?? "";
  if (typeof systemInstructions !== "string" || systemInstructions.includes("\0")) throw acpxInstructionsAdmissionError("Provider runtime instructions are invalid");
  if (agent === "pi" && Buffer.byteLength(systemInstructions) > MAX_PROVIDER_INSTRUCTIONS_BYTES) throw acpxInstructionsAdmissionError("Provider runtime instructions exceed their bounded size");
  return {
    readOnly: policy?.readOnly ?? true,
    readRoots: await paths(policy?.readRoots, true),
    protectedPaths: await paths(policy?.protectedPaths, false),
    systemInstructions,
  };
}

/** Call only while the host owns the provider lifetime lease, before launch. */
export async function refreshCopilotSystemInstructions(
  sandbox: Pick<AcpxRuntimeSandbox, "agentHomeDirectory">,
  instructions: string,
): Promise<void> {
  if (instructions.includes("\0") || Buffer.byteLength(instructions) > MAX_PROVIDER_INSTRUCTIONS_BYTES) {
    throw acpxInstructionsAdmissionError("Provider runtime instructions exceed their bounded size");
  }
  // Native Copilot reloads this file on session/load. Empty text clears old text.
  await writePrivateFile(
    join(sandbox.agentHomeDirectory, COPILOT_SYSTEM_INSTRUCTIONS_FILE),
    `${instructions}\n`,
  );
}

async function writePrivateFile(
  filePath: string,
  value: string,
): Promise<void> {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length < 1 || bytes.length > 64 * 1024) {
    throw new Error("ACPX sandbox file exceeds its bounded size");
  }
  const temporaryPath = `${filePath}.tmp-${randomBytes(12).toString("hex")}`;
  let handle: FileHandle;
  try {
    handle = await open(
      temporaryPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      PRIVATE_FILE_MODE,
    );
  } catch {
    throw new Error("ACPX sandbox file could not be opened without links");
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new Error("ACPX sandbox path is not a file");
    await handle.chmod(PRIVATE_FILE_MODE);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    await rename(temporaryPath, filePath);
    await syncDirectory(dirname(filePath));
    return;
  } finally {
    bytes.fill(0);
    await handle.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
  }
}

function asPlainJsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function readPrivateJsonRecord(filePath: string): Promise<Record<string, unknown>> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return {};
    throw error;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) return {};
    const raw = await handle.readFile("utf8");
    try {
      return asPlainJsonRecord(JSON.parse(raw));
    } catch {
      return {};
    }
  } finally {
    await handle.close();
  }
}

async function writeAntigravityOwnedConfiguration(
  agentHomeDirectory: string,
  environment: NodeJS.ProcessEnv | undefined,
): Promise<void> {
  const profile = await ensurePrivateDirectory(join(agentHomeDirectory, "antigravity-acp"), agentHomeDirectory);
  const method = environment?.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET?.trim() ? "oauth-personal" : "gemini-api-key";
  await writePrivateFile(join(profile, "settings.json"), `${JSON.stringify({ auth: { type: method } })}\n`);
  if (method !== "oauth-personal") return;

  const usePaidCredits = antigravityUsePaidCredits(environment);
  const cliProfile = await ensurePrivateDirectory(join(agentHomeDirectory, ANTIGRAVITY_CLI_TOKEN_DIR), agentHomeDirectory);
  await writePrivateFile(join(cliProfile, "settings.json"), `${JSON.stringify({ useG1Credits: usePaidCredits })}\n`);

  const configDirectory = await ensurePrivateDirectory(join(agentHomeDirectory, "config"), agentHomeDirectory);
  const configPath = join(configDirectory, "config.json");
  const existingConfig = await readPrivateJsonRecord(configPath);
  const existingUserSettings = asPlainJsonRecord(existingConfig.userSettings);
  await writePrivateFile(
    configPath,
    `${JSON.stringify({
      ...existingConfig,
      userSettings: { ...existingUserSettings, useAiCredits: usePaidCredits },
    })}\n`,
  );
}

const ANTIGRAVITY_TOOL_OOM_SCRIPT_NAME = ".paperclip-tool-oom.sh";
const ANTIGRAVITY_TOOL_OOM_SCRIPT =
  "{ printf '1000\\n' > /proc/self/oom_score_adj; } 2>/dev/null || true\n";

/**
 * Prefer shell tool subprocesses over the Antigravity CLI as Linux OOM victims.
 * The native `agy` binary does not read bash/zsh startup files, so it keeps its
 * inherited `oom_score_adj` (0) while `run_command` shells raise theirs to 1000.
 */
async function installAntigravityToolMemoryPreference(
  homeDirectory: string,
  launchEnvironment: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    const scriptPath = join(homeDirectory, ANTIGRAVITY_TOOL_OOM_SCRIPT_NAME);
    await writePrivateFile(scriptPath, ANTIGRAVITY_TOOL_OOM_SCRIPT);
    if (launchEnvironment.BASH_ENV === undefined) {
      launchEnvironment.BASH_ENV = scriptPath;
    }
    for (const rcName of [".bashrc", ".zshenv"] as const) {
      const rcPath = join(homeDirectory, rcName);
      const exists = await lstat(rcPath).then(
        () => true,
        (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
      );
      if (!exists) {
        await writePrivateFile(rcPath, ANTIGRAVITY_TOOL_OOM_SCRIPT);
      }
    }
  } catch {
    // Keep launch available if the optional tool OOM preference hook cannot be written.
  }
}

function validateEnvironmentSize(environment: NodeJS.ProcessEnv): void {
  const bytes = Object.entries(environment).reduce(
    (total, [name, value]) =>
      total + Buffer.byteLength(name) + Buffer.byteLength(value ?? ""),
    0,
  );
  if (bytes > MAX_SANDBOX_ENVIRONMENT_BYTES) {
    throw new Error("ACPX launch environment exceeds its bounded size");
  }
}

function isPersistableEnvironmentName(name: string): boolean {
  return (
    /^(?:PATH|LANG|LANGUAGE|TZ|TMPDIR|TEMP|TMP|LC_[A-Z0-9_]{1,32})$/.test(
      name,
    ) ||
    /^(?:HOME|USER|LOGNAME|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME)$/.test(name) ||
    /^(?:PAPERCLIP_ACPX_PROFILE|PAPERCLIP_ACPX_ISOLATED_CONTEXT)$/.test(name) ||
    /^(?:PI_CODING_AGENT_DIR|PI_SKIP_VERSION_CHECK|PI_TELEMETRY)$/.test(name) ||
    /^(?:CURSOR_CONFIG_DIR|CURSOR_DATA_DIR|AGENT_CLI_CREDENTIAL_STORE|NO_OPEN_BROWSER|NODE_DISABLE_COMPILE_CACHE)$/.test(name) ||
    /^(?:COPILOT_HOME|COPILOT_CACHE_HOME|COPILOT_AUTO_UPDATE|COPILOT_ALLOW_ALL|COPILOT_DISABLE_TERMINAL_TITLE|NO_COLOR)$/.test(name) ||
    /^(?:GEMINI_HOME|AGY_ACP_FORCE_FILE_STORAGE|AGY_CLI_FORCE_FILE_TOKEN_STORAGE|AGY_CLI_DISABLE_AUTO_UPDATE)$/.test(name) ||
    /^(?:CLAUDE_CONFIG_DIR|CODEX_HOME|NO_BROWSER|DEFAULT_AUTH_REQUEST|PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME)$/.test(
      name,
    )
  );
}

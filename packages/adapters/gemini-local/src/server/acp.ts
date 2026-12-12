import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
  AdapterExecutionContext,
  AdapterExecutionResult,
} from "@paperclipai/adapter-utils";
import {
  ensureAdapterExecutionTargetCommandResolvable,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetCwd,
  runAdapterExecutionTargetShellCommand,
} from "@paperclipai/adapter-utils/execution-target";
import {
  DEFAULT_ACP_ENGINE_MODE,
  DEFAULT_ACP_ENGINE_NON_INTERACTIVE_PERMISSIONS,
  DEFAULT_ACP_ENGINE_PERMISSION_MODE,
  DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS,
} from "@paperclipai/adapter-utils/acpx-engine/constants";
import type {
  AcpxEngineExecutorOptions,
  AcpxRemoteManagedHomeContext,
  AcpxRemoteManagedHomeResult,
} from "@paperclipai/adapter-utils/acpx-engine/execute";
import {
  asNumber,
  asString,
  commandPathCandidates,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";
import { createWorkspaceRestoreTeardown } from "@paperclipai/adapter-utils/workspace-restore-teardown";
import { DEFAULT_GEMINI_LOCAL_MODEL } from "../index.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const packageRootDir = path.resolve(moduleDir, "../..");
const MIN_ACP_NODE_VERSION = "24.11.0";

export type GeminiExecutionEngine = "cli" | "acp";

export interface GeminiEngineSelection {
  engine: GeminiExecutionEngine;
  explicit: boolean;
  unavailableReason?: string;
}

type GeminiEngineResolutionInput =
  Pick<AdapterExecutionContext, "config"> &
  Partial<Pick<AdapterExecutionContext, "executionTarget" | "executionTransport">>;

type GeminiAcpExecutorOptions = Omit<
  AcpxEngineExecutorOptions,
  "adapterType" | "moduleDir" | "packageRootDir"
>;

type GeminiAcpExecutor = (ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult>;

function normalizeEngine(value: unknown): GeminiEngineSelection {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "acp") return { engine: "acp", explicit: true };
  if (raw === "cli") return { engine: "cli", explicit: true };
  return { engine: "acp", explicit: false };
}

export function resolveGeminiExecutionEngine(config: Record<string, unknown>): GeminiEngineSelection {
  return normalizeEngine(config.engine);
}

export async function resolveGeminiExecutionEngineForRun(
  input: GeminiEngineResolutionInput,
): Promise<GeminiEngineSelection> {
  const selection = normalizeEngine(input.config.engine);
  // Engine availability must never change the agent's execution or permission contract.
  if (selection.engine === "cli") return selection;
  const unavailable = (reason: string): GeminiEngineSelection => ({
    ...selection,
    unavailableReason: `${reason} Repair the ACP setup, or explicitly set engine=cli to use the CLI engine.`,
  });

  const reason = await geminiAcpUnavailableReason(input);
  return reason ? unavailable(reason) : selection;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

export function buildGeminiAcpConfig(config: Record<string, unknown>): Record<string, unknown> {
  const configuredAgentCommand = firstNonEmptyString(config.agentCommand, config.acpAgentCommand);
  const configuredGeminiCommand = firstNonEmptyString(config.command);
  const agentCommand = configuredAgentCommand ?? (configuredGeminiCommand ? `${configuredGeminiCommand} --acp` : undefined);
  const stateDir = firstNonEmptyString(config.stateDir, config.acpStateDir);
  const mode = firstNonEmptyString(config.mode, config.acpMode) ?? DEFAULT_ACP_ENGINE_MODE;
  const permissionMode =
    firstNonEmptyString(config.permissionMode, config.acpPermissionMode) ??
    DEFAULT_ACP_ENGINE_PERMISSION_MODE;
  const nonInteractivePermissions =
    firstNonEmptyString(config.nonInteractivePermissions, config.acpNonInteractivePermissions) ??
    DEFAULT_ACP_ENGINE_NON_INTERACTIVE_PERMISSIONS;
  const warmHandleIdleMs =
    config.warmHandleIdleMs ??
    config.acpWarmHandleIdleMs ??
    DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS;

  const next: Record<string, unknown> = {
    ...config,
    agent: "gemini",
    mode,
    permissionMode,
    nonInteractivePermissions,
    warmHandleIdleMs,
    ...(agentCommand ? { agentCommand } : {}),
    ...(stateDir ? { stateDir } : {}),
  };
  const model = asString(next.model, "").trim();
  if (!model || model === DEFAULT_GEMINI_LOCAL_MODEL) delete next.model;
  return next;
}

/**
 * Host skills dir the shared engine materializes this run's Gemini skills into.
 * Derived here — inside the adapter boundary — from the same generic `config`
 * the engine reads (`config.env.HOME` else the process home), so the remote seam
 * ships exactly the dir the engine's `prepareGeminiSkillRuntime` prepared without
 * the engine having to hand a Gemini-specific path across the seam.
 */
function resolveGeminiSkillsHome(config: Record<string, unknown>): string {
  const envConfig = parseObject(config.env);
  const configuredHome =
    typeof envConfig.HOME === "string" && envConfig.HOME.trim().length > 0
      ? path.resolve(envConfig.HOME.trim())
      : os.homedir();
  return path.join(configuredHome, ".gemini", "skills");
}

/**
 * Gemini remote managed-home seed for the runner-backed remote sandbox ACP lane.
 * Mirrors the Gemini CLI lane (`gemini-local/execute.ts`): set `HOME` to the
 * managed runtime root, ship the prepared skills dir as the `skills` asset,
 * `cp -a` it into `$HOME/.gemini/skills` in-sandbox, and — only when an API key
 * is present — pre-select the api-key auth in `$HOME/.gemini/settings.json`
 * (Gemini refuses headless runs without a persisted auth selection).
 *
 * The seed never writes key bytes: the key is only read as a boolean signal to
 * decide whether to persist the auth-method selector. Gemini has no credential
 * copy-back. The teardown hook therefore only syncs the sandbox workspace back to
 * the host; it does not touch credentials.
 */
async function prepareGeminiRemoteManagedHome(
  input: AcpxRemoteManagedHomeContext,
): Promise<AcpxRemoteManagedHomeResult> {
  const { env, runId, onLog, executionTarget } = input;
  // Fail-open workspace sync-back for every exit path (mirrors the Gemini CLI
  // lane's restore-hook finally and the Codex ACP seam's teardown). Gemini has no
  // credential copy-back, so the teardown only syncs the sandbox workspace back to
  // the host. A restore miss is logged and never fails the run.
  const registerWorkspaceSyncBack = (
    stagedRuntime: AcpxRemoteManagedHomeResult["stagedRuntime"],
  ): AcpxRemoteManagedHomeResult["teardown"] =>
    createWorkspaceRestoreTeardown({
      stagedRuntime,
      onLog,
      startMessage: "[paperclip] Restoring workspace changes from the sandbox.\n",
      failurePrefix: "[paperclip] Gemini ACP teardown workspace restore failed",
    });
  const geminiSkillsHome = resolveGeminiSkillsHome(input.config);
  const stagedRuntime = await input.stage(
    geminiSkillsHome
      ? [{ key: "skills", localDir: geminiSkillsHome, followSymlinks: true }]
      : [],
  );

  // Managed HOME = the per-run runtime root. `useRemoteProcessSession` already
  // guarantees a sandbox (managed-home) target, so the runtime root replaces the
  // image home for this run.
  const managedRemoteHomeDir = stagedRuntime.runtimeRootDir;
  if (!managedRemoteHomeDir) {
    // No runtime root resolved — leave HOME as-is (host fallback) and skip the
    // in-sandbox seed; nothing to remap onto. The workspace still staged, so the
    // sync-back teardown still applies.
    return { stagedRuntime, teardown: registerWorkspaceSyncBack(stagedRuntime) };
  }
  env.HOME = managedRemoteHomeDir;

  const shellOptions = {
    cwd: stagedRuntime.workspaceRemoteDir ?? input.workspaceLocalDir,
    env,
    timeoutSec: Math.max(input.timeoutSec, 15),
    graceSec: 20,
    onLog,
  };

  // Copy the shipped skills into $HOME/.gemini/skills so the CLI finds them under
  // the managed home.
  const remoteSkillsAssetDir = stagedRuntime.assetDirs.skills;
  if (remoteSkillsAssetDir) {
    const remoteSkillsDir = path.posix.join(managedRemoteHomeDir, ".gemini", "skills");
    await runAdapterExecutionTargetShellCommand(
      runId,
      executionTarget,
      `mkdir -p ${JSON.stringify(path.posix.dirname(remoteSkillsDir))} && rm -rf ${JSON.stringify(remoteSkillsDir)} && cp -a ${JSON.stringify(remoteSkillsAssetDir)} ${JSON.stringify(remoteSkillsDir)}`,
      shellOptions,
    );
  }

  // Pre-select api-key auth (file-only; no key bytes) so headless Gemini does not
  // fail with "Invalid auth method selected". Only the credential's PRESENCE is
  // used as a signal — no key bytes are written to settings.json.
  //
  // The presence check reads ONLY the resolved run `env` — the credential state
  // this seam actually provisions into the sandbox (adapter-config env + resolved
  // secret refs, repointed onto the in-sandbox HOME). A key that exists only in
  // the host `process.env` is NOT a reliable signal: the remote sandbox does not
  // inherit the host environment, so persisting a `gemini-api-key` selector off a
  // host-only key would start headless Gemini with an auth method whose credential
  // is unavailable in-sandbox and fail authentication. We therefore select api-key
  // auth only when the key is present in the run env that reaches the sandbox. An
  // existing settings.json (user-shipped via workspace) is left untouched.
  const hasGeminiApiKey = Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
  if (hasGeminiApiKey) {
    const remoteSettingsPath = path.posix.join(managedRemoteHomeDir, ".gemini", "settings.json");
    const authSettingsJson = JSON.stringify({
      selectedAuthType: "gemini-api-key",
      security: { auth: { selectedType: "gemini-api-key" } },
    });
    await runAdapterExecutionTargetShellCommand(
      runId,
      executionTarget,
      `mkdir -p ${JSON.stringify(path.posix.dirname(remoteSettingsPath))} && { [ -f ${JSON.stringify(remoteSettingsPath)} ] || printf '%s' ${JSON.stringify(authSettingsJson)} > ${JSON.stringify(remoteSettingsPath)}; }`,
      shellOptions,
    );
  }

  return { stagedRuntime, teardown: registerWorkspaceSyncBack(stagedRuntime) };
}

function withGeminiAcpDefaults(options: GeminiAcpExecutorOptions): AcpxEngineExecutorOptions {
  return {
    prepareRemoteManagedHome: prepareGeminiRemoteManagedHome,
    ...options,
    adapterType: "gemini_local",
    moduleDir,
    packageRootDir,
  };
}

export function createGeminiAcpExecutor(options: GeminiAcpExecutorOptions = {}): GeminiAcpExecutor {
  let executor: GeminiAcpExecutor | null = null;
  return async (ctx) => {
    let currentExecutor = executor;
    if (!currentExecutor) {
      const { createAcpxEngineExecutor } = await import("@paperclipai/adapter-utils/acpx-engine/execute");
      currentExecutor = createAcpxEngineExecutor(withGeminiAcpDefaults(options));
      executor = currentExecutor;
    }
    return currentExecutor({
      ...ctx,
      config: buildGeminiAcpConfig(ctx.config),
    });
  };
}

function parseVersion(version: string): [number, number, number] {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function nodeVersionMeetsGeminiAcpMinimum(version = process.version): boolean {
  const [major, minor, patch] = parseVersion(version);
  const [minMajor, minMinor, minPatch] = parseVersion(MIN_ACP_NODE_VERSION);
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

async function pathExists(candidate: string): Promise<boolean> {
  return fs.access(candidate).then(() => true).catch(() => false);
}

function hasPathSeparator(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function firstShellToken(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("'") || trimmed.startsWith("\"")) return null;
  return trimmed.split(/\s+/, 1)[0] ?? null;
}

async function findCommandOnPath(
  binName: string,
  pathValue = process.env.PATH ?? "",
  pathExt = process.env.PATHEXT,
): Promise<string | null> {
  for (const segment of pathValue.split(path.delimiter)) {
    if (!segment) continue;
    for (const candidate of commandPathCandidates(segment, binName, { env: { PATHEXT: pathExt }, includeBareName: true })) {
      if (await pathExists(candidate)) return candidate;
    }
  }
  return null;
}

function resolveConfigPath(config: Record<string, unknown>): string {
  const envConfig = parseObject(config.env);
  return typeof envConfig.PATH === "string" && envConfig.PATH.trim().length > 0
    ? envConfig.PATH
    : process.env.PATH ?? "";
}

function resolveConfigPathExt(config: Record<string, unknown> | undefined): string | undefined {
  const envConfig = parseObject(config?.env);
  return typeof envConfig.PATHEXT === "string" && envConfig.PATHEXT.trim().length > 0
    ? envConfig.PATHEXT
    : process.env.PATHEXT;
}

async function commandIsResolvable(
  command: string,
  pathValue = process.env.PATH ?? "",
  input?: GeminiEngineResolutionInput,
): Promise<boolean> {
  const token = firstShellToken(command);
  if (!token) return true;
  const target = readAdapterExecutionTarget({
    executionTarget: input?.executionTarget,
    legacyRemoteExecution: input?.executionTransport?.remoteExecution,
  });
  if (target?.kind === "remote") {
    try {
      await ensureAdapterExecutionTargetCommandResolvable(
        token,
        target,
        resolveAdapterExecutionTargetCwd(target, asString(input?.config.cwd, ""), process.cwd()),
        target.transport === "ssh" ? { PATH: process.env.PATH } : {},
      );
      return true;
    } catch {
      return false;
    }
  }
  if (path.isAbsolute(token) || hasPathSeparator(token)) return pathExists(token);
  return (await findCommandOnPath(token, pathValue, resolveConfigPathExt(input?.config))) !== null;
}

function resolveGeminiAcpCommand(config: Record<string, unknown>): string {
  const configured = firstNonEmptyString(config.agentCommand, config.acpAgentCommand);
  if (configured) return configured;
  const geminiCommand = firstNonEmptyString(config.command) ?? "gemini";
  return `${geminiCommand} --acp`;
}

function sandboxTargetHasProcessSessionBridge(
  target: ReturnType<typeof readAdapterExecutionTarget>,
): boolean {
  return target?.kind === "remote" && target.transport === "sandbox" && Boolean(target.runner);
}

async function geminiAcpUnavailableReason(
  input: GeminiEngineResolutionInput,
): Promise<string | null> {
  const target = readAdapterExecutionTarget({
    executionTarget: input.executionTarget,
    legacyRemoteExecution: input.executionTransport?.remoteExecution,
  });
  const managedSsh = target?.kind === "remote" && target.transport === "ssh"
    && target.spec.useHostAuth === false && Boolean(input.config.managedAiConnection);
  if (target?.kind === "remote" && !sandboxTargetHasProcessSessionBridge(target) && !managedSsh) {
    if (target.transport === "sandbox") {
      return "Gemini ACP requires a bidirectional remote process target; this sandbox exposes only one-shot command execution.";
    }
    return "Gemini ACP requires an agent-managed SSH account; host authentication is supported by the CLI engine.";
  }
  if (!nodeVersionMeetsGeminiAcpMinimum()) {
    return `Node ${process.version} (${process.execPath}) does not satisfy Gemini ACP's Node >=${MIN_ACP_NODE_VERSION} prerequisite.`;
  }
  const command = resolveGeminiAcpCommand(input.config);
  if (!(await commandIsResolvable(command, resolveConfigPath(input.config), input))) {
    return `Gemini ACP command is not available: ${command}.`;
  }
  return null;
}

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

async function hasLocalGeminiCredentialFile(envConfig: Record<string, unknown>): Promise<boolean> {
  // GEMINI_CLI_HOME is forwarded only when explicitly configured. The shared
  // ACP engine does not inherit this variable from the server environment.
  const home = firstNonEmptyString(envConfig.GEMINI_CLI_HOME, envConfig.HOME) ?? os.homedir();
  for (const name of ["oauth_creds.json", "gemini-credentials.json"]) {
    const credentialPath = path.join(path.resolve(home), ".gemini", name);
    try {
      const stat = await fs.stat(credentialPath);
      if (!stat.isFile() || stat.size === 0) continue;
      await fs.access(credentialPath, fs.constants.R_OK);
      return true;
    } catch {
      // Missing or unreadable files are not a credential signal. Never read
      // credential contents; Gemini remains responsible for authentication.
    }
  }
  return false;
}

export async function testGeminiAcpEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const target = ctx.executionTarget ?? null;
  const targetIsRemote = target?.kind === "remote";

  checks.push({
    code: "gemini_engine_selected",
    level: "info",
    message: "Execution engine selected: ACP.",
    hint: "Set engine=cli to use the existing Gemini CLI lane.",
  });

  if (targetIsRemote) {
    checks.push({
      code: "gemini_acp_remote_target",
      level: "info",
      message: "Gemini ACP will run against the remote execution environment.",
      hint: "Remote ACP requires a bidirectional process target such as SSH or Paperclip's sandbox process-session bridge.",
    });
  }

  const cwd = asString(config.cwd, process.cwd());
  try {
    await fs.mkdir(cwd, { recursive: true });
    checks.push({
      code: "gemini_acp_cwd_valid",
      level: "info",
      message: `Working directory is valid: ${cwd}`,
    });
  } catch (err) {
    checks.push({
      code: "gemini_acp_cwd_invalid",
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
  }

  checks.push({
    code: nodeVersionMeetsGeminiAcpMinimum() ? "gemini_acp_node_supported" : "gemini_acp_node_unsupported",
    level: nodeVersionMeetsGeminiAcpMinimum() ? "info" : "error",
    message: nodeVersionMeetsGeminiAcpMinimum()
      ? `Node ${process.version} satisfies ACP runtime requirements.`
      : `Node ${process.version} (${process.execPath}) does not satisfy ACP runtime requirements.`,
    hint: nodeVersionMeetsGeminiAcpMinimum()
      ? undefined
      : `Run Gemini ACP with Node >=${MIN_ACP_NODE_VERSION} or switch engine=cli.`,
  });

  const command = resolveGeminiAcpCommand(config);
  const commandResolvable = await commandIsResolvable(command, resolveConfigPath(config), {
    config,
    executionTarget: ctx.executionTarget,
  });
  checks.push({
    code: commandResolvable ? "gemini_acp_command_resolvable" : "gemini_acp_command_missing",
    level: commandResolvable ? "info" : "error",
    message: commandResolvable
      ? `Gemini ACP command is executable: ${command}`
      : `Gemini ACP command is not available: ${command}`,
    hint: commandResolvable
      ? undefined
      : "Install the Gemini CLI with ACP support, or set agentCommand to a valid Gemini ACP server command.",
  });

  const envConfig = parseObject(config.env);
  const considerHostEnv = !targetIsRemote;
  const hasGca = envConfig.GOOGLE_GENAI_USE_GCA === "true" || (considerHostEnv && process.env.GOOGLE_GENAI_USE_GCA === "true");
  const configGeminiApiKey = envConfig.GEMINI_API_KEY;
  const hostGeminiApiKey = considerHostEnv ? process.env.GEMINI_API_KEY : undefined;
  const configGoogleApiKey = envConfig.GOOGLE_API_KEY;
  const hostGoogleApiKey = considerHostEnv ? process.env.GOOGLE_API_KEY : undefined;
  if (
    isNonEmpty(configGeminiApiKey) ||
    isNonEmpty(hostGeminiApiKey) ||
    isNonEmpty(configGoogleApiKey) ||
    isNonEmpty(hostGoogleApiKey) ||
    hasGca
  ) {
    const source = hasGca
      ? "Google account login (GCA)"
      : isNonEmpty(configGeminiApiKey) || isNonEmpty(configGoogleApiKey)
        ? "adapter config env"
        : "server environment";
    checks.push({
      code: "gemini_acp_credentials_detected",
      level: "info",
      message: "Gemini credentials are set for ACP authentication.",
      detail: `Detected in ${source}.`,
    });
  } else if (!targetIsRemote && await hasLocalGeminiCredentialFile(envConfig)) {
    checks.push({
      code: "gemini_acp_credentials_detected",
      level: "info",
      message: "A local Gemini credential file was detected.",
      detail: "Detected in the configured Gemini home. Credential validity has not been verified.",
    });
  } else if (!targetIsRemote) {
    checks.push({
      code: "gemini_acp_credentials_not_detected",
      level: "warn",
      message: "No Gemini ACP credentials were detected.",
      hint: "Set GEMINI_API_KEY / GOOGLE_API_KEY, enable Google account auth, or run `gemini auth login` before starting a Gemini ACP agent.",
    });
  }

  const mode = firstNonEmptyString(config.mode, config.acpMode) ?? DEFAULT_ACP_ENGINE_MODE;
  const warmHandleIdleMs = asNumber(
    config.warmHandleIdleMs ?? config.acpWarmHandleIdleMs,
    DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS,
  );
  checks.push({
    code: "gemini_acp_runtime_scaffold",
    level: "info",
    message: "Gemini ACP runtime execution is available through the shared ACP engine.",
    detail: `mode=${mode}; warmHandleIdleMs=${warmHandleIdleMs}`,
  });

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}

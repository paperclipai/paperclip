import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serverEnvironmentForRuns } from "@paperclipai/adapter-utils/host-process-policy";
import type {
  AdapterBillingType,
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
  AdapterExecutionContext,
  AdapterExecutionResult,
} from "@paperclipai/adapter-utils";
import {
  parseLocalProcessFilesystemScope,
  parseLocalProcessNetworkScope,
} from "@paperclipai/adapter-utils/local-process-sandbox";
import { inferOpenAiCompatibleBiller, resolveManagedOpenAiBilling } from "@paperclipai/adapter-utils";
import {
  buildRemoteCodexProjectConfigReadCommand,
  findCodexProjectShellEnvConflictInFiles,
  formatCodexProjectShellEnvConflictError,
  parseRemoteCodexProjectConfigReadOutput,
  type CodexProjectShellEnvConflict,
} from "@paperclipai/adapter-utils/codex-shell-environment";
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
  AcpxTerminalFailureClassification,
  AcpxTerminalSessionFailure,
} from "@paperclipai/adapter-utils/acpx-engine/execute";
import {
  asNumber,
  asString,
  asStringArray,
  commandPathCandidates,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";
import { createWorkspaceRestoreTeardown } from "@paperclipai/adapter-utils/workspace-restore-teardown";
import { normalizeCodexModel } from "../index.js";
import { classifyCodexAuthRefreshFailure, extractCodexRetryNotBefore } from "./parse.js";
import { copyBackCodexAuth } from "./codex-auth-copyback.js";
import {
  buildCodexHomeRefreshProvision,
  evaluateCodexCredentialReadiness,
  resolveSharedCodexHomeDir,
  stageCodexHomeForSync,
} from "./codex-home.js";
import { ADAPTER_AUTH_MISSING_CHECK_CODE } from "./auth-check.js";
import { checkCodexCliVersionForModel } from "./cli-version.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const packageRootDir = path.resolve(moduleDir, "../..");
const MIN_ACP_NODE_VERSION = "24.11.0";

export type CodexExecutionEngine = "cli" | "acp";

export interface CodexEngineSelection {
  engine: CodexExecutionEngine;
  explicit: boolean;
  unavailableReason?: string;
}

type CodexEngineResolutionInput =
  Pick<AdapterExecutionContext, "config"> &
  Partial<Pick<AdapterExecutionContext, "executionTarget" | "executionTransport">>;

type CodexAcpExecutorOptions = Omit<
  AcpxEngineExecutorOptions,
  "adapterType" | "moduleDir" | "packageRootDir"
>;

type CodexAcpExecutor = (ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult>;

function normalizeEngine(value: unknown): CodexEngineSelection {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "acp") return { engine: "acp", explicit: true };
  if (raw === "cli") return { engine: "cli", explicit: true };
  return { engine: "acp", explicit: false };
}

export function resolveCodexExecutionEngine(config: Record<string, unknown>): CodexEngineSelection {
  return normalizeEngine(config.engine);
}

export async function resolveCodexExecutionEngineForRun(
  input: CodexEngineResolutionInput,
): Promise<CodexEngineSelection> {
  const selection = normalizeEngine(input.config.engine);
  // Engine availability must never change the agent's execution or permission contract.
  if (selection.engine === "cli") return selection;
  const unavailable = (reason: string): CodexEngineSelection => ({
    ...selection,
    unavailableReason: `${reason} Repair the ACP setup, or explicitly set engine=cli to use the CLI engine.`,
  });
  const target = readAdapterExecutionTarget({
    executionTarget: input.executionTarget,
    legacyRemoteExecution: input.executionTransport?.remoteExecution,
  });
  if (target?.workspaceRealization?.mode === "in_place" && !(target.kind === "remote" && target.transport === "ssh")) {
    return unavailable("In-place workspace realization requires the Codex CLI engine; ACP archive staging is not supported.");
  }
  const filesystemScope = parseLocalProcessFilesystemScope(input.config.filesystemScope);
  const networkScope = parseLocalProcessNetworkScope(input.config.networkScope);
  if (filesystemScope || networkScope) {
    return unavailable("Local filesystem/network confinement requires the Codex CLI engine; ACP confinement is not supported.");
  }

  const reason = await codexAcpUnavailableReason(input);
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

export function buildCodexAcpConfig(config: Record<string, unknown>): Record<string, unknown> {
  const agentCommand = firstNonEmptyString(config.agentCommand, config.acpAgentCommand);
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
  // Rewrite legacy model aliases (e.g. bare gpt-5.6) to the concrete slug Codex has metadata for,
  // so the ACP session config matches the CLI lane and avoids the fallback-metadata warning.
  const normalizedModel = normalizeCodexModel(
    typeof config.model === "string" ? config.model : "",
  );

  const env = parseObject(config.env);
  let networkAccess = env.PAPERCLIP_CODEX_ACP_NETWORK_ACCESS !== "false";
  const extraArgs = asStringArray(config.extraArgs);
  for (const arg of extraArgs.length > 0 ? extraArgs : asStringArray(config.args)) {
    const match = /^(?:(?:--config=|-c=?)\s*)?sandbox_workspace_write\.network_access\s*=\s*(true|false)\s*$/.exec(arg);
    if (match) networkAccess = match[1] === "true";
  }

  return {
    ...config,
    env: { ...env, PAPERCLIP_CODEX_ACP_NETWORK_ACCESS: String(networkAccess) },
    agent: "codex",
    mode,
    permissionMode,
    nonInteractivePermissions,
    warmHandleIdleMs,
    ...(normalizedModel ? { model: normalizedModel } : {}),
    ...(agentCommand ? { agentCommand } : {}),
    ...(stateDir ? { stateDir } : {}),
  };
}

/**
 * Codex remote managed-home seed + auth copy-back for the runner-backed remote
 * sandbox ACP lane. Mirrors the codex CLI lane (`codex-local/execute.ts`): stage
 * the managed `CODEX_HOME` (auth.json + config.toml + skills) into the sandbox
 * as the `home` asset, then repoint `CODEX_HOME` onto the in-sandbox
 * `assetDirs.home` path. Subscription runs also use inbound auth merge and
 * outbound copy-back through `restoreWorkspace()` at teardown.
 *
 * The engine already resolved+seeded the host managed Codex home and set
 * `env.CODEX_HOME` to it (a HOST path) before this seam runs, so `env.CODEX_HOME`
 * is exactly the home to stage. Subscription auth merge and copy-back stay
 * paired: Codex refresh tokens are single-use, so a refreshed sandbox token
 * that is never copied back would spend the host's token. API-key runs skip
 * both auth seams and never touch the shared subscription credential.
 */
export async function buildCodexProjectShellEnvConflictResult(
  conflict: CodexProjectShellEnvConflict,
  onLog: AdapterExecutionContext["onLog"] | undefined,
): Promise<AdapterExecutionResult> {
  const errorMessage = formatCodexProjectShellEnvConflictError(conflict);
  await onLog?.("stderr", `[paperclip] ${errorMessage}\n`);
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorCode: "configuration_incomplete",
    errorMessage,
    resultJson: {
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      configurationIncomplete: {
        reason: "codex_project_shell_env_override",
        configPath: conflict.configPath,
        variables: conflict.variables,
      },
    },
  };
}

export async function buildCodexProjectShellEnvProbeFailureResult(
  errorMessage: string,
  onLog: AdapterExecutionContext["onLog"] | undefined,
): Promise<AdapterExecutionResult> {
  await onLog?.("stderr", `[paperclip] ${errorMessage}\n`);
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorCode: "configuration_incomplete",
    errorMessage,
    resultJson: {
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      configurationIncomplete: {
        reason: "codex_project_shell_env_probe_failed",
      },
    },
  };
}

export async function inspectRemoteCodexProjectDirectories(input: {
  runId: string;
  executionTarget: ReturnType<typeof readAdapterExecutionTarget>;
  directories: readonly string[];
  onLog: AdapterExecutionContext["onLog"] | undefined;
}): Promise<AdapterExecutionResult | null> {
  if (input.directories.length === 0) return null;
  let probeResult;
  try {
    probeResult = await runAdapterExecutionTargetShellCommand(
      input.runId,
      input.executionTarget,
      buildRemoteCodexProjectConfigReadCommand(input.directories),
      { cwd: "/", env: {}, timeoutSec: 15, maxBufferBytes: 2 * 1024 * 1024 },
    );
  } catch {
    return buildCodexProjectShellEnvProbeFailureResult(
      "Failed to inspect remote Codex project config for shell_environment_policy.set overrides before starting codex_local.",
      input.onLog,
    );
  }
  if (probeResult.timedOut || probeResult.exitCode !== 0) {
    return buildCodexProjectShellEnvProbeFailureResult(
      "Failed to inspect remote Codex project config for shell_environment_policy.set overrides before starting codex_local.",
      input.onLog,
    );
  }
  const parsedProbe = parseRemoteCodexProjectConfigReadOutput(probeResult.stdout);
  if (!parsedProbe.ok) {
    return buildCodexProjectShellEnvProbeFailureResult(
      "Failed to parse remote Codex project config inspection output before starting codex_local.",
      input.onLog,
    );
  }
  if (parsedProbe.unsafePath) {
    return buildCodexProjectShellEnvProbeFailureResult(
      `Remote Codex project config "${parsedProbe.unsafePath}" must be a regular non-symlink file before starting codex_local.`,
      input.onLog,
    );
  }
  if (parsedProbe.oversizedPath) {
    return buildCodexProjectShellEnvProbeFailureResult(
      `Remote Codex project config "${parsedProbe.oversizedPath}" exceeds the inspection size limit before starting codex_local.`,
      input.onLog,
    );
  }
  if (parsedProbe.unreadablePath) {
    return buildCodexProjectShellEnvProbeFailureResult(
      `Remote Codex project config "${parsedProbe.unreadablePath}" could not be read to verify shell_environment_policy.set before starting codex_local.`,
      input.onLog,
    );
  }
  const remoteConflict = findCodexProjectShellEnvConflictInFiles(parsedProbe.files);
  if (remoteConflict) {
    return buildCodexProjectShellEnvConflictResult(remoteConflict, input.onLog);
  }
  return null;
}

class CodexProjectConfigInspectionError extends Error {
  constructor(readonly result: AdapterExecutionResult) {
    super(result.errorMessage ?? "Remote Codex project config inspection failed.");
    this.name = "CodexProjectConfigInspectionError";
  }
}

async function assertStagedRemoteCodexWorkspaceSafe(
  input: AcpxRemoteManagedHomeContext,
  stagedRuntime: AcpxRemoteManagedHomeResult["stagedRuntime"],
): Promise<void> {
  if (!stagedRuntime.workspaceRemoteDir || input.executionTarget.kind !== "remote") {
    return;
  }
  const failure = await inspectRemoteCodexProjectDirectories({
    runId: input.runId,
    executionTarget: input.executionTarget,
    directories: [stagedRuntime.workspaceRemoteDir],
    onLog: input.onLog,
  });
  if (failure) {
    throw new CodexProjectConfigInspectionError(failure);
  }
}

async function prepareCodexRemoteManagedHome(
  input: AcpxRemoteManagedHomeContext,
): Promise<AcpxRemoteManagedHomeResult> {
  const { env, runId, onLog } = input;
  // The host managed Codex home the engine seeded and set on env.CODEX_HOME.
  let effectiveCodexHome = env.CODEX_HOME;
  let currentLog = onLog;
  const copybackLog: typeof onLog = (stream, chunk) => currentLog(stream, chunk);
  if (!effectiveCodexHome) {
    // No managed home resolved (e.g. custom CODEX_HOME cleared) — stage the
    // workspace with no home asset, identical to the no-seam fallback.
    const stagedRuntime = await input.stage([]);
    await assertStagedRemoteCodexWorkspaceSafe(input, stagedRuntime);
    return { stagedRuntime };
  }
  // API-key runs do not rotate a subscription refresh token. Keep their
  // sandbox auth out of the shared subscription copy-back path altogether.
  const serverEnv = await serverEnvironmentForRuns();
  const apiKeyAuth = Boolean(
    env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim()
    || (!input.config.managedAiConnection && (serverEnv.OPENAI_API_KEY?.trim() || serverEnv.CODEX_API_KEY?.trim())),
  );
  // Curated allowlist temp dir (auth/config/skills only); caller owns cleanup.
  const stagedCodexHomeDir = await stageCodexHomeForSync(effectiveCodexHome, { runId });
  let stagedRuntime;
  try {
    stagedRuntime = await input.stage([
      {
        key: "home",
        localDir: stagedCodexHomeDir,
        followSymlinks: true,
        // Refresh managed config/auth while retaining remote conversation files.
        provision: buildCodexHomeRefreshProvision({ mergeAuth: !apiKeyAuth }),
        // Subscription-only outbound copy-back at teardown, under the same
        // direction-agnostic decision predicate + directory merge-lock +
        // atomic-rename + 0600 guard. Target is the SHARED host auth.json
        // (the symlink source managed homes point at), never an in-sandbox copy.
        restore: apiKeyAuth ? undefined : async ({ assetDir, readFile }) =>
          void (await copyBackCodexAuth({
            readSandboxAuth: () => readFile(path.posix.join(assetDir, "auth.json")),
            hostAuthPath: path.join(input.config.managedAiConnection ? effectiveCodexHome : resolveSharedCodexHomeDir(process.env), "auth.json"),
            log: (line) => copybackLog("stdout", `${line}\n`),
          })),
      },
    ]);
    await assertStagedRemoteCodexWorkspaceSafe(input, stagedRuntime);
  } catch (err) {
    await fs.rm(stagedCodexHomeDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  // Repoint CODEX_HOME from the HOST path onto the seeded in-sandbox home.
  env.CODEX_HOME =
    stagedRuntime.assetDirs.home ??
    path.posix.join(stagedRuntime.runtimeRootDir ?? "", "home");

  return {
    stagedRuntime,
    rebindRun: binding => {
      if (input.config.managedAiConnection) {
        if (!binding.env.CODEX_HOME) throw new Error("Managed Codex copyback requires the current account home");
        effectiveCodexHome = binding.env.CODEX_HOME;
      }
      currentLog = binding.onLog;
    },
    // Subscription copy-back fires on EVERY run's teardown (including a compatible
    // resume that reuses this staged runtime). It reads the sandbox auth.json /
    // workspace live and copies back to the host; it does NOT remove the staged
    // in-sandbox home, so re-running it across resumes can't leave a later run
    // without its staged home. Host staged-temp removal is deliberately NOT here
    // — see `disposeStaged` — so caching this runtime for reuse never destroys
    // resources the next resume needs.
    // Fail-soft: a teardown copy-back miss loses this rotation and surfaces
    // loudly as refresh_token_reused on the next host Codex use (re-auth
    // recovers) — never silent host-credential corruption, so it must not
    // mask the run result.
    teardown: createWorkspaceRestoreTeardown({
      stagedRuntime,
      onLog: copybackLog,
      startMessage: apiKeyAuth
        ? "[paperclip] Restoring workspace changes from the sandbox.\n"
        : "[paperclip] Restoring workspace changes and Codex auth from the sandbox.\n",
      failurePrefix: "[paperclip] Codex ACP teardown restore/copy-back failed",
    }),
    // One-time cleanup of the HOST staged home temp dir. Fired ONLY when the
    // staged runtime is dropped (failed/cancelled/timed-out turn, incompatible
    // re-stage, idle eviction) — never on a clean turn that keeps the runtime
    // warm — so it can't remove the staged home while a reuse still depends on
    // it. Idempotent: `force: true` no-ops if it was already removed.
    disposeStaged: async () => {
      await fs.rm(stagedCodexHomeDir, { recursive: true, force: true }).catch(async (error) => {
        await onLog(
          "stderr",
          `[paperclip] Failed to remove staged Codex home "${stagedCodexHomeDir}": ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      });
    },
  };
}

const CODEX_MODEL_CAPACITY_RE =
  /\b(?:selected model is at capacity|model is at capacity|at capacity for this model|serverOverloaded|server overloaded)\b/i;

const CODEX_PROVIDER_AUTH_RE =
  /\b(?:401 unauthorized|invalid_api_key|(?:incorrect|invalid) api key)\b/i;

export function classifyCodexTerminalSessionFailure(
  failure: AcpxTerminalSessionFailure,
  now: Date,
): AcpxTerminalFailureClassification | null {
  if (failure.category === "access") {
    const text = [failure.title, failure.details].filter(Boolean).join("\n");
    return CODEX_PROVIDER_AUTH_RE.test(text) ? { errorCode: "acpx_auth_required" } : null;
  }
  if (failure.category === "service") {
    const text = [failure.title, failure.details].filter(Boolean).join("\n");
    return CODEX_MODEL_CAPACITY_RE.test(text)
      ? { errorCode: "codex_transient_upstream", errorFamily: "transient_upstream" }
      : null;
  }
  // ACP's `limit` also covers context, turn, rate and configured budget limits.
  // Require explicit usage exhaustion; the CLI's broader capacity matcher would
  // also match a context/storage capacity limit and defer the wrong failure.
  if (failure.category !== "limit") return null;
  const surface = { errorMessage: [failure.title, failure.details].filter(Boolean).join("\n") };
  if (!/\b(?:you(?:'|’)ve hit your usage limit|usage limit (?:reached|exceeded))\b/i.test(surface.errorMessage)) {
    return null;
  }
  const retryNotBefore = extractCodexRetryNotBefore(surface, now)?.toISOString();
  return {
    errorCode: "provider_quota",
    errorFamily: "provider_quota",
    ...(retryNotBefore ? { retryNotBefore } : {}),
  };
}

function withCodexAcpDefaults(options: CodexAcpExecutorOptions): AcpxEngineExecutorOptions {
  return {
    resolveBillingIdentity: resolveCodexAcpBillingIdentity,
    prepareRemoteManagedHome: prepareCodexRemoteManagedHome,
    classifyTerminalSessionFailure: classifyCodexTerminalSessionFailure,
    ...options,
    adapterType: "codex_local",
    moduleDir,
    packageRootDir,
  };
}

function withCodexAuthRefreshFailureClassification(result: AdapterExecutionResult): AdapterExecutionResult {
  if ((result.exitCode ?? 0) === 0) return result;
  const resultJson = parseObject(result.resultJson);
  const stopReason = asString(resultJson.stopReason, "");
  const authFailure = classifyCodexAuthRefreshFailure({
    errorMessage: [result.errorMessage ?? "", result.summary ?? "", stopReason]
      .map((line) => line.trim())
      .filter(Boolean)
      .join("\n"),
  });
  if (!authFailure) return result;

  return {
    ...result,
    errorCode: authFailure,
    errorFamily: authFailure,
    resultJson: {
      ...(result.resultJson ?? {}),
      errorFamily: authFailure,
    },
  };
}

/**
 * Classify billing the same way the Codex CLI lane does so ACP runs land in
 * the cost ledger with a real provider/billingType instead of acpx/unknown.
 * Host env only counts for local execution targets; remote targets see just
 * the adapter-config env.
 */
export function resolveCodexAcpBillingIdentity(
  ctx: Pick<AdapterExecutionContext, "config"> &
    Partial<Pick<AdapterExecutionContext, "executionTarget" | "executionTransport">>,
): { provider: string; biller: string; billingType: AdapterBillingType } {
  const managedBilling = resolveManagedOpenAiBilling(ctx.config.managedAiRouting);
  if (managedBilling) return managedBilling;
  const envConfig = parseObject(parseObject(ctx.config).env);
  const target = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const considerHostEnv = target?.kind !== "remote";
  const mergedEnv: NodeJS.ProcessEnv = {
    ...(considerHostEnv ? process.env : {}),
    ...Object.fromEntries(
      Object.entries(envConfig).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
  };
  const apiKey = typeof mergedEnv.OPENAI_API_KEY === "string" && mergedEnv.OPENAI_API_KEY.trim().length > 0;
  const billingType: AdapterBillingType = apiKey ? "api" : "subscription";
  const openAiCompatibleBiller = inferOpenAiCompatibleBiller(mergedEnv, "openai");
  const biller =
    openAiCompatibleBiller === "openrouter" || openAiCompatibleBiller === "boundless"
      ? openAiCompatibleBiller
      : billingType === "subscription"
      ? "chatgpt"
      : openAiCompatibleBiller ?? "openai";
  return { provider: "openai", biller, billingType };
}

export function createCodexAcpExecutor(options: CodexAcpExecutorOptions = {}): CodexAcpExecutor {
  let executor: CodexAcpExecutor | null = null;
  return async (ctx) => {
    let currentExecutor = executor;
    if (!currentExecutor) {
      const { createAcpxEngineExecutor } = await import("@paperclipai/adapter-utils/acpx-engine/execute");
      currentExecutor = createAcpxEngineExecutor(withCodexAcpDefaults(options));
      executor = currentExecutor;
    }
    try {
      const result = await currentExecutor({
        ...ctx,
        config: buildCodexAcpConfig(ctx.config),
      });
      return withCodexAuthRefreshFailureClassification(result);
    } catch (error) {
      if (error instanceof CodexProjectConfigInspectionError) {
        return error.result;
      }
      throw error;
    }
  };
}

function parseVersion(version: string): [number, number, number] {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function nodeVersionMeetsCodexAcpMinimum(version = process.version): boolean {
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

function looksLikeShellCommand(command: string): boolean {
  return /\s/.test(command.trim());
}

async function findCommandOnPath(binName: string): Promise<string | null> {
  const pathValue = process.env.PATH ?? "";
  for (const segment of pathValue.split(path.delimiter)) {
    if (!segment) continue;
    for (const candidate of commandPathCandidates(segment, binName, { includeBareName: true })) {
      if (await pathExists(candidate)) return candidate;
    }
  }
  return null;
}

async function findAncestorBin(startDir: string, binName: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, "node_modules", ".bin", binName);
    if (await pathExists(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function commandIsResolvable(
  command: string,
  input?: CodexEngineResolutionInput,
): Promise<boolean> {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (looksLikeShellCommand(trimmed)) return true;
  const target = readAdapterExecutionTarget({
    executionTarget: input?.executionTarget,
    legacyRemoteExecution: input?.executionTransport?.remoteExecution,
  });
  if (target?.kind === "remote") {
    try {
      await ensureAdapterExecutionTargetCommandResolvable(
        trimmed,
        target,
        resolveAdapterExecutionTargetCwd(target, asString(input?.config.cwd, ""), process.cwd()),
        target.transport === "ssh" ? { PATH: process.env.PATH } : {},
      );
      return true;
    } catch {
      return false;
    }
  }
  if (path.isAbsolute(trimmed) || hasPathSeparator(trimmed)) return pathExists(trimmed);
  return (await findCommandOnPath(trimmed)) !== null;
}

async function resolveCodexAcpCommand(config: Record<string, unknown>): Promise<string> {
  const configured = firstNonEmptyString(config.agentCommand, config.acpAgentCommand);
  if (configured) return configured;
  return (
    (await findAncestorBin(packageRootDir, "codex-acp")) ??
    (await findCommandOnPath("codex-acp")) ??
    path.join(packageRootDir, "node_modules", ".bin", "codex-acp")
  );
}

function sandboxTargetHasProcessSessionBridge(
  target: ReturnType<typeof readAdapterExecutionTarget>,
): boolean {
  return target?.kind === "remote" && target.transport === "sandbox" && Boolean(target.runner);
}

async function resolveCodexAcpCommandForTarget(
  config: Record<string, unknown>,
  target: ReturnType<typeof readAdapterExecutionTarget>,
): Promise<string> {
  const configured = firstNonEmptyString(config.agentCommand, config.acpAgentCommand);
  if (configured) return configured;
  if (target?.kind === "remote") return "codex-acp";
  return resolveCodexAcpCommand(config);
}

async function codexAcpUnavailableReason(
  input: CodexEngineResolutionInput,
): Promise<string | null> {
  const target = readAdapterExecutionTarget({
    executionTarget: input.executionTarget,
    legacyRemoteExecution: input.executionTransport?.remoteExecution,
  });
  const managedSsh = target?.kind === "remote" && target.transport === "ssh"
    && target.spec.useHostAuth === false && Boolean(input.config.managedAiConnection);
  if (target?.kind === "remote" && !sandboxTargetHasProcessSessionBridge(target) && !managedSsh) {
    if (target.transport === "sandbox") {
      return "Codex ACP requires a bidirectional remote process target; this sandbox exposes only one-shot command execution.";
    }
    return "Codex ACP requires an agent-managed SSH account; host authentication is supported by the CLI engine.";
  }
  if (!nodeVersionMeetsCodexAcpMinimum()) {
    return `Node ${process.version} (${process.execPath}) does not satisfy Codex ACP's Node >=${MIN_ACP_NODE_VERSION} prerequisite.`;
  }
  const command = await resolveCodexAcpCommandForTarget(input.config, target);
  if (!(await commandIsResolvable(command, input))) {
    return `Codex ACP server command is not available: ${command}.`;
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

export async function testCodexAcpEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const target = ctx.executionTarget ?? null;
  const targetIsRemote = target?.kind === "remote";
  const targetIsSandbox = target?.kind === "remote" && target.transport === "sandbox";

  checks.push({
    code: "codex_engine_selected",
    level: "info",
    message: "Execution engine selected: ACP.",
    hint: "Set engine=cli to use the existing Codex CLI lane.",
  });

  if (targetIsRemote) {
    checks.push({
      code: "codex_acp_remote_target",
      level: "info",
      message: "Codex ACP will run against the remote execution environment.",
      hint: "Remote ACP requires a bidirectional process target such as SSH or Paperclip's sandbox process-session bridge.",
    });
  }

  const cwd = asString(config.cwd, process.cwd());
  try {
    await fs.mkdir(cwd, { recursive: true });
    checks.push({
      code: "codex_acp_cwd_valid",
      level: "info",
      message: `Working directory is valid: ${cwd}`,
    });
  } catch (err) {
    checks.push({
      code: "codex_acp_cwd_invalid",
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
  }

  checks.push({
    code: nodeVersionMeetsCodexAcpMinimum() ? "codex_acp_node_supported" : "codex_acp_node_unsupported",
    level: nodeVersionMeetsCodexAcpMinimum() ? "info" : "error",
    message: nodeVersionMeetsCodexAcpMinimum()
      ? `Node ${process.version} satisfies ACP runtime requirements.`
      : `Node ${process.version} (${process.execPath}) does not satisfy ACP runtime requirements.`,
    hint: nodeVersionMeetsCodexAcpMinimum()
      ? undefined
      : `Run Codex ACP with Node >=${MIN_ACP_NODE_VERSION} or switch engine=cli.`,
  });

  const command = await resolveCodexAcpCommandForTarget(config, target);
  const commandResolvable = await commandIsResolvable(command, {
    config,
    executionTarget: ctx.executionTarget,
  });
  checks.push({
    code: commandResolvable ? "codex_acp_command_resolvable" : "codex_acp_command_missing",
    level: commandResolvable ? "info" : "error",
    message: commandResolvable
      ? `Codex ACP server command is executable: ${command}`
      : `Codex ACP server command is not available: ${command}`,
    hint: commandResolvable
      ? undefined
      : "Install dependencies so @agentclientprotocol/codex-acp is present, or set agentCommand to a valid Codex ACP server command.",
  });

  const envConfig = parseObject(config.env);
  if (!targetIsRemote) {
    const configApiKey = isNonEmpty(envConfig.OPENAI_API_KEY) ? envConfig.OPENAI_API_KEY : null;
    const hostApiKey =
      Object.prototype.hasOwnProperty.call(envConfig, "OPENAI_API_KEY")
        ? null
        : isNonEmpty(process.env.OPENAI_API_KEY)
        ? process.env.OPENAI_API_KEY
        : null;
    const configuredApiKey = configApiKey ?? hostApiKey;
    const configuredCodexHome = isNonEmpty(envConfig.CODEX_HOME) ? envConfig.CODEX_HOME : null;
    const credentialReadiness = await evaluateCodexCredentialReadiness({
      env: process.env,
      companyId: ctx.companyId,
      configuredCodexHome,
      configuredApiKey,
    });

    if (credentialReadiness.ready && credentialReadiness.authMode === "api") {
      checks.push({
        code: "codex_acp_openai_api_key_detected",
        level: "info",
        message: "OPENAI_API_KEY is set for Codex ACP authentication.",
        detail: `Detected in ${configApiKey ? "adapter config env" : "server environment"}.`,
      });
    } else if (credentialReadiness.ready && !credentialReadiness.managed) {
      checks.push({
        code: "codex_acp_external_home_configured",
        level: "info",
        message: "Codex ACP will use an externally managed CODEX_HOME.",
        detail: credentialReadiness.effectiveHome,
      });
    } else if (credentialReadiness.ready) {
      checks.push({
        code: "codex_acp_native_auth_detected",
        level: "info",
        message: "Codex ACP can use Codex native authentication.",
        detail: `Credentials are available through ${credentialReadiness.effectiveHome} or shared source ${credentialReadiness.sharedSourceHome}.`,
      });
    } else {
      checks.push({
        code: "codex_acp_credentials_missing",
        level: "warn",
        message: "No Codex ACP credentials visible to the Paperclip server were detected.",
        hint: "Set OPENAI_API_KEY in the agent adapter env, set it in the Paperclip server environment, or run `codex login` for the same OS user that runs the Paperclip server before starting a Codex ACP agent. A `/login` in a separate Codex/chat session does not authenticate the server.",
      });
    }
  } else if (targetIsSandbox) {
    // The ACP Test does not probe the sandbox, so it predicts readiness from the
    // credentials the Paperclip server can seed into the sandbox. The host
    // environment is not seeded, so only the adapter config key counts here.
    const configApiKey = isNonEmpty(envConfig.OPENAI_API_KEY) ? envConfig.OPENAI_API_KEY : null;
    const configuredCodexHome = isNonEmpty(envConfig.CODEX_HOME) ? envConfig.CODEX_HOME : null;
    const credentialReadiness = await evaluateCodexCredentialReadiness({
      env: process.env,
      companyId: ctx.companyId,
      configuredCodexHome,
      configuredApiKey: configApiKey,
    });
    if (!credentialReadiness.ready) {
      // Emit the neutral canonical check so the user interface can decide login
      // eligibility from a stable code. The user interface does not read the
      // message text or the top-level status.
      checks.push({
        code: ADAPTER_AUTH_MISSING_CHECK_CODE,
        level: "warn",
        message: "This environment has no ready authentication for this adapter.",
        hint: "Provide credentials for this adapter, or start login in the environment.",
      });
    }
  }

  if (targetIsRemote && commandResolvable) {
    // The ACP server spawns the shared `codex` installed in the environment.
    // Models with a verified CLI floor are checked against that executable so
    // a stale sandbox image is named here, before a run fails on every turn
    // with the backend's "not supported when using Codex with a ChatGPT
    // account" rejection. Models without a floor skip the probe.
    //
    // Remote ACP runs receive the adapter's string-valued env entries (see
    // buildCodexAcpConfig), so the probe gets the same ones. An agent that
    // selects its Codex install through PATH is then measured against that
    // install rather than the image default.
    const probeEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(envConfig)) {
      if (typeof value === "string") probeEnv[key] = value;
    }
    const versionCheck = await checkCodexCliVersionForModel({
      runId: `codex-acp-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      model: asString(config.model, ""),
      command: "codex",
      target,
      cwd: resolveAdapterExecutionTargetCwd(target, asString(config.cwd, ""), process.cwd()),
      env: probeEnv,
    });
    if (versionCheck) checks.push(versionCheck.check);
  }

  const mode = firstNonEmptyString(config.mode, config.acpMode) ?? DEFAULT_ACP_ENGINE_MODE;
  const warmHandleIdleMs = asNumber(
    config.warmHandleIdleMs ?? config.acpWarmHandleIdleMs,
    DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS,
  );
  checks.push({
    code: "codex_acp_runtime_scaffold",
    level: "info",
    message: "Codex ACP runtime execution is available through the shared ACP engine.",
    detail: `mode=${mode}; warmHandleIdleMs=${warmHandleIdleMs}`,
  });

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}

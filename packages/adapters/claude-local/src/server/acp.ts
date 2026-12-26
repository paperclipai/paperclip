import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
import {
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetDirectory,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetCwd,
  runAdapterExecutionTargetProcess,
} from "@paperclipai/adapter-utils/execution-target";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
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
  AcpxTerminalSessionFailure,
  AcpxTerminalFailureClassification,
} from "@paperclipai/adapter-utils/acpx-engine/execute";
import {
  asBoolean,
  asNumber,
  asString,
  commandPathCandidates,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";
import { resolveEnvBillingIdentity, resolveManagedApiKeyBilling } from "./acp-billing.js";
import {
  materializeRemoteClaudeConfig,
  overrideRemoteClaudeLocalPermissionMode,
  prepareClaudeConfigSeed,
  prepareSandboxClaudeProbeRuntime,
  resolveRemoteClaudeToolShellPrefixPath,
} from "./claude-config.js";
import {
  buildAdapterTestTargetCheck,
  buildClaudeLoginRequiredHint,
  classifyThrownErrorClass,
  logSandboxProbeDiagnostic,
} from "./probe-diagnostics.js";
import { createWorkspaceRestoreTeardown } from "@paperclipai/adapter-utils/workspace-restore-teardown";
import { buildLocalAdapterTestProbeEnv } from "./probe-env.js";
import {
  CLAUDE_EDGE_REJECTED_ERROR_CODE,
  type ClaudeEdgeFailureEvidence,
  describeClaudeEdgeFailure,
  detectClaudeEdgeFailure,
  detectClaudeLoginRequired,
  extractClaudeRetryAfter,
  extractClaudeRetryNotBefore,
  isClaudeContextWindowExhaustedText,
  isClaudeProviderQuotaError,
  parseClaudeStreamJson,
} from "./parse.js";
import { buildClaudeProbePermissionArgs, claudeSandboxPermissionEnv } from "./permissions.js";
import { ADAPTER_AUTH_MISSING_CHECK_CODE } from "./auth-check.js";
import {
  claudeCliVersionAtLeast,
  minimumClaudeCliVersionForModel,
  readBundledClaudeCodeVersion,
} from "./cli-capabilities.js";
import { resolveClaudeModel, SANDBOX_INSTALL_COMMAND } from "../index.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const packageRootDir = path.resolve(moduleDir, "../..");
const MIN_ACP_NODE_VERSION = "24.11.0";

export type ClaudeExecutionEngine = "cli" | "acp";

export interface ClaudeEngineSelection {
  engine: ClaudeExecutionEngine;
  explicit: boolean;
  unavailableReason?: string;
}

type ClaudeEngineResolutionInput =
  Pick<AdapterExecutionContext, "config"> &
  Partial<Pick<AdapterExecutionContext, "executionTarget" | "executionTransport">>;

type ClaudeAcpExecutorOptions = Omit<
  AcpxEngineExecutorOptions,
  "adapterType" | "moduleDir" | "packageRootDir"
>;

type ClaudeAcpExecutor = (ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult>;

function normalizeEngine(value: unknown): ClaudeEngineSelection {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "acp") return { engine: "acp", explicit: true };
  if (raw === "cli") return { engine: "cli", explicit: true };
  return { engine: "acp", explicit: false };
}

export function resolveClaudeExecutionEngine(config: Record<string, unknown>): ClaudeEngineSelection {
  return normalizeEngine(config.engine);
}

export async function resolveClaudeExecutionEngineForRun(
  input: ClaudeEngineResolutionInput,
): Promise<ClaudeEngineSelection> {
  const selection = normalizeEngine(input.config.engine);
  // Engine availability must never change the agent's execution or permission contract.
  if (selection.engine === "cli") return selection;
  const unavailable = (reason: string): ClaudeEngineSelection => ({
    ...selection,
    unavailableReason: `${reason} Repair the ACP setup, or explicitly set engine=cli to use the CLI engine.`,
  });
  const filesystemScope = parseLocalProcessFilesystemScope(input.config.filesystemScope);
  const networkScope = parseLocalProcessNetworkScope(input.config.networkScope);
  if (filesystemScope || networkScope) {
    return unavailable("Local filesystem/network confinement requires the Claude CLI engine; ACP confinement is not supported.");
  }

  const reason = await claudeAcpUnavailableReason(input);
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

function resolveAcpPermissionMode(config: Record<string, unknown>): string {
  const requested = firstNonEmptyString(config.permissionMode);
  return requested === undefined || requested === "default" ? DEFAULT_ACP_ENGINE_PERMISSION_MODE : requested;
}

export function buildClaudeAcpConfig(
  config: Record<string, unknown>,
  inheritedEnv: Record<string, unknown> = {},
): Record<string, unknown> {
  const env = parseObject(config.env);
  const model = resolveClaudeModel(config.model, { ...inheritedEnv, ...env });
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

  return {
    ...config,
    model,
    // ACP reads ANTHROPIC_MODEL at startup; keep it aligned with CLI precedence.
    ...(model ? { env: { ...env, ANTHROPIC_MODEL: model } } : {}),
    agent: "claude",
    mode,
    permissionMode,
    nonInteractivePermissions,
    warmHandleIdleMs,
    ...(agentCommand ? { agentCommand } : {}),
    ...(stateDir ? { stateDir } : {}),
  };
}

/**
 * Classify billing the same way the Claude CLI lane does so ACP runs land in
 * the cost ledger with a real provider/billingType instead of acpx/unknown.
 * Host env only counts for local execution targets; remote targets see just
 * the adapter-config env.
 */
export function resolveClaudeAcpBillingIdentity(
  ctx: Pick<AdapterExecutionContext, "config"> &
    Partial<Pick<AdapterExecutionContext, "executionTarget" | "executionTransport">>,
): { provider: string; biller: string; billingType: AdapterBillingType; preferRequestedModel?: true } {
  const connection = resolveManagedApiKeyBilling(ctx.config);
  if (connection) return connection;
  const config = parseObject(ctx.config);
  const envConfig = parseObject(config.env);
  const target = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const considerHostEnv = target?.kind !== "remote" && !config.managedAiConnection;
  const readEnvValue = (key: string): string => {
    const fromConfig = envConfig[key];
    if (typeof fromConfig === "string" && fromConfig.trim()) return fromConfig.trim();
    const fromHost = considerHostEnv ? process.env[key] : undefined;
    return typeof fromHost === "string" ? fromHost.trim() : "";
  };
  return resolveEnvBillingIdentity(readEnvValue);
}

/**
 * Claude remote managed-home seed for the runner-backed remote sandbox ACP lane.
 * Mirrors the Claude CLI lane (`claude-local/execute.ts`): ship a sanitized
 * config seed (settings.json + CLAUDE.md, no credentials) as the `config-seed`
 * asset, materialize it into an in-sandbox config dir (copying the sandbox's own
 * `$HOME/.claude` credentials in), then repoint `CLAUDE_CONFIG_DIR` onto that
 * in-sandbox config dir. Claude has no credential copy-back (its CLI lane has
 * none — mirroring the CLI is the contract). The teardown hook therefore only
 * syncs the sandbox workspace back to the host; it does not touch credentials.
 *
 * An explicit `CLAUDE_CONFIG_DIR` (user-managed) is honored only if it can reach
 * the remote sandbox; a host-only path cannot, so we do NOT forward it verbatim
 * (that would start remote Claude with no config/credentials). See the branch
 * below for the two portable dispositions. The engine's `useRemoteProcessSession`
 * gate already guarantees the remote sandbox (managed-home) target.
 */
async function prepareClaudeRemoteManagedHome(
  input: AcpxRemoteManagedHomeContext,
): Promise<AcpxRemoteManagedHomeResult> {
  const { env, runId, onLog, executionTarget } = input;
  // Fail-open workspace sync-back for every exit path (mirrors the Claude CLI
  // lane's restore-hook finally and the Codex ACP seam's teardown). Claude has no
  // credential copy-back, so the teardown only syncs the sandbox workspace back to
  // the host. A restore miss is logged and never fails the run.
  const registerWorkspaceSyncBack = (
    stagedRuntime: AcpxRemoteManagedHomeResult["stagedRuntime"],
  ): AcpxRemoteManagedHomeResult["teardown"] =>
    createWorkspaceRestoreTeardown({
      stagedRuntime,
      onLog,
      startMessage: "[paperclip] Restoring workspace changes from the sandbox.\n",
      failurePrefix: "[paperclip] Claude ACP teardown workspace restore failed",
    });
  const envConfig = parseObject(input.config.env);
  const explicitClaudeConfigDir =
    typeof envConfig.CLAUDE_CONFIG_DIR === "string" && envConfig.CLAUDE_CONFIG_DIR.trim().length > 0
      ? envConfig.CLAUDE_CONFIG_DIR.trim()
      : "";
  if (explicitClaudeConfigDir && !input.config.managedAiConnection) {
    // User-managed escape hatch. Unlike the Claude CLI lane
    // (`claude-local/execute.ts`), which runs the process on the same host and can
    // forward the operator's path verbatim, the remote ACP lane spawns Claude
    // inside a sandbox that CANNOT see host paths. Forwarding an absolute host
    // path unchanged would leave remote Claude without the requested config or
    // credentials, so we choose one of two portable dispositions:
    //   1. The path lives INSIDE the staged workspace → remap its prefix onto the
    //      in-sandbox workspace dir so it resolves against the copied files.
    //   2. The path is host-only (outside the workspace) → it cannot cross into
    //      the sandbox, so ignore the un-portable override and seed the managed
    //      config instead (falling through below), which guarantees working
    //      config/credentials. Logged loudly so the substitution is diagnosable.
    const relativeToWorkspace = path.relative(input.workspaceLocalDir, explicitClaudeConfigDir);
    const isUnderWorkspace =
      relativeToWorkspace.length > 0 &&
      !relativeToWorkspace.startsWith("..") &&
      !path.isAbsolute(relativeToWorkspace);
    if (isUnderWorkspace) {
      const stagedRuntime = await input.stage([]);
      const remoteWorkspaceDir = stagedRuntime.workspaceRemoteDir ?? input.workspaceLocalDir;
      const remappedConfigDir = path.posix.join(
        remoteWorkspaceDir,
        relativeToWorkspace.split(path.sep).join(path.posix.sep),
      );
      env.CLAUDE_CONFIG_DIR = remappedConfigDir;
      await onLog(
        "stdout",
        `[paperclip] Remapped operator CLAUDE_CONFIG_DIR from host path ${explicitClaudeConfigDir} onto the in-sandbox workspace path ${remappedConfigDir} for the remote ACP run.\n`,
      );
      return { stagedRuntime, teardown: registerWorkspaceSyncBack(stagedRuntime) };
    }
    await onLog(
      "stderr",
      `[paperclip] operator-provided CLAUDE_CONFIG_DIR=${explicitClaudeConfigDir} is outside the staged workspace and cannot reach the remote sandbox; ignoring the host-only path and seeding the managed Claude config instead.\n`,
    );
  }

  // Content-addressed sanitized seed (managed cache under the instance root, not
  // a temp dir — reused across runs, so no teardown cleanup).
  const bypassPermissions = resolveAcpPermissionMode(input.config) === "approve-all";
  const claudeConfigSeedDir = input.config.managedAiConnection
    ? explicitClaudeConfigDir
    : await prepareClaudeConfigSeed(process.env, onLog, input.companyId, {
      permissionDefaultMode: bypassPermissions ? "bypassPermissions" : "default",
    });
  // Ship the per-run skill bundle, staged only when the run selected at
  // least one skill. The bundle directory holds a plain copy of each
  // selected skill's files (`materializePaperclipSkillCopy` never copies a
  // symbolic link, at the root or at any depth). So the bundle asset stages
  // with `followSymlinks: false`: staging never needs to carry a symbolic
  // link's target content, and refusing to follow one stops a link planted
  // in the bundle directory after materialization (for example by a
  // concurrent writer) from pulling an arbitrary host file into the sandbox.
  // The engine rewrites the prompt onto the in-sandbox copy once this asset
  // is staged.
  const stagedRuntime = await input.stage([
    { key: "config-seed", localDir: claudeConfigSeedDir, followSymlinks: true },
    ...(input.skillsBundleDir
      ? [{ key: "skills", localDir: input.skillsBundleDir, followSymlinks: false }]
      : []),
  ]);

  const remoteClaudeRuntimeRoot =
    stagedRuntime.runtimeRootDir ??
    path.posix.join(stagedRuntime.workspaceRemoteDir ?? input.workspaceLocalDir, ".paperclip-runtime", "claude");
  const remoteClaudeConfigSeedDir =
    stagedRuntime.assetDirs["config-seed"] ?? path.posix.join(remoteClaudeRuntimeRoot, "config-seed");
  const remoteClaudeConfigDir = path.posix.join(remoteClaudeRuntimeRoot, "config");
  const remoteToolShellPrefixPath = resolveRemoteClaudeToolShellPrefixPath(env, remoteClaudeRuntimeRoot);

  await onLog("stdout", `[paperclip] Materializing Claude auth/config into ${remoteClaudeConfigDir}.\n`);
  const { toolShellPrefixInstalled } = await materializeRemoteClaudeConfig({
      allowHostCredentials: !input.config.managedAiConnection,
    runId,
    target: executionTarget,
    remoteClaudeConfigDir,
    remoteClaudeConfigSeedDir,
    remoteToolShellPrefixPath,
    options: {
      cwd: stagedRuntime.workspaceRemoteDir ?? input.workspaceLocalDir,
      env,
      timeoutSec: Math.max(input.timeoutSec, 15),
      graceSec: 20,
      onLog,
    },
  });
  // Repoint CLAUDE_CONFIG_DIR onto the in-sandbox config dir.
  env.CLAUDE_CONFIG_DIR = remoteClaudeConfigDir;
  const localPermissionOverride = bypassPermissions && !input.config.managedAiConnection
    ? await overrideRemoteClaudeLocalPermissionMode({
      runId,
      target: executionTarget,
      workspaceLocalDir: input.workspaceLocalDir,
      workspaceRemoteDir: stagedRuntime.workspaceRemoteDir ?? input.workspaceLocalDir,
      defaultMode: "bypassPermissions",
      options: {
        cwd: stagedRuntime.workspaceRemoteDir ?? input.workspaceLocalDir,
        env,
        timeoutSec: Math.max(input.timeoutSec, 15),
        graceSec: 20,
        onLog,
      },
    })
    : null;
  if (bypassPermissions && !input.config.managedAiConnection) {
    Object.assign(env, claudeSandboxPermissionEnv({ dangerouslySkipPermissions: true, targetIsSandbox: true }));
  }
  if (toolShellPrefixInstalled && remoteToolShellPrefixPath) {
    env.CLAUDE_CODE_SHELL_PREFIX = remoteToolShellPrefixPath;
  }
  const syncBack = registerWorkspaceSyncBack(stagedRuntime);
  const teardown: AcpxRemoteManagedHomeResult["teardown"] = localPermissionOverride && syncBack
    ? async () => {
      await localPermissionOverride.beforeRestore();
      const outcome = await syncBack();
      await localPermissionOverride.afterRestore();
      return outcome;
    }
    : syncBack;
  return { stagedRuntime, teardown };
}

export function classifyClaudeTerminalSessionFailure(
  failure: AcpxTerminalSessionFailure,
  now: Date,
): AcpxTerminalFailureClassification | null {
  // Claude's typed AIR access category is emitted for auth_required. This is
  // a provider signal, including its generic fallback, not a tool permission
  // error inferred from text. Keep it on the existing sign-in recovery path.
  if (failure.category === "access") {
    const text = [failure.title, failure.details].filter(Boolean).join("\n");
    if (detectClaudeEdgeFailure({ parsed: null, stdout: "", stderr: text })) {
      const retryNotBefore = extractClaudeRetryAfter({ stderr: text }, now)?.toISOString();
      return {
        errorCode: CLAUDE_EDGE_REJECTED_ERROR_CODE,
        errorFamily: "transient_upstream",
        ...(retryNotBefore ? { retryNotBefore } : {}),
      };
    }
    return { errorCode: "acpx_auth_required" };
  }
  // `limit` also includes context, turn, rate and configured budget limits.
  // Only the provider's quota wording qualifies for a quota wait.
  if (failure.category !== "limit") return null;
  const surface = { errorMessage: [failure.title, failure.details].filter(Boolean).join("\n") };
  // claude-agent-acp uses this exact quota_exhausted fallback when no provider
  // title is available. It does not match the CLI's usage-limit wording.
  const isQuotaFallback = failure.title === "The Claude account has no available quota.";
  if (!isQuotaFallback && !isClaudeProviderQuotaError(surface)) return null;
  const retryNotBefore = extractClaudeRetryNotBefore(surface, now)?.toISOString();
  return {
    errorCode: "provider_quota",
    errorFamily: "provider_quota",
    ...(retryNotBefore ? { retryNotBefore } : {}),
  };
}

const classifyClaudeOutputSafetyNotice: NonNullable<AcpxEngineExecutorOptions["classifyOutputSafetyNotice"]> = (event) => {
  if (event.tag !== "agent_message_chunk" || event.messageId) return null;
  const safeguardRetry = /^\*\*Notice:\*\* [^\r\n]+['’]s safeguards stopped the response above · continuing once with that noted$/;
  if (!safeguardRetry.test(event.text.trim())) return null;
  return { eventType: "claude_safeguard_retry", title: "Claude safeguard retry" };
};

const CLAUDE_TRANSIENT_COMPACTION_ABORT_RE =
  /\b(?:aborted|cancel(?:led|ed)|interrupted|connection|network|timeout|econnreset|overloaded|rate[- ]?limit|too many requests|429|502|503|504|529|service unavailable|temporarily unavailable|try again)\b/i;

export function createClaudeAcpCompactionLoopGuard(): NonNullable<AcpxEngineExecutorOptions["createCompactionLoopGuard"]> extends () => infer R ? R : never {
  let compactionsWithoutProgress = 0;
  let compactionInFlight = false;
  return {
    observeEvent(event) {
      if (event.type === "tool_call") {
        compactionInFlight = false;
        compactionsWithoutProgress = 0;
        return null;
      }
      if (event.type !== "text_delta" || event.stream === "thought") return null;
      const messageId = typeof event.messageId === "string" && event.messageId ? event.messageId : null;
      const trimmed = event.text.trim();
      if (!messageId && trimmed === "Compacting...") {
        if (compactionInFlight) return null;
        compactionInFlight = true;
        compactionsWithoutProgress += 1;
        if (compactionsWithoutProgress >= 2) {
          return {
            code: "context_window_exhausted",
            message:
              "This session's context window is full and repeated compaction could not free enough space. "
              + "The session has been reset so the next run continues fresh with a summary of progress.",
          };
        }
        return null;
      }
      if (!messageId && trimmed === "Compacting completed.") {
        compactionInFlight = false;
        return null;
      }
      if (!messageId && trimmed.startsWith("Compacting failed")) {
        compactionInFlight = false;
        const detail = trimmed.slice("Compacting failed".length).replace(/^[:.]\s*/, "");
        if (CLAUDE_TRANSIENT_COMPACTION_ABORT_RE.test(detail)) {
          compactionsWithoutProgress = Math.max(0, compactionsWithoutProgress - 1);
          return null;
        }
        return {
          code: "context_window_exhausted",
          message:
            "This session's context window is full and compaction could not free enough space. "
            + "The session has been reset so the next run continues fresh with a summary of progress.",
        };
      }
      if (trimmed.length > 0) {
        compactionInFlight = false;
        compactionsWithoutProgress = 0;
      }
      return null;
    },
    isExhaustedFailureMessage: isClaudeContextWindowExhaustedText,
  };
}

function withClaudeAcpDefaults(options: ClaudeAcpExecutorOptions): AcpxEngineExecutorOptions {
  return {
    resolveBillingIdentity: resolveClaudeAcpBillingIdentity,
    prepareRemoteManagedHome: prepareClaudeRemoteManagedHome,
    classifyTerminalSessionFailure: classifyClaudeTerminalSessionFailure,
    classifyOutputSafetyNotice: classifyClaudeOutputSafetyNotice,
    createCompactionLoopGuard: createClaudeAcpCompactionLoopGuard,
    ...options,
    adapterType: "claude_local",
    moduleDir,
    packageRootDir,
  };
}

/**
 * The generic error code the shared acpx engine emits when a run fails because
 * the agent has no ready authentication. The shared engine stays vendor-neutral,
 * so it keeps this generic code. See `adapter-utils/acpx-engine/execute.ts`.
 */
const ACPX_AUTH_REQUIRED_ERROR_CODE = "acpx_auth_required";

/**
 * The Claude-specific error code the user interface reads to show the Claude
 * login affordance on a run. The Claude CLI lane already emits this code. See
 * `execute.ts` and the user interface gate in `ui/src/pages/AgentDetail.tsx`.
 */
const CLAUDE_AUTH_REQUIRED_ERROR_CODE = "claude_auth_required";

function replaceClaudeEdgePageText<T>(value: T, description: string): T | string {
  return typeof value === "string" && detectClaudeEdgeFailure({ parsed: null, stdout: "", stderr: value })
    ? description
    : value;
}

function replaceClaudeEdgePageFields(
  record: Record<string, unknown>,
  description: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, replaceClaudeEdgePageText(value, description)]),
  );
}

/**
 * Translate the generic acpx auth-required code into the Claude-specific code at
 * the claude-local boundary. The shared acpx engine reports the generic
 * `acpx_auth_required` code for every adapter. The user interface run gate reads
 * the Claude-specific `claude_auth_required` code, the same code the Claude CLI
 * lane emits. Without this translation the default ACP run never shows the login
 * prompt. Provider diagnostics stay intact; the generic terminal-access
 * fallback instead explains that Claude needs sign-in.
 */
function scrubClaudeAcpEdgeFailure(
  result: AdapterExecutionResult,
  evidence: ClaudeEdgeFailureEvidence,
): AdapterExecutionResult {
  const description = describeClaudeEdgeFailure(evidence);
  const resultJson = result.resultJson ?? null;
  const terminal = resultJson?.terminalSessionFailure;
  return {
    ...result,
    errorMessage: description,
    ...(result.summary ? { summary: replaceClaudeEdgePageText(result.summary, description) } : {}),
    ...(result.errorMeta ? { errorMeta: replaceClaudeEdgePageFields(result.errorMeta, description) } : {}),
    ...(resultJson
      ? {
          resultJson: {
            ...replaceClaudeEdgePageFields(resultJson, description),
            ...(terminal && typeof terminal === "object"
              ? {
                  terminalSessionFailure: {
                    ...(terminal as Record<string, unknown>),
                    title: "Claude API edge rejection",
                    details: evidence.excerpt || null,
                  },
                  edgeFailure: evidence,
                }
              : {}),
          },
        }
      : {}),
  };
}

export function mapClaudeAcpAuthErrorCode(
  result: AdapterExecutionResult,
  now = new Date(),
): AdapterExecutionResult {
  if (result.errorCode === CLAUDE_EDGE_REJECTED_ERROR_CODE) {
    const resultJson = result.resultJson ?? null;
    const terminal = resultJson && typeof resultJson.terminalSessionFailure === "object"
      ? resultJson.terminalSessionFailure as { title?: unknown; details?: unknown } | null
      : null;
    const text = [terminal?.title, terminal?.details, result.errorMessage]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join("\n");
    const edgeFailure = text ? detectClaudeEdgeFailure({ parsed: null, stdout: "", stderr: text }) : null;
    return edgeFailure ? scrubClaudeAcpEdgeFailure(result, edgeFailure) : result;
  }
  if (result.errorCode !== ACPX_AUTH_REQUIRED_ERROR_CODE) return result;
  const edgeFailure = result.errorMessage
    ? detectClaudeEdgeFailure({ parsed: null, stdout: "", stderr: result.errorMessage })
    : null;
  if (edgeFailure) {
    const retryNotBefore = extractClaudeRetryAfter({ stderr: result.errorMessage ?? "" }, now)?.toISOString();
    const scrubbed = scrubClaudeAcpEdgeFailure(result, edgeFailure);
    return {
      ...scrubbed,
      errorCode: CLAUDE_EDGE_REJECTED_ERROR_CODE,
      errorFamily: "transient_upstream",
      ...(retryNotBefore
        ? {
            retryNotBefore,
            ...(scrubbed.resultJson ? { resultJson: { ...scrubbed.resultJson, retryNotBefore } } : {}),
          }
        : {}),
    };
  }
  return {
    ...result,
    errorCode: CLAUDE_AUTH_REQUIRED_ERROR_CODE,
    ...(result.errorMessage === "ACP agent reported a terminal access failure."
      ? { errorMessage: "Claude sign-in failed. Sign in again and try again." }
      : {}),
  };
}

/** A custom bridge or executable brings its own Claude Code. */
async function localClaudeAcpVersionMismatch(
  config: Record<string, unknown>,
  readBundledVersion: () => Promise<string | null> = readBundledClaudeCodeVersion,
): Promise<{ model: string; minimumCliVersion: string; bundledCliVersion: string } | null> {
  const model = asString(config.model, "");
  const minimumCliVersion = minimumClaudeCliVersionForModel(model);
  if (
    !minimumCliVersion ||
    firstNonEmptyString(config.agentCommand) ||
    firstNonEmptyString(parseObject(config.env).CLAUDE_CODE_EXECUTABLE)
  ) {
    return null;
  }
  const bundledCliVersion = await readBundledVersion();
  if (!bundledCliVersion || claudeCliVersionAtLeast(bundledCliVersion, minimumCliVersion)) return null;
  return { model, minimumCliVersion, bundledCliVersion };
}

/** Share one lazy SDK version read across an eligibility check for several tasks. */
export function createLocalClaudeAcpVersionCheck() {
  let version: Promise<string | null> | undefined;
  return (config: Record<string, unknown>) =>
    localClaudeAcpVersionMismatch(config, () => version ??= readBundledClaudeCodeVersion());
}

async function bundledClaudeCodeVersionFailure(
  ctx: AdapterExecutionContext,
  config: Record<string, unknown>,
): Promise<AdapterExecutionResult | null> {
  const mismatch = await localClaudeAcpVersionMismatch(config);
  if (!mismatch) return null;
  const { model, minimumCliVersion, bundledCliVersion } = mismatch;
  const errorMessage =
    `${model} requires Claude Code ${minimumCliVersion} or newer; the ACP lane runs the bundled Claude Code ${bundledCliVersion}. ` +
    "Set CLAUDE_CODE_EXECUTABLE in the agent env to a newer Claude Code, or set engine=cli, before retrying.";
  await ctx.onLog("stderr", `[paperclip] ${errorMessage}\n`);
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorMessage,
    errorCode: "claude_cli_version_incompatible",
    ...resolveClaudeAcpBillingIdentity(ctx),
    model,
    resultJson: {
      stopReason: "claude_cli_version_incompatible",
      claudeCodeEngine: "acp",
      requiredClaudeCodeVersion: minimumCliVersion,
      detectedClaudeCodeVersion: bundledCliVersion,
    },
  };
}

export function createClaudeAcpExecutor(options: ClaudeAcpExecutorOptions = {}): ClaudeAcpExecutor {
  let executor: ClaudeAcpExecutor | null = null;
  return async (ctx) => {
    let currentExecutor = executor;
    if (!currentExecutor) {
      const { createAcpxEngineExecutor } = await import("@paperclipai/adapter-utils/acpx-engine/execute");
      currentExecutor = createAcpxEngineExecutor(withClaudeAcpDefaults(options));
      executor = currentExecutor;
    }
    const target = readAdapterExecutionTarget({
      executionTarget: ctx.executionTarget,
      legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
    });
    const config = buildClaudeAcpConfig(ctx.config, target?.kind === "remote" ? {} : process.env);
    const versionFailure = target?.kind === "remote" ? null : await bundledClaudeCodeVersionFailure(ctx, config);
    if (versionFailure) return versionFailure;
    const result = await currentExecutor({ ...ctx, config });
    return mapClaudeAcpAuthErrorCode(result);
  };
}

function parseVersion(version: string): [number, number, number] {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function nodeVersionMeetsClaudeAcpMinimum(version = process.version): boolean {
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
  input?: ClaudeEngineResolutionInput,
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
        {
          // Fresh sandboxes need the same ACP server that ships with this
          // adapter. Only bootstrap our default command; an operator's custom
          // command must remain an actionable setup failure.
          ...(target.transport === "sandbox" && trimmed === "claude-agent-acp" &&
            !firstNonEmptyString(input?.config.agentCommand, input?.config.acpAgentCommand)
            ? { installCommand: "npm install -g @agentclientprotocol/claude-agent-acp@0.73.0", timeoutSec: 120 }
            : {}),
        },
      );
      return true;
    } catch {
      return false;
    }
  }
  if (path.isAbsolute(trimmed) || hasPathSeparator(trimmed)) return pathExists(trimmed);
  return (await findCommandOnPath(trimmed)) !== null;
}

async function resolveClaudeAcpCommand(config: Record<string, unknown>): Promise<string> {
  const configured = firstNonEmptyString(config.agentCommand, config.acpAgentCommand);
  if (configured) return configured;
  return (
    (await findAncestorBin(packageRootDir, "claude-agent-acp")) ??
    (await findCommandOnPath("claude-agent-acp")) ??
    path.join(packageRootDir, "node_modules", ".bin", "claude-agent-acp")
  );
}

function sandboxTargetHasProcessSessionBridge(
  target: ReturnType<typeof readAdapterExecutionTarget>,
): boolean {
  return target?.kind === "remote" && target.transport === "sandbox" && Boolean(target.runner);
}

async function resolveClaudeAcpCommandForTarget(
  config: Record<string, unknown>,
  target: ReturnType<typeof readAdapterExecutionTarget>,
): Promise<string> {
  const configured = firstNonEmptyString(config.agentCommand, config.acpAgentCommand);
  if (configured) return configured;
  if (target?.kind === "remote") return "claude-agent-acp";
  return resolveClaudeAcpCommand(config);
}

async function claudeAcpUnavailableReason(
  input: ClaudeEngineResolutionInput,
): Promise<string | null> {
  const target = readAdapterExecutionTarget({
    executionTarget: input.executionTarget,
    legacyRemoteExecution: input.executionTransport?.remoteExecution,
  });
  const managedSsh = target?.kind === "remote" && target.transport === "ssh"
    && target.spec.useHostAuth === false && Boolean(input.config.managedAiConnection);
  if (target?.kind === "remote" && !sandboxTargetHasProcessSessionBridge(target) && !managedSsh) {
    if (target.transport === "sandbox") {
      return "Claude ACP requires a bidirectional remote process target; this sandbox exposes only one-shot command execution.";
    }
    return "Claude ACP requires an agent-managed SSH account; host authentication is supported by the CLI engine.";
  }
  if (!nodeVersionMeetsClaudeAcpMinimum()) {
    return `Node ${process.version} (${process.execPath}) does not satisfy Claude ACP's Node >=${MIN_ACP_NODE_VERSION} prerequisite.`;
  }
  const command = await resolveClaudeAcpCommandForTarget(input.config, target);
  if (!(await commandIsResolvable(command, input))) {
    return `Claude ACP server command is not available: ${command}.`;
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

/**
 * Build the checks that tell the user the probed target has no ready Claude
 * authentication. Every target gets the descriptive warn check, so
 * `summarizeStatus` never reports a pass without auth. Only a sandbox target
 * gets the neutral canonical `adapter_auth_missing` code, because only a
 * sandbox target can start an in-place login. The user interface reads the
 * canonical code to offer login and gates that affordance to sandbox targets.
 */
function buildAcpAuthMissingChecks(input: {
  targetIsSandbox: boolean;
  loginUrl: string | null;
}): AdapterEnvironmentCheck[] {
  const checks: AdapterEnvironmentCheck[] = [
    {
      code: "claude_hello_probe_auth_required",
      level: "warn",
      message: "Claude ACP is available, but login is required.",
      hint: buildClaudeLoginRequiredHint(input.loginUrl),
    },
  ];
  if (input.targetIsSandbox) {
    checks.push({
      code: ADAPTER_AUTH_MISSING_CHECK_CODE,
      level: "warn",
      message: "This environment has no ready authentication for this adapter.",
      hint: "Provide credentials for this adapter, or start login in the environment.",
    });
  }
  return checks;
}

/**
 * Build the check that tells the user a Claude login probe could not run on the
 * ACP path. The check is a warn, not an info, so `summarizeStatus` never
 * reports a pass. The check code is distinct from `adapter_auth_missing`, so the
 * user interface never shows the login affordance for a probe that could not
 * confirm the login state. A Test without available auth must not report a
 * success.
 */
function buildAcpLoginProbeUnavailableCheck(
  message: string,
  targetIsSandbox = false,
): AdapterEnvironmentCheck {
  return {
    code: "claude_acp_login_probe_unavailable",
    level: "warn",
    message,
    hint: targetIsSandbox
      ? "Verify that the environment can run `claude` and retry the Test. Set engine=cli to use the Claude CLI lane."
      : "Verify that `claude` can run in this environment and retry the Test. Set engine=cli to use the Claude CLI lane.",
  };
}

/**
 * Probe the stored Claude login for the probed target on the ACP path. The ACP
 * engine and the Claude CLI share the same stored Claude login, so the probe
 * runs the `claude` command with a short hello turn. The probe runs against any
 * target: a local host, an SSH remote, or a sandbox. On a local target the
 * probe builds the child env and the executable from the shared
 * deny-by-default builder, so a hostile caller value can neither select the
 * executable nor reach the child. On a remote target the caller passes the
 * prepared `env`, so the probe reads the managed `CLAUDE_CONFIG_DIR` the same
 * way the CLI lane does.
 *
 * When the probe reports that login is required, the function returns the
 * auth-required checks. Only a sandbox target also gets the canonical
 * `adapter_auth_missing` code, so the user interface offers login for sandbox
 * targets only.
 *
 * The function keeps two signals distinct. It returns the auth-required check
 * only when the probe ran and login is required. It returns a separate warn
 * check when the probe could not run, timed out, or did not complete. It never
 * maps "probe could not run" to a silent pass.
 */
export async function probeClaudeAcpSandboxLogin(input: {
  config: Record<string, unknown>;
  target: AdapterExecutionTarget | null;
  env?: Record<string, string>;
}): Promise<AdapterEnvironmentCheck[]> {
  const { config, target } = input;
  const targetIsRemote = target?.kind === "remote";
  const targetIsSandbox = target?.kind === "remote" && target.transport === "sandbox";

  // The caller-derived env. On a local target the shared builder filters it to
  // a deny-by-default allowlist. On a remote target the prepared env is used
  // directly, because the remote transport owns its own env sanitization.
  let callerEnv: Record<string, string>;
  if (input.env) {
    callerEnv = input.env;
  } else {
    const envConfig = parseObject(config.env);
    callerEnv = {};
    for (const [key, value] of Object.entries(envConfig)) {
      if (typeof value === "string") callerEnv[key] = value;
    }
  }

  let command: string;
  let env: Record<string, string>;
  let cwd: string;
  if (targetIsRemote && target) {
    command = "claude";
    env = callerEnv;
    cwd = target.kind === "remote" ? target.remoteCwd : process.cwd();
  } else {
    const built = await buildLocalAdapterTestProbeEnv({
      callerEnv,
      trustedEnv: process.env,
    });
    if (!built.command) {
      return [buildAcpLoginProbeUnavailableCheck("Claude is not installed on the Paperclip host.")];
    }
    command = built.command;
    env = built.env;
    cwd = asString(config.cwd, process.cwd());
  }

  Object.assign(env, claudeSandboxPermissionEnv({
    dangerouslySkipPermissions: asBoolean(config.dangerouslySkipPermissions, true), targetIsSandbox,
  }));
  const args = ["--print", "-", "--output-format", "stream-json", "--verbose"];
  if (config.managedAiConnection) args.push("--setting-sources", "user");
  args.push(
    ...buildClaudeProbePermissionArgs({
      dangerouslySkipPermissions: asBoolean(config.dangerouslySkipPermissions, true),
      targetIsRemote,
      localProcessUid: process.getuid?.() ?? null,
    }),
  );
  const timeoutSec = Math.max(1, asNumber(config.helloProbeTimeoutSec, targetIsSandbox ? 90 : 45));
  const runId = `claude-acp-authprobe-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let probe: Awaited<ReturnType<typeof runAdapterExecutionTargetProcess>>;
  try {
    probe = await runAdapterExecutionTargetProcess(runId, target, command, args, {
      cwd,
      env,
      timeoutSec,
      graceSec: 5,
      stdin: "Respond with hello.",
      onLog: async () => {},
    });
  } catch (err) {
    // Keep the raw error out of the Test-result check and the server log. Log
    // only the fixed context, the allowlisted classification, and a safe error
    // class name.
    logSandboxProbeDiagnostic("Claude ACP login probe could not run", "spawn_error", {
      errorClass: classifyThrownErrorClass(err),
    });
    return [
      buildAcpLoginProbeUnavailableCheck(
        targetIsSandbox
          ? "The Claude login probe could not run in the sandbox."
          : "The Claude login probe could not run.",
        targetIsSandbox,
      ),
    ];
  }
  if (probe.timedOut) {
    return [buildAcpLoginProbeUnavailableCheck("The Claude login probe timed out.", targetIsSandbox)];
  }
  const parsedStream = parseClaudeStreamJson(probe.stdout);
  const loginMeta = detectClaudeLoginRequired({
    parsed: parsedStream.resultJson,
    stdout: probe.stdout,
    stderr: probe.stderr,
  });
  if (loginMeta.requiresLogin) {
    return buildAcpAuthMissingChecks({ targetIsSandbox, loginUrl: loginMeta.loginUrl });
  }
  if ((probe.exitCode ?? 1) !== 0) {
    // Keep the raw stderr and stdout out of the Test-result check and the
    // server log. Log only the fixed context, the allowlisted classification,
    // and the safe exit code.
    logSandboxProbeDiagnostic("Claude ACP login probe did not complete", "nonzero_exit", {
      exitCode: probe.exitCode ?? null,
    });
    return [buildAcpLoginProbeUnavailableCheck("The Claude login probe did not complete.", targetIsSandbox)];
  }
  if (!/\bhello\b/i.test(parsedStream.summary)) {
    return [buildAcpLoginProbeUnavailableCheck("The Claude login probe did not return hello.", targetIsSandbox)];
  }
  return [{ code: "claude_hello_probe_passed", level: "info", message: "Claude login probe succeeded." }];
}

export async function testClaudeAcpEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const target = ctx.executionTarget ?? null;
  const targetIsRemote = target?.kind === "remote";
  const targetIsSandbox = target?.kind === "remote" && target.transport === "sandbox";

  checks.push({
    code: "claude_engine_selected",
    level: "info",
    message: "Execution engine selected: ACP.",
    hint: "Set engine=cli to use the existing Claude Code CLI lane.",
  });

  // Always name the target the Test probed, so a pass result never hides which
  // target it checked. A local probe reports the fixed host label.
  checks.push(
    buildAdapterTestTargetCheck({ targetIsRemote, environmentName: ctx.environmentName }),
  );

  if (targetIsRemote) {
    checks.push({
      code: "claude_acp_remote_target",
      level: "info",
      message: "Claude ACP will run against the remote execution environment.",
      hint: "Remote ACP requires a bidirectional process target such as SSH or Paperclip's sandbox process-session bridge.",
    });
  }

  const cwd = resolveAdapterExecutionTargetCwd(target, asString(config.cwd, ""), process.cwd());
  try {
    await ensureAdapterExecutionTargetDirectory(`claude-acp-envtest-${Date.now()}`, target, cwd, {
      cwd,
      env: {},
      createIfMissing: true,
    });
    checks.push({
      code: "claude_acp_cwd_valid",
      level: "info",
      message: `Working directory is valid: ${cwd}`,
    });
  } catch (err) {
    checks.push({
      code: "claude_acp_cwd_invalid",
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
  }

  checks.push({
    code: nodeVersionMeetsClaudeAcpMinimum() ? "claude_acp_node_supported" : "claude_acp_node_unsupported",
    level: nodeVersionMeetsClaudeAcpMinimum() ? "info" : "error",
    message: nodeVersionMeetsClaudeAcpMinimum()
      ? `Node ${process.version} satisfies Claude ACP runtime requirements.`
      : `Node ${process.version} (${process.execPath}) does not satisfy Claude ACP runtime requirements.`,
    hint: nodeVersionMeetsClaudeAcpMinimum()
      ? undefined
      : `Run Claude ACP with Node >=${MIN_ACP_NODE_VERSION} or switch engine=cli.`,
  });

  const command = await resolveClaudeAcpCommandForTarget(config, target);
  const commandResolvable = await commandIsResolvable(command, {
    config,
    executionTarget: ctx.executionTarget,
  });
  checks.push({
    code: commandResolvable ? "claude_acp_command_resolvable" : "claude_acp_command_missing",
    level: commandResolvable ? "info" : "error",
    message: commandResolvable
      ? `Claude ACP server command is executable: ${command}`
      : `Claude ACP server command is not available: ${command}`,
    hint: commandResolvable
      ? undefined
      : "Install dependencies so @agentclientprotocol/claude-agent-acp is present, or set agentCommand to a valid Claude ACP server command.",
  });

  const envConfig = parseObject(config.env);
  const considerHostEnv = !targetIsRemote && !config.managedAiConnection;
  const hasBedrock =
    envConfig.CLAUDE_CODE_USE_BEDROCK === "1" ||
    envConfig.CLAUDE_CODE_USE_BEDROCK === "true" ||
    (considerHostEnv && process.env.CLAUDE_CODE_USE_BEDROCK === "1") ||
    (considerHostEnv && process.env.CLAUDE_CODE_USE_BEDROCK === "true") ||
    isNonEmpty(envConfig.ANTHROPIC_BEDROCK_BASE_URL) ||
    (considerHostEnv && isNonEmpty(process.env.ANTHROPIC_BEDROCK_BASE_URL));
  const configApiKey = envConfig.ANTHROPIC_API_KEY;
  const hostApiKey = considerHostEnv ? process.env.ANTHROPIC_API_KEY : undefined;
  const hostOauthToken = considerHostEnv ? process.env.CLAUDE_CODE_OAUTH_TOKEN : undefined;
  const hostAuthToken = considerHostEnv ? process.env.ANTHROPIC_AUTH_TOKEN : undefined;
  const hostConfigDir = considerHostEnv ? process.env.CLAUDE_CONFIG_DIR : undefined;
  if (hasBedrock) {
    checks.push({
      code: "claude_acp_bedrock_auth",
      level: "info",
      message: "AWS Bedrock auth detected. Claude ACP will use Bedrock for inference.",
      hint: "Ensure AWS credentials and AWS_REGION are configured in this environment.",
    });
  } else if (isNonEmpty(configApiKey) || isNonEmpty(hostApiKey)) {
    const source = isNonEmpty(configApiKey) ? "adapter config env" : "server environment";
    const selectedApiKey = Boolean(config.managedAiConnection) || isNonEmpty(configApiKey);
    checks.push({
      code: "claude_acp_anthropic_api_key_detected",
      level: selectedApiKey ? "info" : "warn",
      message: selectedApiKey ? "Using the selected Claude API connection." : "ANTHROPIC_API_KEY is set. Claude ACP will use API-key auth instead of subscription credentials.",
      detail: `Detected in ${source}.`,
      hint: selectedApiKey ? undefined : "Unset ANTHROPIC_API_KEY if you want subscription-based Claude login behavior.",
    });
  } else if (
    isNonEmpty(envConfig.CLAUDE_CODE_OAUTH_TOKEN) ||
    (considerHostEnv && isNonEmpty(process.env.CLAUDE_CODE_OAUTH_TOKEN))
  ) {
    const source = isNonEmpty(envConfig.CLAUDE_CODE_OAUTH_TOKEN)
      ? "configured environment variables"
      : "server environment";
    checks.push({
      code: "claude_oauth_token_configured",
      level: "info",
      message:
        "CLAUDE_CODE_OAUTH_TOKEN is set. Claude ACP will authenticate with the configured subscription token; no stored login is needed on the execution target.",
      detail: `Detected in ${source}.`,
    });
  } else if (!targetIsRemote) {
    checks.push({
      code: "claude_acp_subscription_mode_possible",
      level: "info",
      message: "ANTHROPIC_API_KEY is not set; subscription-based auth can be used if Claude is logged in.",
    });
  }

  // Run a real hello probe for every target when Bedrock and a config API key
  // are both absent. A local target inherits the host environment, so the real
  // ACP run authenticates with a host ANTHROPIC_API_KEY. The probe seeds the
  // same host key below when the config sets none, so the probe uses the
  // credential the real run receives and does not report a false auth-required.
  // A remote target does not inherit the host env, so considerHostEnv is false
  // and the probe never reads the host key. The CLI lane already probes every
  // target; the ACP lane now matches it, so a local or SSH target no longer
  // reports a pass without a credential check. Prepare the sandbox the same way
  // the CLI lane does — install the Claude CLI when it is absent and materialize
  // the managed CLAUDE_CONFIG_DIR. The preparation is a no-op for a local or SSH
  // target. The probe returns the canonical adapter_auth_missing signal only for
  // a sandbox target, and a distinct warn check when the probe cannot run. The
  // user interface reads the canonical signal to offer login on the sandbox ACP
  // path.
  if (!hasBedrock && !isNonEmpty(configApiKey)) {
    const probeEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(envConfig)) {
      if (typeof value === "string") probeEnv[key] = value;
    }
    // Seed the host ANTHROPIC_API_KEY when the config sets no key, so the probe
    // env matches the credential the real local run inherits from the host.
    if (isNonEmpty(hostApiKey) && !isNonEmpty(probeEnv.ANTHROPIC_API_KEY)) {
      probeEnv.ANTHROPIC_API_KEY = hostApiKey.trim();
    }
    // Seed the host CLAUDE_CODE_OAUTH_TOKEN the same way. A local ACP run
    // inherits a host subscription OAuth token, so the probe must receive the
    // same token. Without this seed a valid host OAuth-token setup reports a
    // false claude_hello_probe_auth_required and fails the Test lane.
    if (isNonEmpty(hostOauthToken) && !isNonEmpty(probeEnv.CLAUDE_CODE_OAUTH_TOKEN)) {
      probeEnv.CLAUDE_CODE_OAUTH_TOKEN = hostOauthToken.trim();
    }
    // Seed the host ANTHROPIC_AUTH_TOKEN the same way. A local ACP run inherits
    // a host bearer auth token, so the probe must receive the same token.
    // Without this seed a valid host ANTHROPIC_AUTH_TOKEN setup reports a false
    // claude_hello_probe_auth_required and fails the Test lane.
    if (isNonEmpty(hostAuthToken) && !isNonEmpty(probeEnv.ANTHROPIC_AUTH_TOKEN)) {
      probeEnv.ANTHROPIC_AUTH_TOKEN = hostAuthToken.trim();
    }
    // Seed the host CLAUDE_CONFIG_DIR the same way. A local ACP run reads the
    // stored Claude login from the host CLAUDE_CONFIG_DIR, so the probe must
    // read the same stored login. Without this seed a valid host stored login
    // reports a false claude_hello_probe_auth_required and fails the Test lane.
    if (isNonEmpty(hostConfigDir) && !isNonEmpty(probeEnv.CLAUDE_CONFIG_DIR)) {
      probeEnv.CLAUDE_CONFIG_DIR = hostConfigDir.trim();
    }
    const runId = `claude-acp-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let cleanupManagedProbe: (() => Promise<void>) | undefined;
    try {
      checks.push(
        ...(await prepareSandboxClaudeProbeRuntime({
          registerCleanup: (cleanup) => { cleanupManagedProbe = cleanup; },
          managedAiConnection: Boolean(config.managedAiConnection),
          runId,
          target,
          cwd,
          companyId: ctx.companyId,
          env: probeEnv,
          installCommand: SANDBOX_INSTALL_COMMAND,
          detectCommand: "claude",
          targetIsRemote,
          targetIsSandbox,
          helloProbeTimeoutSec: asNumber(config.helloProbeTimeoutSec, targetIsSandbox ? 90 : 45),
        })),
      );
      const canProbe = !checks.some((check) => check.code === "claude_managed_config_dir_failed");
      if (canProbe) {
        checks.push(...(await probeClaudeAcpSandboxLogin({ config, target, env: probeEnv })));
      }
    } finally {
      await cleanupManagedProbe?.();
    }
  }

  const mode = firstNonEmptyString(config.mode, config.acpMode) ?? DEFAULT_ACP_ENGINE_MODE;
  const warmHandleIdleMs = asNumber(
    config.warmHandleIdleMs ?? config.acpWarmHandleIdleMs,
    DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS,
  );
  checks.push({
    code: "claude_acp_runtime_scaffold",
    level: "info",
    message: "Claude ACP runtime execution is available through the shared ACP engine.",
    detail: `mode=${mode}; warmHandleIdleMs=${warmHandleIdleMs}`,
  });

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}

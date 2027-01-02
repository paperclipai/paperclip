import { readInstructionsFile } from "@paperclipai/adapter-utils/folder-files";
import { asStringArray } from "@paperclipai/adapter-utils/server-utils";
import { applyObservabilityEnvironment } from "@paperclipai/adapter-utils/agent-observability";
import { prepareCodexObservabilityProfile, selectedCodexProfile, replaceCodexProfileArgs, disableCodexObservabilityArgs } from "@paperclipai/adapter-utils/codex-observability-profile";
import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { createUsageCheckpointLog } from "@paperclipai/adapter-utils/usage-checkpoint";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { inferOpenAiCompatibleBiller, resolveManagedOpenAiBilling, type AdapterExecutionContext, type AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { buildCodexAuthInboundProvision } from "./codex-auth-merge-scripts.js";
import { copyBackCodexAuth } from "./codex-auth-copyback.js";
import { prepareCodexSshSessionState } from "./ssh-session-state.js";
import { readCodexSshHostHome, readCodexSshHostProfile, buildCodexSshHostRuntimeInstall } from "./ssh-host-runtime.js";
import { shellQuote } from "@paperclipai/adapter-utils/ssh";
import {
  ensureCodexAuthCacheEntryDir,
  isCodexAuthCacheEnabled,
  readSubscriptionAccountId,
  resolveCodexAuthCacheEntryPath,
  selectVendCredential,
} from "./codex-auth-cache.js";
import {
  managedRemoteHomeEnvironment,
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  overrideAdapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  adapterExecutionTargetUsesPaperclipBridge,
  describeAdapterExecutionTarget,
  adapterExecutionTargetSetupEnv,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  filterRuntimeMcpServersForExecutionTarget,
  prepareAdapterExecutionTargetRuntime,
  adapterExecutionTargetDuplexObservabilityRecorder,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetTimeoutSec,
  resolveAdapterExecutionTargetCommandForLogs,
  runAdapterExecutionTargetProcess,
  runAdapterExecutionTargetShellCommand,
  startAdapterExecutionTargetPaperclipBridge,
} from "@paperclipai/adapter-utils/execution-target";
import {
  asString,
  asNumber,
  parseObject,
  buildPaperclipEnv,
  buildInvocationEnvForLogs,
  ensureAbsoluteDirectory,
  ensurePaperclipSkillSymlink,
  ensurePathInEnv,
  refreshPaperclipWorkspaceEnvForExecution,
  isPaperclipSkillSourceMissing,
  readPaperclipRuntimeSkillEntries,
  readPaperclipIssueWorkModeFromContext,
  renderTemplate,
  hydrateFreshSessionHandoff,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
  isPaperclipRecoveryWakePayload,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  joinPromptSections,
} from "@paperclipai/adapter-utils/server-utils";
import {
  parseLocalProcessFilesystemScope,
  parseLocalProcessSandboxExtraPaths,
  parseLocalProcessNetworkAllowlist,
  parseLocalProcessNetworkScope,
  type LocalProcessSandboxOptions,
} from "@paperclipai/adapter-utils/local-process-sandbox";
import {
  parseCodexJsonl, createCodexJsonlParser,
  classifyCodexAuthRefreshFailure,
  extractCodexRetryNotBefore,
  isCodexHarnessCrash,
  isCodexProviderQuotaError,
  isCodexTransientUpstreamError,
  isCodexUnknownSessionError,
} from "./parse.js";
import {
  codexHomeHasUsableAuth,
  evaluateCodexCredentialReadiness,
  isManagedCodexHomePath,
  pathExists,
  prepareManagedCodexHome,
  resolveManagedCodexHomeDir,
  resolveSharedCodexHomeDir,
  seedManagedCodexHome,
  stageCodexHomeForSync,
  mergeManagedCodexMcpGateways,
  writeManagedCodexMcpConfig,
  type ManagedCodexMcpGateway,
} from "./codex-home.js";
import {
  CODEX_SANDBOX_AUTH_EXISTS_COMMAND,
  CODEX_SANDBOX_AUTH_PRECEDENCE_WARNING,
  CODEX_SANDBOX_AUTH_PRECEDENCE_WARNING_LOG_LINE,
  resolveCodexAuthPrecedence,
} from "./auth-precedence.js";
import { prepareCodexRuntimeConfig } from "./runtime-config.js";
import { resolveCodexDesiredSkillNames } from "./skills.js";
import { buildCodexExecArgs } from "./codex-args.js";
import { resolveCodexLocalCliPolicy, SANDBOX_INSTALL_COMMAND } from "../index.js";
import {
  CODEX_OUTPUT_INACTIVITY_MONITOR_SIGTERM_GRACE_MS,
  createCodexOutputInactivityMonitor,
  formatOutputInactivityMonitorErrorMessage,
  resolveCodexInactivityTimeout,
} from "./output-inactivity-monitor.js";
import {
  CODEX_PROCESS_ACTIVITY_POLL_INTERVAL_MS,
  createCodexProcessActivityMonitor,
  type CodexProcessActivityMonitorHandle,
} from "./process-activity-monitor.js";
import {
  createCodexAcpExecutor,
  resolveCodexExecutionEngineForRun,
} from "./acp.js";
import {
  buildRemoteCodexProjectConfigReadCommand,
  CodexProjectConfigReadError,
  codexShellEnvironmentKeys,
  extractCodexCliDirectoryOverrides,
  findCodexProjectShellEnvConflictInDirectories,
  findCodexProjectShellEnvConflictInFiles,
  findPaperclipShellEnvOverrideInCodexCliArgs,
  formatCodexProjectShellEnvConflictError,
  parseRemoteCodexProjectConfigReadOutput,
  resolveCodexProjectInspectionDirectories,
  type CodexProjectShellEnvConflict,
} from "@paperclipai/adapter-utils/codex-shell-environment";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const executeCodexAcp = createCodexAcpExecutor();
const CODEX_ROLLOUT_NOISE_RE =
  /^\d{4}-\d{2}-\d{2}T[^\s]+\s+ERROR\s+codex_core::rollout::list:\s+state db missing rollout path for thread\s+[a-z0-9-]+$/i;

function stripCodexRolloutNoise(text: string): string {
  const parts = text.split(/\r?\n/);
  const kept: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      kept.push(part);
      continue;
    }
    if (CODEX_ROLLOUT_NOISE_RE.test(trimmed)) continue;
    kept.push(part);
  }
  return kept.join("\n");
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

// Benign stderr lines that never explain a nonzero exit and must not be
// surfaced as the run error: Codex always prints the YOLO approvals warning
// because this adapter passes the approvals-bypass flag itself, and
// "[paperclip] ..." lines are diagnostics the adapter injected (e.g. ACP
// fallback notes). Keep this list conservative so real errors are never
// skipped.
const BENIGN_CODEX_STDERR_LINE_RES: readonly RegExp[] = [
  /^YOLO mode is enabled\b/i,
  /^\[paperclip\]/,
];

function isBenignCodexStderrLine(line: string): boolean {
  return BENIGN_CODEX_STDERR_LINE_RES.some((re) => re.test(line));
}

export function firstMeaningfulStderrLine(text: string): string {
  const meaningful = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !isBenignCodexStderrLine(line));
  return meaningful ?? firstNonEmptyLine(text);
}

function signalCodexChild(
  target: { pid: number | null; processGroupId: number | null },
  signal: NodeJS.Signals,
): boolean {
  if (process.platform !== "win32" && target.processGroupId && target.processGroupId > 0) {
    try {
      process.kill(-target.processGroupId, signal);
      return true;
    } catch {
      // Fall back to direct child signal if group signaling fails (e.g. group already gone).
    }
  }
  if (target.pid && target.pid > 0) {
    try {
      process.kill(target.pid, signal);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function hasNonEmptyEnvValue(env: Record<string, string>, key: string): boolean {
  const raw = env[key];
  return typeof raw === "string" && raw.trim().length > 0;
}

function resolveCodexBillingType(env: Record<string, string>): "api" | "subscription" {
  // Codex uses API-key auth when OPENAI_API_KEY is present; otherwise rely on local login/session auth.
  return hasNonEmptyEnvValue(env, "OPENAI_API_KEY") ? "api" : "subscription";
}

function resolveCodexBiller(env: Record<string, string>, billingType: "api" | "subscription"): string {
  const openAiCompatibleBiller = inferOpenAiCompatibleBiller(env, "openai");
  if (openAiCompatibleBiller === "openrouter" || openAiCompatibleBiller === "boundless") return openAiCompatibleBiller;
  return billingType === "subscription" ? "chatgpt" : openAiCompatibleBiller ?? "openai";
}

async function isLikelyPaperclipRepoRoot(candidate: string): Promise<boolean> {
  const [hasWorkspace, hasPackageJson, hasServerDir, hasAdapterUtilsDir] = await Promise.all([
    pathExists(path.join(candidate, "pnpm-workspace.yaml")),
    pathExists(path.join(candidate, "package.json")),
    pathExists(path.join(candidate, "server")),
    pathExists(path.join(candidate, "packages", "adapter-utils")),
  ]);

  return hasWorkspace && hasPackageJson && hasServerDir && hasAdapterUtilsDir;
}

async function isLikelyPaperclipRuntimeSkillPath(
  candidate: string,
  skillName: string,
  options: { requireSkillMarkdown?: boolean } = {},
): Promise<boolean> {
  if (path.basename(candidate) !== skillName) return false;
  const skillsRoot = path.dirname(candidate);
  if (path.basename(skillsRoot) !== "skills") return false;
  if (options.requireSkillMarkdown !== false && !(await pathExists(path.join(candidate, "SKILL.md")))) {
    return false;
  }

  let cursor = path.dirname(skillsRoot);
  for (let depth = 0; depth < 6; depth += 1) {
    if (await isLikelyPaperclipRepoRoot(cursor)) return true;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  return false;
}

async function pruneBrokenUnavailablePaperclipSkillSymlinks(
  skillsHome: string,
  allowedSkillNames: Iterable<string>,
  onLog: AdapterExecutionContext["onLog"],
) {
  const allowed = new Set(Array.from(allowedSkillNames));
  const entries = await fs.readdir(skillsHome, { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    if (allowed.has(entry.name) || !entry.isSymbolicLink()) continue;

    const target = path.join(skillsHome, entry.name);
    const linkedPath = await fs.readlink(target).catch(() => null);
    if (!linkedPath) continue;

    const resolvedLinkedPath = path.resolve(path.dirname(target), linkedPath);
    if (await pathExists(resolvedLinkedPath)) continue;
    if (
      !(await isLikelyPaperclipRuntimeSkillPath(resolvedLinkedPath, entry.name, {
        requireSkillMarkdown: false,
      }))
    ) {
      continue;
    }

    await fs.unlink(target).catch(() => {});
    await onLog(
      "stdout",
      `[paperclip] Removed stale Codex skill "${entry.name}" from ${skillsHome}\n`,
    );
  }
}

function resolveCodexSkillsDir(codexHome: string): string {
  return path.join(codexHome, "skills");
}

type EnsureCodexSkillsInjectedOptions = {
  skillsHome?: string;
  skillsEntries?: Array<{ key: string; runtimeName: string; source: string }>;
  desiredSkillNames?: string[];
  linkSkill?: (source: string, target: string) => Promise<void>;
};

type CodexTransientFallbackMode =
  | "same_session"
  | "safer_invocation"
  | "fresh_session"
  | "fresh_session_safer_invocation";

function readCodexTransientFallbackMode(context: Record<string, unknown>): CodexTransientFallbackMode | null {
  const value = asString(context.codexTransientFallbackMode, "").trim();
  switch (value) {
    case "same_session":
    case "safer_invocation":
    case "fresh_session":
    case "fresh_session_safer_invocation":
      return value;
    default:
      return null;
  }
}

function fallbackModeUsesSaferInvocation(mode: CodexTransientFallbackMode | null): boolean {
  return mode === "safer_invocation" || mode === "fresh_session_safer_invocation";
}

function fallbackModeUsesFreshSession(mode: CodexTransientFallbackMode | null): boolean {
  return mode === "fresh_session" || mode === "fresh_session_safer_invocation";
}

function managedMcpGatewaysFromContext(context: Record<string, unknown>): ManagedCodexMcpGateway[] {
  const managedMcp = parseObject(context.paperclipManagedMcp);
  if (managedMcp.managedMcpOnly !== true) return [];
  const gateways = Array.isArray(managedMcp.gateways) ? managedMcp.gateways : [];
  return gateways
    .map((raw): ManagedCodexMcpGateway | null => {
      const gateway = parseObject(raw);
      const name = asString(gateway.name, "").trim();
      const endpointPath = asString(gateway.endpointPath, "").trim();
      const bearerToken = asString(gateway.bearerToken, "").trim();
      if (!name || !endpointPath || !bearerToken) return null;
      return { name, endpointPath, bearerToken };
    })
    .filter((gateway): gateway is ManagedCodexMcpGateway => Boolean(gateway));
}

type ResolvedExecutionTarget = ReturnType<typeof readAdapterExecutionTarget>;
type MaybeResolvedExecutionTarget = ResolvedExecutionTarget | undefined;

type SandboxCodexAuthProbeResult = "present" | "absent" | "unknown";

/**
 * Probe the sandbox for its own `~/.codex/auth.json`. "unknown" means the
 * probe itself failed (timeout, transport error, or a shell failure other
 * than `test`'s clean false) — callers that gate on the result must not
 * report that as a missing credential.
 */
async function probeSandboxCodexAuthJson(input: {
  runId: string;
  target: MaybeResolvedExecutionTarget;
  cwd: string;
}): Promise<SandboxCodexAuthProbeResult> {
  if (!input.target || input.target.kind !== "remote" || input.target.transport !== "sandbox") {
    return "absent";
  }

  try {
    const result = await runAdapterExecutionTargetShellCommand(
      input.runId,
      input.target,
      CODEX_SANDBOX_AUTH_EXISTS_COMMAND,
      {
        cwd: input.cwd,
        env: {},
        timeoutSec: 5,
      },
    );
    if (result.timedOut) return "unknown";
    if (result.exitCode === 0) return "present";
    return result.exitCode === 1 ? "absent" : "unknown";
  } catch {
    return "unknown";
  }
}

async function sandboxCodexAuthJsonExists(input: {
  runId: string;
  target: MaybeResolvedExecutionTarget;
  cwd: string;
}): Promise<boolean> {
  return (await probeSandboxCodexAuthJson(input)) === "present";
}

/**
 * Execute-time credential gate. A managed home with no host-side credentials
 * is still launchable when the run targets a sandbox whose image carries its
 * own Codex login (`~/.codex/auth.json` baked in during image setup): the
 * inbound auth merge ships the credential-less host home and keeps the
 * sandbox's credential, so the host is not a required credential source —
 * on managed cloud hosts a local Codex login never exists at all. The
 * sandbox is probed before the run is declared unlaunchable; non-sandbox
 * targets keep the strict host-side requirement.
 */
export async function assertCodexCredentialsLaunchable(input: {
  runId: string;
  companyId: string;
  configuredCodexHome: string | null;
  configuredApiKey: string | null;
  effectiveCodexHome: string;
  target: MaybeResolvedExecutionTarget;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<void> {
  const credentialReadiness = await evaluateCodexCredentialReadiness({
    env: input.env ?? process.env,
    companyId: input.companyId,
    configuredCodexHome: input.configuredCodexHome,
    configuredApiKey: input.configuredApiKey,
  });
  if (!credentialReadiness.managed || credentialReadiness.ready) return;

  const targetIsSandbox =
    input.target?.kind === "remote" && input.target.transport === "sandbox";
  if (targetIsSandbox) {
    const sandboxAuthJson = await probeSandboxCodexAuthJson({
      runId: input.runId,
      target: input.target,
      cwd: input.cwd,
    });
    if (sandboxAuthJson === "present") {
      await input.onLog(
        "stdout",
        `Using the sandbox's own Codex login; managed home "${input.effectiveCodexHome}" has no host credentials.\n`,
      );
      return;
    }
    if (sandboxAuthJson === "unknown") {
      // The probe failing is an operational problem, not evidence that the
      // sandbox lacks a login — proceeding lets a genuinely credentialed
      // sandbox run, and a credential-less one still fails at Codex's first
      // request with the provider's own error.
      await input.onLog(
        "stderr",
        `Could not verify the sandbox's Codex login (probe failed); proceeding. ` +
          `If the sandbox has no credentials, Codex will fail at its first request.\n`,
      );
      return;
    }
    throw new Error(
      `no Codex credentials provisioned for managed home "${input.effectiveCodexHome}" ` +
        `(no usable auth.json, OPENAI_API_KEY is empty, and the sandbox has no Codex login). ` +
        `Use a sandbox image that is signed in to Codex, configure a per-agent OPENAI_API_KEY, ` +
        `or sign in to Codex on the host with a ChatGPT subscription.`,
    );
  }

  throw new Error(
    `no Codex credentials provisioned for managed home "${input.effectiveCodexHome}" ` +
      `(no usable auth.json and OPENAI_API_KEY is empty). ` +
      `Sign in to Codex on the host with a ChatGPT subscription, or configure a per-agent ` +
      `OPENAI_API_KEY.`,
  );
}

async function emitSandboxAuthPrecedenceWarningIfNeeded(input: {
  runId: string;
  target: MaybeResolvedExecutionTarget;
  cwd: string;
  configuredApiKey: boolean;
  hostAuthJson: boolean;
  onLog: AdapterExecutionContext["onLog"];
  onEvent: AdapterExecutionContext["onEvent"];
}): Promise<void> {
  if (!input.target || input.target.kind !== "remote" || input.target.transport !== "sandbox") {
    return;
  }

  const sandboxAuthJson = await sandboxCodexAuthJsonExists({
    runId: input.runId,
    target: input.target,
    cwd: input.cwd,
  });
  const resolution = resolveCodexAuthPrecedence({
    configuredApiKey: input.configuredApiKey,
    hostAuthJson: input.hostAuthJson,
    sandboxAuthJson,
  });
  if (!resolution.shouldWarn) return;

  await input.onLog("stderr", CODEX_SANDBOX_AUTH_PRECEDENCE_WARNING_LOG_LINE);
  await input.onEvent?.({
    eventType: "codex.auth_precedence_warning",
    stream: "system",
    level: "warn",
    message: CODEX_SANDBOX_AUTH_PRECEDENCE_WARNING,
    payload: {
      configuredApiKey: input.configuredApiKey,
      hostAuthJson: input.hostAuthJson,
      sandboxAuthJson,
      winner: resolution.winner,
      sandboxLoginShadowed: resolution.sandboxLoginShadowed,
    },
  });
}

function buildCodexTransientHandoffNote(input: {
  previousSessionId: string | null;
  fallbackMode: CodexTransientFallbackMode;
  continuationSummaryBody: string | null;
}): string {
  return [
    "Paperclip session handoff:",
    input.previousSessionId ? `- Previous session: ${input.previousSessionId}` : "",
    "- Rotation reason: repeated Codex transient remote-compaction failures",
    `- Fallback mode: ${input.fallbackMode}`,
    input.continuationSummaryBody
      ? `- Issue continuation summary: ${input.continuationSummaryBody.slice(0, 1_500)}`
      : "",
    "Continue from the current task state. Rebuild only the minimum context you need.",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function ensureCodexSkillsInjected(
  onLog: AdapterExecutionContext["onLog"],
  options: EnsureCodexSkillsInjectedOptions = {},
) {
  const allSkillsEntries = options.skillsEntries
    ?? (await readPaperclipRuntimeSkillEntries({}, __moduleDir)).filter(
      (entry) => !isPaperclipSkillSourceMissing(entry),
    );
  const desiredSkillNames =
    options.desiredSkillNames ?? allSkillsEntries.map((entry) => entry.key);
  const desiredSet = new Set(desiredSkillNames);
  const skillsEntries = allSkillsEntries.filter((entry) => desiredSet.has(entry.key));
  if (skillsEntries.length === 0) return;

  const skillsHome = options.skillsHome ?? resolveCodexSkillsDir(resolveSharedCodexHomeDir());
  await fs.mkdir(skillsHome, { recursive: true });
  const linkSkill = options.linkSkill;
  for (const entry of skillsEntries) {
    const target = path.join(skillsHome, entry.runtimeName);

    try {
      const existing = await fs.lstat(target).catch(() => null);
      if (existing?.isSymbolicLink()) {
        const linkedPath = await fs.readlink(target).catch(() => null);
        const resolvedLinkedPath = linkedPath
          ? path.resolve(path.dirname(target), linkedPath)
          : null;
        if (
          resolvedLinkedPath &&
          resolvedLinkedPath !== entry.source &&
          (await isLikelyPaperclipRuntimeSkillPath(resolvedLinkedPath, entry.runtimeName))
        ) {
          await fs.unlink(target);
          if (linkSkill) {
            await linkSkill(entry.source, target);
          } else {
            await fs.symlink(entry.source, target);
          }
          await onLog(
            "stdout",
            `[paperclip] Repaired Codex skill "${entry.runtimeName}" into ${skillsHome}\n`,
          );
          continue;
        }
      }

      const result = await ensurePaperclipSkillSymlink(entry.source, target, linkSkill);
      if (result === "skipped") continue;

      await onLog(
        "stdout",
        `[paperclip] ${result === "repaired" ? "Repaired" : "Injected"} Codex skill "${entry.runtimeName}" into ${skillsHome}\n`,
      );
    } catch (err) {
      await onLog(
        "stderr",
        `[paperclip] Failed to inject Codex skill "${entry.key}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  await pruneBrokenUnavailablePaperclipSkillSymlinks(
    skillsHome,
    skillsEntries.map((entry) => entry.runtimeName),
    onLog,
  );
}

async function buildCodexProjectShellEnvConflictResult(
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

async function buildCodexProjectShellEnvProbeFailureResult(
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

async function inspectRemoteCodexProjectDirectories(input: {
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

function splitRemoteCopyInspectionDirectories(input: {
  localCwd: string;
  cliExtraArgs: readonly string[];
}): { localDirs: string[]; remoteAbsoluteDirs: string[]; remoteRelativeOverrides: string[] } {
  const resolvedLocalCwd = path.resolve(input.localCwd);
  const localDirs = new Set<string>([resolvedLocalCwd]);
  const remoteAbsoluteDirs = new Set<string>();
  const remoteRelativeOverrides: string[] = [];
  for (const override of extractCodexCliDirectoryOverrides(input.cliExtraArgs)) {
    if (path.posix.isAbsolute(override) || path.isAbsolute(override)) {
      remoteAbsoluteDirs.add(path.posix.resolve("/", override));
      continue;
    }
    // Always re-probe every relative override on the prepared remote target too,
    // because a symlink inside the synced checkout can resolve to a remote-only
    // or differently targeted path on the target host.
    remoteRelativeOverrides.push(override);
    const candidateLocal = path.resolve(resolvedLocalCwd, override);
    const relative = path.relative(resolvedLocalCwd, candidateLocal);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      localDirs.add(candidateLocal);
    }
  }
  return {
    localDirs: [...localDirs],
    remoteAbsoluteDirs: [...remoteAbsoluteDirs],
    remoteRelativeOverrides,
  };
}

async function hasDirectGitMarker(directory: string): Promise<boolean> {
  return fs.lstat(path.join(path.resolve(directory), ".git")).then(() => true, () => false);
}

async function hasEnclosingGitMarker(directory: string): Promise<boolean> {
  let current = path.resolve(directory);
  while (true) {
    if (await hasDirectGitMarker(current)) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const rawConfig = parseObject(ctx.config);
  const rawContext = parseObject(ctx.context);
  const workspaceContext = parseObject(rawContext.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const targetWorkspaceRealization = executionTarget?.workspaceRealization ?? null;
  const configuredCwd = asString(rawConfig.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = targetWorkspaceRealization?.mode === "in_place"
    ? targetWorkspaceRealization.authoritativeRoot
    : useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);
  const cliExtraArgs = resolveCodexLocalCliPolicy(rawConfig).extraArgs;

  const cliConfigConflict = findPaperclipShellEnvOverrideInCodexCliArgs(cliExtraArgs);
  if (cliConfigConflict) {
    return buildCodexProjectShellEnvConflictResult(cliConfigConflict, ctx.onLog);
  }

  let localInspectionDirs: string[] = [];
  let remoteInspectionDirs: string[] = [];
  let remoteRelativeOverrides: string[] = [];
  let remoteBaseCwdMissing = false;
  let remoteBaseCwd = "";
  let checkoutIsRemoteOnly = false;
  if (!executionTargetIsRemote) {
    localInspectionDirs = resolveCodexProjectInspectionDirectories(cwd, cliExtraArgs, "native");
  } else {
    remoteBaseCwd = targetWorkspaceRealization?.mode === "in_place"
      ? targetWorkspaceRealization.authoritativeRoot
      : executionTarget?.kind === "remote"
        ? executionTarget.remoteCwd
        : "";
    checkoutIsRemoteOnly =
      targetWorkspaceRealization?.mode === "in_place" || (!effectiveWorkspaceCwd && !configuredCwd);
    if (checkoutIsRemoteOnly) {
      if (remoteBaseCwd) {
        remoteInspectionDirs = resolveCodexProjectInspectionDirectories(remoteBaseCwd, cliExtraArgs, "posix");
      } else {
        remoteBaseCwdMissing = true;
      }
    } else {
      const split = splitRemoteCopyInspectionDirectories({
        localCwd: cwd,
        cliExtraArgs,
      });
      localInspectionDirs = split.localDirs;
      remoteInspectionDirs = split.remoteAbsoluteDirs;
      remoteRelativeOverrides = split.remoteRelativeOverrides;
    }
  }

  if (localInspectionDirs.length > 0) {
    let shellEnvConflict: CodexProjectShellEnvConflict | null;
    try {
      shellEnvConflict = await findCodexProjectShellEnvConflictInDirectories(localInspectionDirs);
    } catch (error) {
      if (error instanceof CodexProjectConfigReadError) {
        return buildCodexProjectShellEnvProbeFailureResult(error.message, ctx.onLog);
      }
      throw error;
    }
    if (shellEnvConflict) {
      return buildCodexProjectShellEnvConflictResult(shellEnvConflict, ctx.onLog);
    }
  }

  const engineSelection = await resolveCodexExecutionEngineForRun(ctx);
  if (engineSelection.unavailableReason) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "adapter_engine_unavailable",
      errorMessage: engineSelection.unavailableReason,
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
    };
  }

  if (executionTargetIsRemote) {
    if (remoteBaseCwdMissing) {
      return buildCodexProjectShellEnvProbeFailureResult(
        "Failed to resolve remote Codex workspace directory to verify shell_environment_policy.set before starting codex_local.",
        ctx.onLog,
      );
    }
    // ACP does not forward CLI `--cd` overrides and stages remote copy runs
    // under `remoteBaseCwd/.paperclip-runtime/runs/<session-key>/workspace`.
    // SSH staging creates a `.git` boundary for any subdirectory of a local Git
    // repository, whereas sandbox staging only creates one when `cwd` itself is
    // a Git root; otherwise Codex walks up into `remoteBaseCwd` and its ancestors.
    const localCopyCreatesRemoteGitBoundary =
      executionTarget?.kind === "remote" && executionTarget.transport === "ssh"
        ? await hasEnclosingGitMarker(cwd)
        : await hasDirectGitMarker(cwd);
    const acpCopyInheritsRemoteAncestors =
      engineSelection.engine === "acp"
      && !checkoutIsRemoteOnly
      && Boolean(remoteBaseCwd)
      && !localCopyCreatesRemoteGitBoundary;
    const upfrontRemoteDirs = acpCopyInheritsRemoteAncestors
      ? [...new Set([...remoteInspectionDirs, remoteBaseCwd])]
      : remoteInspectionDirs;
    const upfrontRemoteFailure = await inspectRemoteCodexProjectDirectories({
      runId: ctx.runId,
      executionTarget,
      directories: upfrontRemoteDirs,
      onLog: ctx.onLog,
    });
    if (upfrontRemoteFailure) {
      return upfrontRemoteFailure;
    }
  }

  if (engineSelection.engine === "acp") {
    return executeCodexAcp(ctx);
  }

  const { runId, agent, runtime, config, context, onLog, onMeta, onEvent, onSpawn, authToken } = ctx;

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const command = asString(config.command, "codex");
  const model = asString(config.model, "");

  const workspaceStrategy = asString(workspaceContext.strategy, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const workspaceBranch = asString(workspaceContext.branchName, "");
  const workspaceWorktreePath = asString(workspaceContext.worktreePath, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimeServiceIntents = Array.isArray(context.paperclipRuntimeServiceIntents)
    ? context.paperclipRuntimeServiceIntents.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimeServices = Array.isArray(context.paperclipRuntimeServices)
    ? context.paperclipRuntimeServices.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimePrimaryUrl = asString(context.paperclipRuntimePrimaryUrl, "");
  const envConfig = parseObject(config.env);
  const useSshHostAuth = executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === true;
  let configuredCodexHome =
    !useSshHostAuth && typeof envConfig.CODEX_HOME === "string" && envConfig.CODEX_HOME.trim().length > 0
      ? path.resolve(envConfig.CODEX_HOME.trim())
      : null;
  const configuredOpenAiApiKey =
    typeof envConfig.OPENAI_API_KEY === "string" && envConfig.OPENAI_API_KEY.trim().length > 0
      ? envConfig.OPENAI_API_KEY.trim()
      : null;
  const skillSourceHome = configuredCodexHome;
  const connectorSkillDigest = typeof config.paperclipConnectorSkillDigest === "string"
    && /^[a-f0-9]{64}$/.test(config.paperclipConnectorSkillDigest) ? config.paperclipConnectorSkillDigest : null;
  const codexSkillEntries = (await readPaperclipRuntimeSkillEntries(config, __moduleDir))
    .filter((entry) => !isPaperclipSkillSourceMissing(entry));
  const desiredSkillNames = resolveCodexDesiredSkillNames(config, codexSkillEntries);
  const desiredSet = new Set(desiredSkillNames);
  // An explicit inventory is the server's authorized execution selection. Include
  // empty inventories: revocation must not fall back to a previously populated home.
  let runtimeSkillDigest = Array.isArray(config.paperclipRuntimeSkills)
    ? createHash("sha256").update(JSON.stringify({ connectorSkillDigest,
      skills: codexSkillEntries.filter(entry => desiredSet.has(entry.key))
        .map(entry => [entry.key, entry.source]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    })).digest("hex")
    : connectorSkillDigest;
  const runtimeCredentialHome = runtimeSkillDigest && !useSshHostAuth
    ? skillSourceHome ?? await prepareManagedCodexHome(process.env, onLog, agent.companyId, { apiKey: configuredOpenAiApiKey })
    : null;
  if (runtimeSkillDigest && !useSshHostAuth) {
    const credentialHome = runtimeCredentialHome!;
    const credentialBytes = await fs.readFile(path.join(credentialHome, "auth.json")).catch(() => null);
    const selectedConfig = await fs.readFile(path.join(credentialHome, "config.toml")).catch(() => null);
    // Keep selected-home provider/MCP edits (and removals) in the launched home.
    const selectedConfigDigest = selectedConfig ? createHash("sha256").update(selectedConfig).digest("hex") : null;
    // Copy-back may retain a refreshed regular credential in a generated home.
    // Account switches must select a different home, while token refreshes for
    // the same subscription identity preserve its cache and session state.
    const credentialIdentity = credentialBytes
      ? readSubscriptionAccountId(credentialBytes) ?? createHash("sha256").update(credentialBytes).digest("hex") : null;
    runtimeSkillDigest = createHash("sha256").update(JSON.stringify({
      runtimeSkillDigest, credentialHome, credentialIdentity, selectedConfigDigest, apiKey: envConfig.OPENAI_API_KEY ?? null,
    })).digest("hex");
    // Different authorized versions/assignments get separate homes, including
    // session state. Previously permitted private links cannot survive revocation.
    configuredCodexHome = path.join(resolveManagedCodexHomeDir(process.env, agent.companyId),
      connectorSkillDigest ? "connector-runtimes" : "skill-runtimes", agent.id, runtimeSkillDigest);
  }
  if (!executionTargetIsRemote) {
    await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  }
  // A configured CODEX_HOME that lives under the Paperclip-managed company tree
  // (the per-agent home set by the server isolation guard) still needs auth
  // seeded — it ships with no credentials and OPENAI_API_KEY="" by default.
  // Only a genuine external/user-supplied override is treated as self-managed
  // and left untouched.
  const configuredHomeIsManaged =
    configuredCodexHome != null &&
    isManagedCodexHomePath(process.env, agent.companyId, configuredCodexHome);
  // Identity-anchored cache vend (host to sandbox). Before the managed home is
  // seeded from the shared source `auth.json`, refresh the shared credential with
  // a strictly-newer cached copy of the SAME identity. The vend reads the host
  // identity first and resolves only that identity's cache slot; when the host
  // holds no credential it does nothing (no random pick). This keeps the change
  // additive: the managed home still symlinks the shared `auth.json`, now at its
  // freshest same-identity copy. The off-switch (default on) skips the vend.
  if (!useSshHostAuth && !config.managedAiConnection && isCodexAuthCacheEnabled(process.env)) {
    const sharedHomeAuthPath = path.join(resolveSharedCodexHomeDir(process.env), "auth.json");
    // This caller reads `process.env` directly and holds no separate `env`
    // object, so `selectVendCredential` falls back to its own `process.env`
    // default for the merge lock root.
    await selectVendCredential(
      sharedHomeAuthPath,
      (accountId) => resolveCodexAuthCacheEntryPath(process.env, accountId, agent.companyId),
      (line) => onLog("stdout", `${line}\n`),
    ).catch(async (error) => {
      // The vend is best-effort and additive. A vend failure must never block a
      // run: log and fall through to seed from the unrefreshed shared credential.
      await onLog(
        "stderr",
        `[paperclip] Codex auth cache: vend skipped after an error; using the shared credential as-is.\n`,
      );
      void error;
    });
  }
  if (!useSshHostAuth && configuredCodexHome == null) {
    await prepareManagedCodexHome(process.env, onLog, agent.companyId, {
      apiKey: configuredOpenAiApiKey,
    });
  }
  if (!useSshHostAuth && configuredHomeIsManaged && configuredCodexHome) {
    const seedEnv = runtimeSkillDigest ? {
      ...process.env, CODEX_HOME: runtimeCredentialHome ?? resolveManagedCodexHomeDir(process.env, agent.companyId),
    } : process.env;
    await seedManagedCodexHome(configuredCodexHome, seedEnv, onLog, {
      apiKey: configuredOpenAiApiKey,
    });
  }
  const defaultCodexHome = resolveManagedCodexHomeDir(process.env, agent.companyId);
  const effectiveCodexHome = configuredCodexHome ?? defaultCodexHome;
  await fs.mkdir(effectiveCodexHome, { recursive: true });

  // Never launch a managed CODEX_HOME with no credentials. Without auth.json
  // and with OPENAI_API_KEY="" the provider rejects every request with
  // "401 Missing bearer"; fail fast with a clear adapter error instead of
  // emitting unauthenticated calls. External overrides manage their own auth.
  // This is the execute-time backstop for the control plane's pre-dispatch
  // configuration-incomplete gate (see server heartbeat); both decide host
  // readiness through the same `evaluateCodexCredentialReadiness` predicate,
  // and sandbox targets are additionally allowed to supply their own login
  // (the pre-dispatch gate defers sandbox-destined runs here for exactly that
  // probe).
  if (!useSshHostAuth) await assertCodexCredentialsLaunchable({
    runId,
    companyId: agent.companyId,
    configuredCodexHome,
    configuredApiKey: configuredOpenAiApiKey,
    effectiveCodexHome,
    target: executionTarget,
    cwd,
    onLog,
  });
  // Merge custom model providers (PAPERCLIP_CODEX_PROVIDERS) into the managed
  // CODEX_HOME's config.toml BEFORE the home is shipped to a remote execution
  // target, so both local and sandboxed Codex processes pick up the routing.
  // A caller-owned home stays untouched. A generated skill home receives the
  // configured provider routing even when it seeds credentials from that home.
  const envConfigStrings = Object.fromEntries(
    Object.entries(envConfig).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const preparedRuntimeConfig = await prepareCodexRuntimeConfig({
    env: envConfigStrings,
    codexHome: useSshHostAuth || (configuredCodexHome && !runtimeSkillDigest) ? null : effectiveCodexHome,
  });
  // Curated allowlist dir staged for the remote `home` asset (see below). Held
  // here so the outer `finally` can remove it on every exit path (teardown and
  // error), never only the happy path.
  let stagedCodexHomeDir: string | null = null;
  let sshHostHome: Awaited<ReturnType<typeof readCodexSshHostHome>> | null = null;
  let sshHostProfilePath: string | null = null;
  let sshSessionState: Awaited<ReturnType<typeof prepareCodexSshSessionState>> | null = null;
  let observabilityProfile: Awaited<ReturnType<typeof prepareCodexObservabilityProfile>> | null = null;
  let observabilityPreparationFailed = false;
  const runSshHostConfigurationCommand = async (command: string) => {
    const result = await runAdapterExecutionTargetShellCommand(runId, executionTarget, command, { cwd: "/", env: {}, timeoutSec: 15 });
    if (result.exitCode !== 0 || result.timedOut) throw new Error("Cannot read remote Codex configuration");
    return result;
  };
  try {
    if (useSshHostAuth) {
      stagedCodexHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-host-runtime-"));
      sshHostHome = await readCodexSshHostHome({
        configuredHome: asString(envConfig.CODEX_HOME, "") || undefined,
        run: runSshHostConfigurationCommand,
      });
      await fs.writeFile(path.join(stagedCodexHomeDir, "config.toml"), sshHostHome.config, { mode: 0o600 });
      await fs.writeFile(path.join(stagedCodexHomeDir, ".paperclip-native-config-before"), sshHostHome.config, { mode: 0o600 });
    }
    const runtimeConfigurationHome = stagedCodexHomeDir ?? effectiveCodexHome;
    if (ctx.observability) {
      if (useSshHostAuth || isManagedCodexHomePath(process.env, agent.companyId, effectiveCodexHome)) {
        try {
          const sourceProfile = selectedCodexProfile(buildCodexExecArgs(config).args);
          if (sshHostHome && sourceProfile) {
            const content = await readCodexSshHostProfile({ home: sshHostHome.home, profile: sourceProfile, run: runSshHostConfigurationCommand });
            await fs.writeFile(path.join(runtimeConfigurationHome, `${sourceProfile}.config.toml`), content, { mode: 0o600 });
          }
          observabilityProfile = await prepareCodexObservabilityProfile({ home: runtimeConfigurationHome, runId,
            launch: ctx.observability, sourceProfile });
        } catch {
          observabilityPreparationFailed = true;
          await onLog("stderr", "[paperclip] Company observability configuration could not be prepared; execution continues with export disabled.\n");
        }
      } else await onLog("stderr", "[paperclip] Company observability is unavailable for a caller-owned Codex home.\n");
    }
    for (const note of preparedRuntimeConfig.notes) {
      await onLog("stdout", `[paperclip] ${note}\n`);
    }
    const paperclipBaseEnv = buildPaperclipEnv(agent, ctx.agentIdentity);
    const runtimeMcpGateways = filterRuntimeMcpServersForExecutionTarget(
      ctx.runtimeMcp?.getServers() ?? [],
      executionTarget,
      ctx.authToken,
    ).map((server) => ({
      name: server.name,
      endpointPath: server.url,
      bearerToken: server.token,
    }));
    const managedMcpGateways = mergeManagedCodexMcpGateways(
      runtimeMcpGateways,
      managedMcpGatewaysFromContext(context),
    );
    const managedMcp = await writeManagedCodexMcpConfig({
      codexHome: runtimeConfigurationHome,
      apiBaseUrl: paperclipBaseEnv.PAPERCLIP_API_URL,
      gateways: managedMcpGateways,
    });
    if (managedMcpGateways.length > 0) {
      await onLog(
        "stdout",
        `[paperclip] Wrote ${managedMcpGateways.length} managed MCP gateway(s) into Codex config "${managedMcp.configPath}".\n`,
      );
    }
    for (const warning of managedMcp.warnings) {
      await onLog("stderr", `[paperclip] ${warning}\n`);
    }
    // Inject skills into the same CODEX_HOME that Codex will actually run with
    // (managed home in the default case, or an explicit override from adapter config).
    const codexSkillsDir = resolveCodexSkillsDir(runtimeConfigurationHome);
    await ensureCodexSkillsInjected(
      onLog,
      {
        skillsHome: codexSkillsDir,
        skillsEntries: codexSkillEntries,
        desiredSkillNames,
      },
    );
    const timeoutSec = resolveAdapterExecutionTargetTimeoutSec(
      executionTarget,
      asNumber(config.timeoutSec, 0),
    );
    const graceSec = asNumber(config.graceSec, 20);
    let effectiveExecutionCwd = targetWorkspaceRealization?.mode === "in_place"
      ? targetWorkspaceRealization.authoritativeRoot
      : adapterExecutionTargetRemoteCwd(executionTarget, cwd);
    const preparedExecutionTargetRuntime = executionTargetIsRemote
      ? await (async () => {
          await onLog(
            "stdout",
            `[paperclip] Syncing ${targetWorkspaceRealization?.mode === "in_place" ? "CODEX_HOME" : "workspace and CODEX_HOME"} to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
          );
          // Stage only the files Codex actually needs into a curated temp dir and
          // ship THAT as the `home` asset, instead of the whole managed
          // CODEX_HOME + a name denylist. Staged AFTER the config.toml rewrites
          // (provider merge + MCP block splice above) and skills injection, so the
          // staged config.toml/skills reflect their final state. Symlinks (incl.
          // the single-use `auth.json`) are dereferenced to bytes. This drops the
          // large runtime state (`sessions/`, `*.sqlite`, `plugins/`, …) that the
          // 4-name denylist missed and that a sandbox run never needs.
          if (!useSshHostAuth) stagedCodexHomeDir = await stageCodexHomeForSync(effectiveCodexHome, { runId, additionalFiles: observabilityProfile ? [observabilityProfile.filename] : [] });
          const prepared = await prepareAdapterExecutionTargetRuntime({
            privateRuntime: useSshHostAuth || Boolean(config.managedAiConnection),
            runId,
            target: executionTarget,
            adapterKey: "codex",
            timeoutSec,
            workspaceLocalDir: cwd,
            workspaceRemoteDir:
              targetWorkspaceRealization?.mode === "in_place"
                ? targetWorkspaceRealization.authoritativeRoot
                : undefined,
            syncWorkspace: targetWorkspaceRealization?.mode !== "in_place",
            installCommand: SANDBOX_INSTALL_COMMAND,
            detectCommand: command,
            onProgress: (line) => onLog("stdout", line),
            onRuntimeProgress: ctx.onRuntimeProgress,
            assets: stagedCodexHomeDir ? [
              {
                key: "home",
                localDir: stagedCodexHomeDir,
                followSymlinks: true,
                // Inbound (host→sandbox) auth-merge contribution: stages the two
                // merge scripts and runs the merge-extract command so a sandbox
                // that already carries a Codex `auth.json` keeps whichever
                // credential is newer. The sandbox runtime core stays adapter-
                // agnostic — it just invokes this generic `provision` seam.
                provision: useSshHostAuth ? undefined : buildCodexAuthInboundProvision(),
                // Outbound (sandbox→host) auth copy-back contribution: at
                // teardown, read the sandbox's `auth.json` and — guarded by the
                // same direction-agnostic decision predicate under a directory
                // lock — atomically install it onto the shared host credential
                // when it is a strictly-newer same-identity subscription copy.
                // The sandbox core stays adapter-agnostic; it just awaits this
                // generic `restore` seam per asset before destroying the sandbox.
                // Target is the shared symlink SOURCE (what managed homes point
                // `auth.json` at), not the in-sandbox symlink.
                restore: useSshHostAuth ? async ({ assetDir }) => {
                  const result = await runAdapterExecutionTargetShellCommand(runId, executionTarget,
                    `rm -rf -- ${shellQuote(assetDir)}${sshHostProfilePath ? ` && rm -f -- ${shellQuote(sshHostProfilePath)}` : ""}`, { cwd: "/", env: {}, timeoutSec: 15 });
                  if (result.exitCode !== 0 || result.timedOut) throw new Error("Cannot remove remote Codex runtime files");
                } : async ({ assetDir, readFile }) => {
                  try { await copyBackCodexAuth({
                    readSandboxAuth: () => readFile(path.posix.join(sshSessionState?.home ?? assetDir, "auth.json")),
                    hostAuthPath: path.join(config.managedAiConnection ? effectiveCodexHome : resolveSharedCodexHomeDir(process.env), "auth.json"),
                    log: (line) => onLog("stdout", `${line}\n`),
                    // Additive cache write (sandbox to host): also cache the
                    // sandbox subscription credential in its per-identity slot,
                    // keyed by the real `account_id`. Company-scoped root; the
                    // helper ensures the slot directory private and containment-
                    // guarded. The off-switch (default on) is read inside.
                    resolveCacheEntryPath: config.managedAiConnection ? undefined : (accountId) =>
                      ensureCodexAuthCacheEntryDir(process.env, accountId, agent.companyId),
                    env: process.env,
                  }); } finally { await sshSessionState?.cleanup(); }
                },
                // No `exclude` denylist: `stagedCodexHomeDir` already contains
                // ONLY the allowlisted files (auth/config/skills), so there is
                // nothing to filter out.
              },
            ] : [],
          });
          try {
            if (sshHostHome) {
              const result = await runAdapterExecutionTargetShellCommand(runId, executionTarget,
                buildCodexSshHostRuntimeInstall({ ...sshHostHome, assetDir: prepared.assetDirs.home!, profileFilename: observabilityProfile?.filename }),
                { cwd: "/", env: {}, timeoutSec: 15 });
              if (result.exitCode !== 0 || result.timedOut) throw new Error("Cannot install remote Codex runtime configuration");
              sshHostProfilePath = observabilityProfile ? path.posix.join(sshHostHome.home, observabilityProfile.filename) : null;
            }
          } catch (error) {
            try { await prepared.restoreWorkspace(line => onLog("stdout", line)); }
            catch (cleanup) { throw new AggregateError([error, cleanup], "Codex SSH setup and cleanup failed"); }
            throw error;
          }
          return prepared;
        })()
      : null;
    if (preparedExecutionTargetRuntime?.workspaceRemoteDir) {
      effectiveExecutionCwd = preparedExecutionTargetRuntime.workspaceRemoteDir;
    }
    const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
    const executionTargetIsSandbox =
      runtimeExecutionTarget?.kind === "remote" && runtimeExecutionTarget.transport === "sandbox";
    const restoreRemoteWorkspace = preparedExecutionTargetRuntime
      ? () => preparedExecutionTargetRuntime.restoreWorkspace((line) => onLog("stdout", line))
      : null;
    let paperclipBridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>> = null;
    let executionError: unknown = null;
    try {
      const postPrepareRemoteDirs = executionTargetIsRemote
        ? [
            ...new Set([
              // Always inspect the prepared remote launch CWD on copy runs so a
              // non-Git local checkout copied under a remote Git parent cannot
              // inherit a poisoned ancestor `.codex/config.toml`.
              ...(!checkoutIsRemoteOnly ? [effectiveExecutionCwd] : []),
              ...remoteRelativeOverrides.map((override) =>
                path.posix.resolve(effectiveExecutionCwd, override),
              ),
            ]),
          ]
        : [];
      if (postPrepareRemoteDirs.length > 0) {
        const postPrepareRemoteFailure = await inspectRemoteCodexProjectDirectories({
          runId,
          executionTarget: runtimeExecutionTarget ?? null,
          directories: postPrepareRemoteDirs,
          onLog,
        });
        if (postPrepareRemoteFailure) {
          return postPrepareRemoteFailure;
        }
      }
      let remoteCodexHome = executionTargetIsRemote && !useSshHostAuth
        ? preparedExecutionTargetRuntime?.assetDirs.home ??
          path.posix.join(effectiveExecutionCwd, ".paperclip-runtime", "codex", "home")
        : null;
      if (executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === false
        && config.managedAiConnection && targetWorkspaceRealization?.mode === "in_place" && remoteCodexHome) {
        const account = parseObject(config.managedAiConnection);
        const identity = asString(account.sessionIdentity, asString(account.identity, ""));
        if (!identity) throw new Error("Managed SSH Codex execution requires an account identity");
        sshSessionState = await prepareCodexSshSessionState({
          remoteRoot: executionTarget.spec.remoteWorkspacePath, companyId: agent.companyId, agentId: agent.id,
          accountIdentity: identity, executionIdentity: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
          runId, saved: parseObject(runtime.sessionParams), stagedHome: remoteCodexHome,
          run: async command => {
            const result = await runAdapterExecutionTargetShellCommand(runId, runtimeExecutionTarget, command, { cwd: effectiveExecutionCwd, env: {}, timeoutSec: 15 });
            if (result.exitCode !== 0 || result.timedOut) throw new Error("Cannot prepare or clean up SSH Codex conversation state");
          },
        });
        remoteCodexHome = sshSessionState.home;
      }
      await emitSandboxAuthPrecedenceWarningIfNeeded({
        runId,
        target: runtimeExecutionTarget,
        cwd: effectiveExecutionCwd,
        configuredApiKey: Boolean(configuredOpenAiApiKey),
        hostAuthJson: await codexHomeHasUsableAuth(effectiveCodexHome),
        onLog,
        onEvent,
      });
      const env: Record<string, string> = { ...paperclipBaseEnv };
      env.PAPERCLIP_RUN_ID = runId;
      const wakeTaskId =
        (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
        (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
        null;
      const wakeReason =
        typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
          ? context.wakeReason.trim()
          : null;
      const wakeCommentId =
        (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
        (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
        null;
      const approvalId =
        typeof context.approvalId === "string" && context.approvalId.trim().length > 0
          ? context.approvalId.trim()
          : null;
      const approvalStatus =
        typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
          ? context.approvalStatus.trim()
          : null;
      const linkedIssueIds = Array.isArray(context.issueIds)
        ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        : [];
      const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
      if (wakeTaskId) {
        env.PAPERCLIP_TASK_ID = wakeTaskId;
      }
      if (issueWorkMode) {
        env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
      }
      if (wakeReason) {
        env.PAPERCLIP_WAKE_REASON = wakeReason;
      }
      if (wakeCommentId) {
        env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
      }
      if (approvalId) {
        env.PAPERCLIP_APPROVAL_ID = approvalId;
      }
      if (approvalStatus) {
        env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
      }
      if (linkedIssueIds.length > 0) {
        env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
      }
      refreshPaperclipWorkspaceEnvForExecution({
        env,
        envConfig,
        workspaceCwd: effectiveWorkspaceCwd,
        workspaceSource,
        workspaceStrategy,
        workspaceId,
        workspaceRepoUrl,
        workspaceRepoRef,
        workspaceBranch,
        workspaceWorktreePath,
        workspaceHints,
        agentHome,
        executionTargetIsRemote,
        executionCwd: effectiveExecutionCwd,
      });
      if (targetWorkspaceRealization) {
        env.PAPERCLIP_WORKSPACE_REALIZATION_MODE = targetWorkspaceRealization.mode;
        env.PAPERCLIP_WORKSPACE_AUTHORITATIVE_ROOT = targetWorkspaceRealization.authoritativeRoot;
      }
      if (runtimeServiceIntents.length > 0) {
        env.PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON = JSON.stringify(runtimeServiceIntents);
      }
      if (runtimeServices.length > 0) {
        env.PAPERCLIP_RUNTIME_SERVICES_JSON = JSON.stringify(runtimeServices);
      }
      if (runtimePrimaryUrl) {
        env.PAPERCLIP_RUNTIME_PRIMARY_URL = runtimePrimaryUrl;
      }
      if (executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === false && config.managedAiConnection && preparedExecutionTargetRuntime?.runtimeRootDir) Object.assign(env, managedRemoteHomeEnvironment(preparedExecutionTargetRuntime.runtimeRootDir));
      if (useSshHostAuth) {
        if (!sshHostHome) throw new Error("Remote Codex home was not resolved");
        env.CODEX_HOME = sshHostHome.home;
      } else env.CODEX_HOME = remoteCodexHome ?? effectiveCodexHome;
      if (ctx.observability && (observabilityProfile || observabilityPreparationFailed)) applyObservabilityEnvironment(env, ctx.observability);
      if (authToken) {
        env.PAPERCLIP_API_KEY = authToken;
      }
      if (executionTargetIsRemote && adapterExecutionTargetUsesPaperclipBridge(runtimeExecutionTarget)) {
        paperclipBridge = await startAdapterExecutionTargetPaperclipBridge({
          runId,
          target: runtimeExecutionTarget,
          enableSandboxDuplexBridge: adapterExecutionTargetEnablesSandboxDuplexBridge(runtimeExecutionTarget),
          duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(runtimeExecutionTarget),
          runtimeRootDir: preparedExecutionTargetRuntime?.runtimeRootDir,
          adapterKey: "codex",
          timeoutSec,
          hostApiToken: env.PAPERCLIP_API_KEY,
          onLog,
        });
        if (paperclipBridge) {
          Object.assign(env, paperclipBridge.env);
        }
      }
      const effectiveEnv = Object.fromEntries(
        Object.entries({ ...process.env, ...env }).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      const managedBilling = resolveManagedOpenAiBilling(config.managedAiRouting);
      const billingType = managedBilling?.billingType ?? resolveCodexBillingType(effectiveEnv);
      const biller = managedBilling?.biller ?? resolveCodexBiller(effectiveEnv, billingType);
      const networkScope = parseLocalProcessNetworkScope(config.networkScope);
      const filesystemScope = parseLocalProcessFilesystemScope(config.filesystemScope);
      if (filesystemScope && !executionTargetIsRemote) {
        for (const entry of codexSkillEntries.filter((e) => desiredSkillNames.includes(e.key))) {
          const link = path.join(codexSkillsDir, entry.runtimeName);
          const linkedPath = await fs.readlink(link).catch(() => null);
          if (linkedPath && path.resolve(codexSkillsDir, linkedPath) !== entry.source) {
            await onLog(
              "stderr",
              `[paperclip] Codex skill "${entry.runtimeName}" links to ${path.resolve(codexSkillsDir, linkedPath)}, outside the Paperclip skill sources: it is not mounted and will not be readable in the workspace sandbox.\n`,
            );
          }
        }
      }
      const localProcessSandbox: LocalProcessSandboxOptions | null =
        (filesystemScope || networkScope) && !executionTargetIsRemote
          ? {
              workspaceDir: effectiveExecutionCwd,
              filesystemScope,
              managedPaths: [
                { path: effectiveCodexHome, access: "rw" },
                // Only the Paperclip source of each skill: CODEX_HOME is writable in the sandbox, so what a
                // kept link resolves to is agent-controlled and must not be mounted.
                ...codexSkillEntries
                  .filter((entry) => desiredSkillNames.includes(entry.key))
                  .map((entry) => ({ path: entry.source, access: "ro" as const })),
              ],
              extraPaths: parseLocalProcessSandboxExtraPaths(config.filesystemExtraPaths),
              pathAliases: targetWorkspaceRealization?.mode === "copy"
                ? targetWorkspaceRealization.pathAliases
                : [],
              outboundRestorePaths: targetWorkspaceRealization?.outboundRestorePaths ?? [],
              homeDir: filesystemScope ? effectiveCodexHome : null,
              networkScope,
              networkAllowlist: parseLocalProcessNetworkAllowlist(config.networkAllowlist),
              networkTrustedUrls: [
                paperclipBaseEnv.PAPERCLIP_API_URL,
                ...runtimeMcpGateways.map((gateway) => gateway.endpointPath),
              ],
              command: asString(config.filesystemSandboxCommand, "bwrap"),
            }
          : null;
      if (localProcessSandbox) {
        const scopes = [filesystemScope ? "workspace filesystem" : null, networkScope ? `${networkScope} network` : null]
          .filter(Boolean)
          .join(" and ");
        await onLog(
          "stdout",
          `[paperclip] Confining Codex with ${scopes} scope.\n`,
        );
      }
      const runtimeEnv = Object.fromEntries(
        Object.entries(ensurePathInEnv(effectiveEnv)).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      const setupEnv = await adapterExecutionTargetSetupEnv(executionTarget, env, runtimeEnv);
      await ensureAdapterExecutionTargetRuntimeCommandInstalled({
        runId,
        target: executionTarget,
        installCommand: ctx.runtimeCommandSpec?.installCommand,
        detectCommand: ctx.runtimeCommandSpec?.detectCommand,
        cwd,
        env: setupEnv,
        timeoutSec,
        graceSec,
        onLog,
      });
      await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, setupEnv);
      const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
      if (observabilityProfile) {
        let qualified = false;
        try {
          const version = await runAdapterExecutionTargetProcess(`${runId}-observability-version`, executionTarget, command, ["--version"], {
            cwd, env: setupEnv, timeoutSec: 5, graceSec: 1, onLog: async () => {},
          });
          qualified = version.exitCode === 0 && /^codex-cli 0\.177\.4\s*$/.test(version.stdout.trim());
        } catch { /* Export qualification must not block baseline work. */ }
        if (!qualified) {
          await observabilityProfile.cleanup();
          observabilityProfile = null;
          await onLog("stderr", "[paperclip] Company observability was not applied: this Codex executable is not the qualified 0.177.4 release.\n");
        }
      }
      const loggedEnv = buildInvocationEnvForLogs(env, {
        runtimeEnv,
        includeRuntimeKeys: ["HOME"],
        resolvedCommand,
      });

      const monitorResolution = resolveCodexInactivityTimeout(config.outputInactivityTimeoutMs);
      if (monitorResolution.mode === "disabled") {
        await onLog(
          "stdout",
          `[paperclip] Codex output inactivity monitor is DISABLED via adapterConfig.outputInactivityTimeoutMs=null. Hung codex runs will only be detected by the platform-level silent-run safety net.\n`,
        );
      } else if (monitorResolution.mode === "default" && "reason" in monitorResolution) {
        await onLog(
          "stdout",
          `[paperclip] Ignoring non-positive adapterConfig.outputInactivityTimeoutMs; falling back to default ${monitorResolution.timeoutMs}ms.\n`,
        );
      }
      const runtimeSessionParams = parseObject(runtime.sessionParams);
      const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
      const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
      const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
      const canResumeSession =
        runtimeSessionId.length > 0 &&
        (!sshSessionState || sshSessionState.canResume) &&
        (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(effectiveExecutionCwd)) &&
        adapterExecutionTargetSessionMatches(runtimeRemoteExecution, runtimeExecutionTarget);
      const codexTransientFallbackMode = readCodexTransientFallbackMode(context);
      const forceSaferInvocation = fallbackModeUsesSaferInvocation(codexTransientFallbackMode);
      const forceFreshSession = fallbackModeUsesFreshSession(codexTransientFallbackMode);
      const sessionId = canResumeSession && !forceFreshSession ? runtimeSessionId : null;
      if (executionTargetIsRemote && runtimeSessionId && !canResumeSession) {
        await onLog(
          "stdout",
          `[paperclip] Codex session "${runtimeSessionId}" does not match the current remote execution identity and will not be resumed in "${effectiveExecutionCwd}". Starting a fresh remote session.\n`,
        );
      } else if (runtimeSessionId && !canResumeSession) {
        await onLog(
          "stdout",
          `[paperclip] Codex session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".\n`,
        );
      }
      const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
      const instructionsDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
      let instructionsPrefix = "";
      if (instructionsFilePath) {
        try {
          const instructionsContents = await readInstructionsFile(ctx, instructionsFilePath);
          instructionsPrefix =
            `${instructionsContents}\n\n` +
            `The above agent instructions were loaded from ${instructionsFilePath}. ` +
            `Resolve any relative file references from ${instructionsDir}.\n\n`;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          await onLog(
            "stdout",
            `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
          );
        }
      }
      const repoAgentsNote =
        "Codex exec automatically applies repo-scoped AGENTS.md instructions from the current workspace; Paperclip does not currently suppress that discovery.";
      const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
      const templateData = {
        agentId: agent.id,
        companyId: agent.companyId,
        runId,
        company: { id: agent.companyId },
        agent,
        run: { id: runId, source: "on_demand" },
        context,
      };
      const continuationSummary = parseObject(context.paperclipContinuationSummary);
      const continuationSummaryBody = asString(continuationSummary.body, "").trim() || null;
      const codexFallbackHandoffNote =
        forceFreshSession
          ? buildCodexTransientHandoffNote({
              previousSessionId: runtimeSessionId || runtime.sessionId || null,
              fallbackMode: codexTransientFallbackMode ?? "fresh_session",
              continuationSummaryBody,
            })
          : "";
      const runAttempt = async (resumeSessionId: string | null) => {
        await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeSessionId) });
        const renderedBootstrapPrompt =
          !resumeSessionId && bootstrapPromptTemplate.trim().length > 0
            ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
            : "";
        const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
          resumedSession: Boolean(resumeSessionId),
          includeCommunicationGuidance: false,
        });
        const shouldUseResumeDeltaPrompt = Boolean(resumeSessionId) && wakePrompt.length > 0;
        const promptInstructionsPrefix = shouldUseResumeDeltaPrompt ? "" : instructionsPrefix;
        const commandNotes = (() => {
          if (!instructionsFilePath) {
            const notes = [repoAgentsNote];
            if (forceSaferInvocation) {
              notes.push("Codex transient fallback requested safer invocation settings for this retry.");
            }
            if (forceFreshSession) {
              notes.push("Codex transient fallback forced a fresh session with a continuation handoff.");
            }
            return notes;
          }
          if (instructionsPrefix.length > 0) {
            if (shouldUseResumeDeltaPrompt) {
              const notes = [
                `Loaded agent instructions from ${instructionsFilePath}`,
                "Skipped stdin instruction reinjection because an existing Codex session is being resumed with a wake delta.",
                repoAgentsNote,
              ];
              if (forceSaferInvocation) {
                notes.push("Codex transient fallback requested safer invocation settings for this retry.");
              }
              if (forceFreshSession) {
                notes.push("Codex transient fallback forced a fresh session with a continuation handoff.");
              }
              return notes;
            }
            const notes = [
              `Loaded agent instructions from ${instructionsFilePath}`,
              `Prepended instructions + path directive to stdin prompt (relative references from ${instructionsDir}).`,
              repoAgentsNote,
            ];
            if (forceSaferInvocation) {
              notes.push("Codex transient fallback requested safer invocation settings for this retry.");
            }
            if (forceFreshSession) {
              notes.push("Codex transient fallback forced a fresh session with a continuation handoff.");
            }
            return notes;
          }
          const notes = [
            `Configured instructionsFilePath ${instructionsFilePath}, but file could not be read; continuing without injected instructions.`,
            repoAgentsNote,
          ];
          if (forceSaferInvocation) {
            notes.push("Codex transient fallback requested safer invocation settings for this retry.");
          }
          if (forceFreshSession) {
            notes.push("Codex transient fallback forced a fresh session with a continuation handoff.");
          }
          return notes;
        })();
        if (executionTargetIsSandbox) {
          commandNotes.push(
            "Added --skip-git-repo-check for sandbox execution because Codex requires an explicit trust bypass in headless remote workspaces.",
          );
        }
        if (preparedRuntimeConfig.notes.length > 0) {
          commandNotes.unshift(...preparedRuntimeConfig.notes);
        }
        const renderedPrompt = shouldUseResumeDeltaPrompt || isPaperclipRecoveryWakePayload(context.paperclipWake)
          ? ""
          : renderTemplate(promptTemplate, templateData);
        const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
        const prompt = joinPromptSections([
          promptInstructionsPrefix,
          renderedBootstrapPrompt,
          selectInitialCommunicationGuidance(context, { resumedSession: Boolean(resumeSessionId) }),
          wakePrompt,
          codexFallbackHandoffNote,
          sessionHandoffNote,
          taskContextNote,
          renderedPrompt,
        ]);
        const promptMetrics = {
          promptChars: prompt.length,
          instructionsChars: promptInstructionsPrefix.length,
          bootstrapPromptChars: renderedBootstrapPrompt.length,
          wakePromptChars: wakePrompt.length,
          sessionHandoffChars: sessionHandoffNote.length,
          taskContextChars: taskContextNote.length,
          heartbeatPromptChars: renderedPrompt.length,
        };
        const execArgs = buildCodexExecArgs(
          forceSaferInvocation ? { ...config, fastMode: false } : config,
          {
            resumeSessionId,
            skipGitRepoCheck: executionTargetIsSandbox,
            networkAccess: env.PAPERCLIP_RUNNER_NETWORK_ACCESS !== "disabled",
          },
        );
        const args = execArgs.args;
        if (observabilityProfile) replaceCodexProfileArgs(args, observabilityProfile.name);
        else if (observabilityPreparationFailed) disableCodexObservabilityArgs(args);
        const pricingContext = execArgs.fastModeApplied ? { serviceTier: "fast" } : undefined;
        const shellKeys = codexShellEnvironmentKeys(env, envConfigStrings, Boolean(ctx.agentIdentity));
        args.unshift("-c", "features.shell_snapshot=false", "-c", 'shell_environment_policy.inherit="all"', "-c", "shell_environment_policy.ignore_default_excludes=true",
          "-c", `shell_environment_policy.include_only=${JSON.stringify(shellKeys)}`);
        const commandNotesWithFastMode =
          execArgs.fastModeIgnoredReason == null
            ? commandNotes
            : [...commandNotes, execArgs.fastModeIgnoredReason];
        if (onMeta) {
          await onMeta({
            adapterType: "codex_local",
            command: resolvedCommand,
            cwd: effectiveExecutionCwd,
            commandNotes: commandNotesWithFastMode,
            commandArgs: args.map((value, idx) => {
              if (idx === args.length - 1 && value !== "-") return `<prompt ${prompt.length} chars>`;
              return value;
            }),
            env: loggedEnv,
            prompt,
            promptMetrics,
            context,
          });
        }

        let monitorFired = false;
        let monitorTerminationSignal: NodeJS.Signals | null = null;
        let monitorElapsedMs = 0;
        let monitorTimeoutMs = 0;
        let killTarget: { pid: number | null; processGroupId: number | null } | null = null;
        let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
        let monitorLogPromise: Promise<unknown> | null = null;
        const processActivityMonitor: { current: CodexProcessActivityMonitorHandle | null } = { current: null };
        const resolvedMonitorTimeoutMs = monitorResolution.mode === "disabled" ? null : monitorResolution.timeoutMs;

        const monitor =
          monitorResolution.mode === "disabled"
            ? null
            : createCodexOutputInactivityMonitor({
                timeoutMs: monitorResolution.timeoutMs,
                onFire: (state) => {
                  monitorFired = true;
                  monitorElapsedMs = (state.firedAt ?? Date.now()) - state.lastEventAt;
                  monitorTimeoutMs = monitorResolution.timeoutMs;
                  const message = formatOutputInactivityMonitorErrorMessage(monitorElapsedMs);
                  const elapsedSec = Math.round(monitorElapsedMs / 1000);
                  const timeoutSecLabel = Math.round(monitorResolution.timeoutMs / 1000);
                  const logLine =
                    `[paperclip] adapter.invoke ${message}; ` +
                    `timeoutMs=${monitorResolution.timeoutMs} elapsedSinceLastEventMs=${monitorElapsedMs} ` +
                    `outputChunkCount=${state.outputChunkCount} outputBytes=${state.outputBytes} ` +
                    `parsedEvents=${state.parsedEventCount} processActivityCount=${state.processActivityCount} ` +
                    `(timeout=${timeoutSecLabel}s elapsed=${elapsedSec}s); ` +
                    `terminating codex child via SIGTERM (5s grace, then SIGKILL).\n`;
                  // Issue the log without awaiting on the kill hot path, but capture
                  // the promise so the surrounding try/finally can await flush before
                  // the run resolves. Without this the diagnostic that explains the
                  // kill could be dropped if the child exits faster than onLog flushes.
                  monitorLogPromise = Promise.resolve(onLog("stderr", logLine)).catch(() => {});
                  const target = killTarget;
                  if (!target || (target.pid == null && target.processGroupId == null)) {
                    return;
                  }
                  const sentSig = signalCodexChild(target, "SIGTERM");
                  if (sentSig) monitorTerminationSignal = "SIGTERM";
                  sigkillTimer = setTimeout(() => {
                    sigkillTimer = null;
                    const stillSent = signalCodexChild(target, "SIGKILL");
                    if (stillSent) monitorTerminationSignal = "SIGKILL";
                  }, CODEX_OUTPUT_INACTIVITY_MONITOR_SIGTERM_GRACE_MS);
                  if (typeof (sigkillTimer as { unref?: () => void }).unref === "function") {
                    (sigkillTimer as { unref: () => void }).unref();
                  }
                },
              });

        const wrappedOnSpawn = async (meta: { pid: number; processGroupId: number | null; startedAt: string }) => {
          killTarget = { pid: meta.pid ?? null, processGroupId: meta.processGroupId };
          if (monitor && resolvedMonitorTimeoutMs !== null && !executionTargetIsRemote) {
            processActivityMonitor.current = createCodexProcessActivityMonitor({
              pid: meta.pid,
              processGroupId: meta.processGroupId,
              intervalMs: Math.min(
                CODEX_PROCESS_ACTIVITY_POLL_INTERVAL_MS,
                Math.max(1_000, Math.floor(resolvedMonitorTimeoutMs / 4)),
              ),
              onActivity: () => monitor.noteProcessActivity(),
            });
          }
          if (onSpawn) {
            await onSpawn(meta);
          }
        };

        const consumeAccounting = createCodexJsonlParser();
        const accountingLog = createUsageCheckpointLog(onLog, ctx.onUsage, stdout => {
          const parsed = consumeAccounting(stdout);
          return { usage: parsed.usageReported ? parsed.usage : undefined, costStatus: parsed.usageComplete ? undefined : "unpriced", usageBasis: "per_run", provider: "openai", biller, billingType, model, pricingContext, costUsd: null, complete: parsed.usageComplete };
        });
        try {
          const proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
            onProcessStopped: providerStop.beginInvocation(),
            cwd,
            env,
            stdin: prompt,
            timeoutSec,
            graceSec,
            onSpawn: wrappedOnSpawn,
            onRuntimeProgress: ctx.onRuntimeProgress,
            onLog: async (stream, chunk) => {
              monitor?.noteOutputChunk(stream, chunk);
              if (stream === "stdout") {
                await accountingLog(stream, chunk);
                return;
              }
              const cleaned = stripCodexRolloutNoise(chunk);
              if (!cleaned.trim()) return;
              await onLog(stream, cleaned);
            },
            runLogTail: paperclipBridge?.runLogTail,
            settleRunDisposition: paperclipBridge?.settleRunDisposition,
            localProcessSandbox,
          });
          await accountingLog.flush();
          const cleanedStderr = stripCodexRolloutNoise(proc.stderr);
          return {
            proc: {
              ...proc,
              stderr: cleanedStderr,
            },
            rawStderr: proc.stderr,
            parsed: parseCodexJsonl(proc.stdout),
            pricingContext,
            monitor: monitorFired
              ? {
                  fired: true as const,
                  terminationSignal: monitorTerminationSignal,
                  elapsedMsSinceLastEvent: monitorElapsedMs,
                  timeoutMs: monitorTimeoutMs,
                }
              : { fired: false as const },
          };
        } finally {
          processActivityMonitor.current?.stop();
          monitor?.stop();
          if (sigkillTimer) {
            clearTimeout(sigkillTimer);
            sigkillTimer = null;
          }
          if (monitorLogPromise) {
            await monitorLogPromise;
            monitorLogPromise = null;
          }
        }
      };

      const toResult = (
        attempt: {
          proc: { exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string; errorCode?: string | null };
          rawStderr: string;
          parsed: ReturnType<typeof parseCodexJsonl>;
          pricingContext?: AdapterExecutionResult["pricingContext"];
          monitor?:
            | { fired: false }
            | { fired: true; terminationSignal: NodeJS.Signals | null; elapsedMsSinceLastEvent: number; timeoutMs: number };
        },
        clearSessionOnMissingSession = false,
        isRetry = false,
      ): AdapterExecutionResult => {
        if (attempt.monitor?.fired) {
          const errorMessage = formatOutputInactivityMonitorErrorMessage(attempt.monitor.elapsedMsSinceLastEvent);
          return {
            exitCode: null,
            signal: attempt.monitor.terminationSignal ?? attempt.proc.signal,
            timedOut: false,
            usageComplete: attempt.parsed.usageComplete,
            costStatus: attempt.parsed.usageComplete ? undefined : "unpriced",
            errorMessage,
            errorCode: "codex_output_inactivity_monitor",
            errorFamily: null,
            usage: attempt.parsed.usageReported ? attempt.parsed.usage : undefined,
            usageBasis: attempt.parsed.usageBasis,
            sessionId: null,
            sessionParams: null,
            sessionDisplayId: null,
            provider: "openai",
            biller,
            model,
            billingType,
            costUsd: null,
            pricingContext: attempt.pricingContext,
            resultJson: {
              stdout: attempt.proc.stdout,
              stderr: attempt.proc.stderr,
              outputInactivityMonitor: {
                kind: "output_inactivity",
                timeoutMs: attempt.monitor.timeoutMs,
                elapsedMsSinceLastEvent: attempt.monitor.elapsedMsSinceLastEvent,
                terminationSignal: attempt.monitor.terminationSignal,
              },
            },
            summary: attempt.parsed.summary,
            clearSession: clearSessionOnMissingSession,
          };
        }
        if (attempt.proc.timedOut) {
          return {
            exitCode: attempt.proc.exitCode,
            signal: attempt.proc.signal,
            timedOut: true,
            usageComplete: attempt.parsed.usageComplete,
            costStatus: attempt.parsed.usageComplete ? undefined : "unpriced",
            usage: attempt.parsed.usageReported ? attempt.parsed.usage : undefined,
            usageBasis: "per_run",
            provider: "openai",
            biller,
            model,
            billingType,
            costUsd: null,
            pricingContext: attempt.pricingContext,
            errorMessage: `Timed out after ${timeoutSec}s`,
            clearSession: clearSessionOnMissingSession,
          };
        }

        const canFallbackToRuntimeSession = !isRetry && !forceFreshSession && (!sshSessionState || sshSessionState.canResume);
        const resolvedSessionId =
          attempt.parsed.sessionId ??
          (canFallbackToRuntimeSession ? (runtimeSessionId ?? runtime.sessionId ?? null) : null);
        const resolvedSessionParams = resolvedSessionId
          ? ({
            sessionId: resolvedSessionId,
            cwd: effectiveExecutionCwd,
            ...(sshSessionState ? { sshCodexConversationId: sshSessionState.conversationId, sshCodexAccountScope: sshSessionState.scope } : {}),
            ...(executionTargetIsRemote
              ? {
                  remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
                }
              : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
            ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
          } as Record<string, unknown>)
          : null;
        const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
        const stderrLine = firstMeaningfulStderrLine(attempt.proc.stderr);
        const fallbackErrorMessage =
          parsedError ||
          stderrLine ||
          `Codex exited with code ${attempt.proc.exitCode ?? -1}`;
        const transientRetryNotBefore =
          (attempt.proc.exitCode ?? 0) !== 0
            ? extractCodexRetryNotBefore({
                stdout: attempt.proc.stdout,
                stderr: attempt.proc.stderr,
                errorMessage: fallbackErrorMessage,
              })
            : null;
        const authRefreshFailure =
          (attempt.proc.exitCode ?? 0) !== 0
            ? classifyCodexAuthRefreshFailure({
                stdout: attempt.proc.stdout,
                stderr: attempt.proc.stderr,
                errorMessage: fallbackErrorMessage,
              })
            : null;
        const providerQuota =
          (attempt.proc.exitCode ?? 0) !== 0 &&
          !authRefreshFailure &&
          isCodexProviderQuotaError({
            stdout: attempt.proc.stdout,
            stderr: attempt.proc.stderr,
            errorMessage: fallbackErrorMessage,
          });
        const transientUpstream =
          (attempt.proc.exitCode ?? 0) !== 0 &&
          !authRefreshFailure &&
          !providerQuota &&
          isCodexTransientUpstreamError({
            stdout: attempt.proc.stdout,
            stderr: attempt.proc.stderr,
            errorMessage: fallbackErrorMessage,
          });
        const harnessCrash =
          !authRefreshFailure &&
          !providerQuota &&
          !transientUpstream &&
          isCodexHarnessCrash({
            exitCode: attempt.proc.exitCode,
            sawProtocolEvent: attempt.parsed.sawProtocolEvent,
            sawProtocolTerminalEvent: attempt.parsed.sawProtocolTerminalEvent,
          });
        const errorFamily =
          authRefreshFailure ??
          (providerQuota ? "provider_quota" : transientUpstream || harnessCrash ? "transient_upstream" : null);

        return {
          exitCode: attempt.proc.exitCode,
          signal: attempt.proc.signal,
          timedOut: false,
          usageComplete: attempt.parsed.usageComplete,
          costStatus: attempt.parsed.usageComplete ? undefined : "unpriced",
          errorMessage:
            (attempt.proc.exitCode ?? 0) === 0
              ? null
              : fallbackErrorMessage,
          errorCode:
            // Forward the transport-level error code from the run-disposition
            // seam first. A lost duplex control channel surfaces the typed
            // `duplex_channel_lost` code before any provider classification.
            attempt.proc.errorCode
              ? attempt.proc.errorCode
              : authRefreshFailure
              ? authRefreshFailure
              : providerQuota
              ? "provider_quota"
              : transientUpstream
              ? "codex_transient_upstream"
              : harnessCrash
              ? "codex_harness_crash"
              : null,
          errorFamily,
          retryNotBefore: transientRetryNotBefore ? transientRetryNotBefore.toISOString() : null,
          usage: attempt.parsed.usageReported ? attempt.parsed.usage : undefined,
          usageBasis: attempt.parsed.usageBasis,
          sessionId: resolvedSessionId,
          sessionParams: resolvedSessionParams,
          sessionDisplayId: resolvedSessionId,
          provider: "openai",
          biller,
          model,
          billingType,
          costUsd: null,
          pricingContext: attempt.pricingContext,
          resultJson: {
            stdout: attempt.proc.stdout,
            stderr: attempt.proc.stderr,
            ...(sshSessionState && runtimeSessionId && !sshSessionState.canResume
              ? { sessionReset: { code: "codex_ssh_session_state_unavailable" } } : {}),
            ...(errorFamily ? { errorFamily } : {}),
            ...(transientRetryNotBefore ? { retryNotBefore: transientRetryNotBefore.toISOString() } : {}),
            ...(transientRetryNotBefore ? { transientRetryNotBefore: transientRetryNotBefore.toISOString() } : {}),
            ...(providerQuota && transientRetryNotBefore ? { providerQuotaRetryNotBefore: transientRetryNotBefore.toISOString() } : {}),
          },
          summary: attempt.parsed.summary,
          clearSession: Boolean((clearSessionOnMissingSession || forceFreshSession) && !resolvedSessionId),
        };
      };

      const initial = await runAttempt(sessionId);
      if (
        sessionId &&
        !initial.proc.timedOut &&
        !initial.proc.signal &&
        // A started session can emit stale-rollout warnings for other threads.
        // After Ctrl-C those warnings must not restart the cancelled turn.
        !initial.parsed.sessionId &&
        (initial.proc.exitCode ?? 0) !== 0 &&
        isCodexUnknownSessionError(initial.proc.stdout, initial.rawStderr)
      ) {
        await onLog(
          "stdout",
          `[paperclip] Codex resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
        );
        const retry = await runAttempt(null);
        const retryResult = toResult(retry, true, true);
        if (retryResult.errorMessage) {
          executionError = new Error(retryResult.errorMessage);
        }
        return retryResult;
      }

      const result = toResult(initial, false, false);
      if (result.errorMessage) {
        executionError = new Error(result.errorMessage);
      }
      return result;
    } catch (error) {
      executionError = error;
      throw error;
    } finally {
      try {
        await providerStop.collectBeforeRestore();
      } finally {
        try {
          if (paperclipBridge) {
            await paperclipBridge.stop();
          }
        } finally {
          if (restoreRemoteWorkspace) {
            try {
              await onLog(
                "stdout",
                `[paperclip] Restoring workspace changes from ${describeAdapterExecutionTarget(executionTarget)}.\n`,
              ).catch(() => undefined);
              await restoreRemoteWorkspace();
            } catch (error) {
              await Promise.resolve(
                onLog(
                  "stderr",
                  `[paperclip] Failed to restore workspace changes from ${describeAdapterExecutionTarget(
                    executionTarget,
                  )}: ${error instanceof Error ? error.message : String(error)}\n`,
                ),
              ).catch(() => undefined);
              // A provider failure remains the primary outcome. When provider work
              // succeeded, however, silently accepting a failed copy-back can lose
              // the only workspace edits before a replacement sandbox starts.
              if (executionError === null) throw error;
            }
          }
        }
      }
    }
  } finally {
    // Remove the staged CODEX_HOME allowlist temp dir on every exit path
    // (teardown AND error), never only the happy path. Cleanup failure is
    // logged, not fatal — a leaked temp dir must not crash the run.
    if (stagedCodexHomeDir) {
      await fs.rm(stagedCodexHomeDir, { recursive: true, force: true }).catch(async (error) => {
        await onLog(
          "stderr",
          `[paperclip] Failed to remove staged Codex home "${stagedCodexHomeDir}": ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      });
    }
    // Restore the managed config.toml so PAPERCLIP_CODEX_PROVIDERS changes
    // (or removal) between runs never leave stale provider routing behind. This
    // finally starts the moment prepareCodexRuntimeConfig returns, so a throw
    // anywhere in the remaining setup (skill injection, remote runtime
    // preparation, command building) restores the original config.toml too.
    // If the process dies before reaching this, the next
    // prepareCodexRuntimeConfig restores the original from the pre-run backup
    // written at prepare time.
    await observabilityProfile?.cleanup();
    await preparedRuntimeConfig.cleanup();
  }
}

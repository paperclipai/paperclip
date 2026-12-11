import { managedAiSessionFingerprintConfig } from "../managed-ai-runtime-env.js";
import { createWorkspaceRestoreTeardown } from "../workspace-restore-teardown.js";
import { isOpenRouterUrl, openRouterClaudeHeaders } from "@paperclipai/shared/openrouter-attribution";
import { prepareAcpxCodexObservabilityHome } from "../codex-observability-home.js";
import { codexShellEnvironmentKeys } from "../codex-shell-environment.js";
import { applyObservabilityEnvironment } from "../agent-observability.js";
import { cancellableSandboxStartup } from "./startup-cancellation.js";
import { emitStartupReuse, environmentStartupReuse, summarizeStartupReuse, type StartupReuseReason } from "../startup-reuse.js";
import { withAdapterExecutionPhase, type AdapterExecutionPhase } from "../execution-phase.js";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import type { Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { parseFrontmatterMarkdown } from "@paperclipai/shared";
import { fileURLToPath } from "node:url";
import type {
  AdapterBillingType,
  AdapterExecutionContext,
  AdapterExecutionResult,
  UsageSummary,
} from "@paperclipai/adapter-utils";
import {
  managedRemoteHomeEnvironment,
  adapterExecutionTargetSessionIdentity,
  describeAdapterExecutionTarget,
  adapterExecutionTargetDuplexObservabilityRecorder,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  formatAdapterExecutionTimeoutErrorMessage,
  formatAdapterExecutionTimeoutStartLogLine,
  ensureAdapterExecutionTargetLocalWorkspace,
  prepareAdapterExecutionTargetRuntime,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetTimeout,
  resolveReferencedSourceIgnore,
  runAdapterExecutionTargetShellCommand,
  startAdapterExecutionTargetPaperclipBridge,
  startAdapterExecutionTargetProcessSessionBridge,
  type AdapterExecutionTarget,
  type AdapterExecutionTargetPaperclipBridgeHandle,
  type AdapterExecutionTargetProcessSessionBridgeHandle,
  type AdapterExecutionTargetProcessSessionTerminalEvidence,
  type AdapterExecutionTargetTimeoutResolution,
  type AdapterManagedRuntimeAsset,
  type PreparedAdapterExecutionTargetRuntime,
  type ReferencedSourceIgnoreResolution,
  type SandboxAdditionalSource,
} from "@paperclipai/adapter-utils/execution-target";
import { captureLocalProcess, capturedProcessExited, killCapturedLocalProcess } from "./local-process-control.js";
import type { DuplexLossReason } from "../duplex-observability.js";
import { DUPLEX_CHANNEL_LOST_ERROR_CODE } from "../bridge-transport-contract.js";
import {
  classifyToolDefinitionFailure,
  formatTerminalSessionFailure,
  sanitizeTerminalSessionFailure,
  typedSessionFailureClientCapabilities,
  typedTerminalTurnResult,
  type AcpxTerminalSessionFailure,
  type AcpxTerminalSessionFailureDiagnostic,
} from "./terminal-session-failure.js";
import { assertNoHostAcpxAuthEnvironment, splitWindowsAgentCommand, stockAcpRuntimeOptions, type AcpxAgentSpawnHooks } from "./stock-runtime-options.js";
export type { AcpxTerminalSessionFailure } from "./terminal-session-failure.js";
import type { WorkspaceRestoreFailureCode, WorkspaceRestoreOutcome } from "../workspace-restore-merge.js";
import type { WorkspaceRestoreDiagnostic } from "../workspace-restore-diagnostics.js";
import {
  classifyWorkspaceRestoreFailure,
  describeWorkspaceRestoreFailure,
} from "../workspace-restore-merge.js";
import {
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  applyPaperclipWorkspaceEnv,
  asNumber,
  asString,
  buildInvocationEnvForLogs,
  buildPaperclipEnv,
  ensurePathInEnv,
  ensurePaperclipSkillSymlink,
  isForbiddenConfigEnvKey,
  isPaperclipExternalChatTurn,
  isPaperclipRuntimeEnvKey,
  joinPromptSections,
  materializePaperclipSkillCopy,
  parseObject,
  isPaperclipSkillSourceMissing,
  readPaperclipRuntimeSkillEntries,
  readPaperclipIssueWorkModeFromContext,
  renderTemplate,
  resolvePaperclipInstanceRootForAdapter,
  hydrateFreshSessionHandoff,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
  resolveLegacyPaperclipDesiredSkillNames,
  removeMaintainerOnlySkillSymlinks,
  rewriteWorkspaceCwdEnvVarsForExecution,
  shapePaperclipWorkspaceEnvForExecution,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";
import { shellQuote } from "@paperclipai/adapter-utils/ssh";
import { createEphemeralSessionEnvironmentStore } from "./ephemeral-session-environment.js";
import {
  createAcpRuntime,
  createAgentRegistry,
  createRuntimeStore,
  isAcpRuntimeError,
  type AcpAgentRegistry,
  type AcpRuntime,
  type AcpRuntimeEvent,
  type AcpRuntimeHandle,
  type AcpRuntimeOptions,
  type AcpRuntimeStatus,
  type AcpRuntimeTurn,
  type AcpRuntimeTurnResult,
  type AcpRuntimeTurnResultError,
  type AcpRuntimeUsageBreakdown,
  type AcpRuntimeUsageCost,
} from "acpx/runtime";
import {
  ACP_TOOL_KINDS,
  ACPX_CLAUDE_MCP_TOOL_TIMEOUT_MS,
  ACPX_DUPLEX_LOSS_CANCEL_DEADLINE_MS,
  ACPX_HANDSHAKE_TIMEOUT_MS,
  ACPX_HANDSHAKE_TRANSPORT_POLL_MS,
  ACPX_STALLED_TOOL_CHECK_INTERVAL_MS,
  ACPX_STALLED_TOOL_MARGIN_MS,
  ACPX_STALLED_TOOL_TIMEOUT_MS,
  ACPX_TOOL_STALLED_ERROR_CODE,
  DEFAULT_ACP_ENGINE_AGENT,
  DEFAULT_ACP_ENGINE_MODE,
  DEFAULT_ACP_ENGINE_NON_INTERACTIVE_PERMISSIONS,
  DEFAULT_ACP_ENGINE_PERMISSION_MODE,
  DEFAULT_ACP_ENGINE_TIMEOUT_SEC,
  DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS,
} from "./constants.js";
import type {
  AcpRunContext,
  AcquiredRunResources,
  LaunchEnvironment,
  LaunchEnvironmentContribution,
  PreTurnFailedCause,
  SessionFingerprintIdentity,
  SessionKeyIdentity,
  SettlementCause,
  StartupReady,
  StartupResult,
  TurnCompletion,
} from "./run-contracts.js";
import { createRunResourceLedger } from "./run-resource-ledger.js";
import { acpxAccountingModel } from "./accounting-model.js";
import { settleAcpRun, type SettlementSteps } from "./settlement-sequence.js";
import {
  runAttempt,
  type RunPlan,
  type SettlementReason,
  type SettlementDispositionReport,
} from "./run-coordinator.js";
import {
  runTurn as runTurnSequence,
  type StartedTurn,
  type TurnFinalizeInput,
} from "./turn-sequence.js";
import {
  createHostRunSite,
  type AcpxAgentProcessIdentity,
  type AcpxProcessIdentitySink,
  type ChildStderrState,
  type RuntimeCacheEntry,
} from "./run-site-host.js";
import { createSandboxRunSite, type SandboxRunSite, type ManagedHomeRunRebind } from "./run-site-sandbox.js";
import {
  createRuntimeSpanRunner,
  emitRunPhaseTiming,
  emitSkippedStartupStep,
  getActiveStepContext,
  measureStartupStep,
  NOOP_STARTUP_SPAN,
  NOOP_STARTUP_TRACE_CONTEXT,
  runWithRuntimeParent,
  setSandboxRootSpanAttributes,
  type RuntimeSpanRunner,
  type SandboxRootSpanContext,
  type StartupSpan,
  type StartupSpanContext,
  type StartupStepMeasureOptions,
  type StartupTraceContext,
} from "./startup-timing.js";
import { redactCommandText } from "../command-redaction.js";

const defaultModuleDir = path.dirname(fileURLToPath(import.meta.url));
const PAPERCLIP_MANAGED_CODEX_SKILLS_MANIFEST = ".paperclip-managed-skills.json";
const CODEX_SESSION_RETENTION_MANIFEST = "retention-complete.json";
const BENIGN_NES_CLOSE_STDERR = /method: ['"]nes\/close['"].*-32601/;

function routeChildStderr(state: ChildStderrState, chunk: string) {
  if (state.logPath) {
    fsSync.mkdirSync(path.dirname(state.logPath), { recursive: true });
    fsSync.appendFileSync(state.logPath, chunk);
  }
  const combined = state.pendingLiveLine + chunk;
  const lastNewline = combined.lastIndexOf("\n");
  if (lastNewline < 0) {
    state.pendingLiveLine = combined;
    return;
  }
  const complete = combined.slice(0, lastNewline + 1);
  state.pendingLiveLine = combined.slice(lastNewline + 1);
  const filtered = complete
    .split(/(?<=\n)/)
    .filter((line) => !BENIGN_NES_CLOSE_STDERR.test(line))
    .join("");
  if (filtered) process.stderr.write(filtered);
}

function flushChildStderr(state: ChildStderrState) {
  if (state.pendingLiveLine && !BENIGN_NES_CLOSE_STDERR.test(state.pendingLiveLine)) {
    process.stderr.write(state.pendingLiveLine);
  }
  state.pendingLiveLine = "";
}

type PaperclipAcpRuntimeOptions = AcpRuntimeOptions & AcpxAgentSpawnHooks & {
  onAgentSpawn?: (meta: AcpxAgentProcessIdentity) => Promise<void>;
  // Return the current-run parent-context token. It is the `task.run` token
  // during startup and after the turn, and the `agent.turn` token during the
  // turn. A detached exec reads this getter to parent to the live run span. The
  // real runtime factory drops this field before creating the ACPX runtime.
  getRuntimeParentContext?: () => StartupSpanContext | undefined;
};

type AcpxRuntimeFactory = (options: PaperclipAcpRuntimeOptions) => AcpRuntime;

/**
 * A remote runner-backed session's staged runtime, kept warm across runs so a
 * compatible resume reuses it instead of re-shipping the workspace / re-seeding
 * the managed home (PR 3: "stage once per session"). Keyed by the session's
 * `sessionKey` (`paperclip:companyId:agentId:taskKey:fingerprint`) — the SAME
 * fingerprint scoping the warm handle uses — so one session can never read
 * another session's staged credentials: a different agent/task/config hashes to
 * a different key, misses this cache, and stages its own home.
 *
 * Remote sessions are never held in the warm-handle cache (their agent process
 * lives behind a per-run process-session bridge, torn down each run and resumed
 * via `session/load`); the only thing that survives between their runs is the
 * in-sandbox staged workspace + home, which this cache reuses.
 */
export interface StagedRuntimeCacheEntry {
  rebindRun?: ManagedHomeRunRebind;
  observabilityCompatibilityKey?: string;
  stagedRuntime: PreparedAdapterExecutionTargetRuntime;
  /**
   * The env keys the per-adapter managed-home seam mutated when it staged (e.g.
   * `CODEX_HOME` repointed onto the in-sandbox home). Re-applied verbatim on a
   * reused run so the spawned agent still receives the in-sandbox home paths
   * without re-invoking the seam. These values are deterministic (derived from
   * the staged asset dirs), so they are identical across the session's runs.
   */
  envDelta: Record<string, string>;
  /**
   * The seam's per-run copy-back (codex auth copy-back via `restoreWorkspace()`),
   * or null for adapters/customs with no seam. Reused on every run's teardown so
   * the copy-back cadence stays exactly per-run — unchanged from PR 2.
   * `restoreWorkspace()` reads the sandbox live through the stable (stateless)
   * runner, so reusing the closure across resumes copies back the current
   * in-sandbox credential, not a stale snapshot. It never removes the staged
   * in-sandbox home, so re-running it on each reuse can't invalidate this entry.
   */
  teardown: (() => Promise<WorkspaceRestoreOutcome>) | null;
  /**
   * The seam's one-time host-side staged-resource cleanup (e.g. remove the
   * staged home temp dir), or null. Fired ONLY when this entry is dropped —
   * failed/cancelled/timed-out turn, incompatible re-stage, or idle eviction —
   * never while the entry stays warm for reuse. Kept separate from `teardown`
   * so a clean turn's per-run copy-back can't delete resources the next
   * compatible resume still relies on.
   */
  dispose: (() => Promise<void>) | null;
  lastUsedAt: number;
}

interface AcpxEngineSettings {
  adapterType: string;
  moduleDir: string;
  packageRootDir: string;
}

export interface AcpxEngineBillingIdentity {
  provider?: string | null;
  biller?: string | null;
  billingType?: AdapterBillingType | null;
  preferRequestedModel?: boolean;
}

/**
 * Per-adapter remote managed-home seed seam, injected by each adapter's ACP
 * wiring ({codex,claude,gemini}-local `acp.ts`). The adapter-specific
 * credential/home helpers (`copyBackCodexAuth`, `stageCodexHomeForSync`,
 * `prepareClaudeConfigSeed`, the Gemini skills stager, …) live in the adapter
 * packages, and the shared engine — which lives *inside*
 * `@paperclipai/adapter-utils`, a dependency of those packages — cannot import
 * them without a circular dependency. So the engine exposes this seam and each
 * adapter supplies it, reusing the exact same vetted helpers (no duplication of
 * the security-critical copy-back path).
 *
 * The seam mirrors the adapter's CLI lane: seed the managed home into the
 * sandbox through the staging seam, repoint the adapter's home env var to the
 * in-sandbox path, and — codex only — wire auth copy-back on teardown. It is
 * invoked ONLY on the runner-backed remote sandbox lane
 * (`useRemoteProcessSession`); when absent (custom agents, the shared-engine
 * tests) the engine stages the workspace with no home asset, byte-identical to
 * the PR-1 behavior and to the local / runner-less ACP→CLI fallback.
 *
 * This context is deliberately adapter-agnostic: it carries only generic inputs
 * (the resolved run `env`, the target, the host workspace dir, the `stage`
 * callback, …) so that nothing adapter-specific leaks across the boundary. A
 * seam derives every adapter-specific path it needs — the Gemini skills dir, the
 * Codex home, the Claude config dir — from `config`/`env` on its own side, the
 * same way the adapter's CLI lane does. No field here is named after or scoped
 * to a single adapter.
 */
export interface AcpxRemoteManagedHomeContext {
  acpxAgent: string;
  companyId: string;
  runId: string;
  config: Record<string, unknown>;
  /** The runner-backed remote sandbox target the workspace stages into. */
  executionTarget: AdapterExecutionTarget;
  /** Host workspace dir being staged (the local cwd). */
  workspaceLocalDir: string;
  timeoutSec: number;
  /**
   * The run env. The seam MUST repoint the adapter's home env var here onto the
   * in-sandbox path (e.g. `env.CODEX_HOME = staged.assetDirs.home`). At call
   * time it already carries the host managed-home paths the engine resolved —
   * notably `env.CODEX_HOME` is the host managed Codex home for the codex agent.
   */
  env: Record<string, string>;
  onLog: AdapterExecutionContext["onLog"];
  onRuntimeProgress: AdapterExecutionContext["onRuntimeProgress"];
  /**
   * The host directory that holds this run's skill bundle. This field is
   * `null` when the agent does not support on-demand skills, when no skill
   * is selected, and when every selected skill fails to materialize.
   *
   * A seam stages the bundle as an asset. When the bundle holds an owned
   * copy with no symbolic link, the seam sets `followSymlinks: false` (see
   * `claude-local/src/server/acp.ts` for a worked example). The
   * `followSymlinks: true` value makes the archive step carry a symbolic
   * link's target content instead of a dangling link. A seam needs that
   * value only when its own bundle holds symbolic links.
   */
  skillsBundleDir: string | null;
  /**
   * Runs the shared workspace+assets staging seam and returns the prepared
   * runtime. The seam passes its per-adapter home `assets` here; the returned
   * `assetDirs`/`runtimeRootDir` are what it remaps the home env var onto.
   */
  stage: (assets: AdapterManagedRuntimeAsset[]) => Promise<PreparedAdapterExecutionTargetRuntime>;
}

export interface AcpxRemoteManagedHomeResult {
  /** Rebind a retained home's copyback destination before a compatible follow-up. */
  rebindRun?: ManagedHomeRunRebind;
  stagedRuntime: PreparedAdapterExecutionTargetRuntime;
  /**
   * Per-run copy-back, invoked once on every teardown/exit path (mirrors the CLI
   * restore-hook finally). For codex this runs `restoreWorkspace()` — the seam
   * that fires the auth copy-back. It reads the sandbox live and does NOT remove
   * the staged in-sandbox home/workspace, so it is safe to re-run on every
   * compatible resume that reuses the staged runtime — the copy-back cadence
   * stays exactly per-run. Failures are logged by the seam, never fatal to the
   * run result (an unclean-teardown copy-back miss is the accepted
   * `refresh_token_reused` residual, loud on the next host Codex use, never
   * silent).
   *
   * Host-side staged-resource cleanup (e.g. removing the staged home temp dir)
   * is NOT done here — it moved to {@link disposeStaged} so that reusing the
   * cached staged runtime across resumes never destroys resources a later run
   * still needs.
   */
  teardown?: () => Promise<WorkspaceRestoreOutcome>;
  /**
   * One-time cleanup of host-side staged resources (e.g. the curated staged
   * home temp dir). Split out from {@link teardown} so it fires ONLY when the
   * staged runtime is actually dropped — a failed/cancelled/timed-out turn, an
   * incompatible re-stage, or idle eviction — never on a clean turn that keeps
   * the staged runtime warm for the next compatible resume. Idempotent (safe to
   * call more than once — it force-removes and swallows already-gone paths).
   * Null for adapters that seed from a managed cache and hold no disposable
   * temp.
   */
  disposeStaged?: () => Promise<void>;
}

export type AcpxTerminalFailureClassification = Pick<
  AdapterExecutionResult,
  "errorCode" | "errorFamily" | "retryNotBefore"
>;

export interface AcpxEngineExecutorOptions {
  createRuntime?: AcpxRuntimeFactory;
  now?: () => number;
  /** Inspect terminal provider text in memory; return only recovery labels and a timestamp. */
  classifyTerminalSessionFailure?: (
    failure: AcpxTerminalSessionFailure,
    now: Date,
  ) => AcpxTerminalFailureClassification | null;
  classifyOutputSafetyNotice?: (
    event: Pick<Extract<AcpRuntimeEvent, { type: "text_delta" }>, "tag" | "text" | "messageId">,
  ) => { eventType: string; title: string } | null;
  /**
   * The bound on how long the fail-fast seam waits for a cooperative
   * `turn.cancel()` after a latched terminal sandbox duplex-channel loss,
   * before it ends the turn without the agent's help. Defaults to
   * {@link ACPX_DUPLEX_LOSS_CANCEL_DEADLINE_MS}. Tests inject a small value
   * to drive the deadline without real time.
   */
  duplexLossCancelDeadlineMs?: number;
  /**
   * Overrides {@link resolveStalledToolTimeoutMs} and the interval at which
   * the stalled-tool watchdog checks pending tool calls. Tests inject small
   * values to drive the watchdog without real time.
   */
  stalledToolTimeoutMs?: number;
  stalledToolCheckIntervalMs?: number;
  warmHandles?: Map<string, RuntimeCacheEntry>;
  /**
   * Per-session staged-runtime cache for the remote runner-backed lane (PR 3).
   * Keyed by `sessionKey`. Reused across runs so a compatible resume does not
   * re-ship the workspace / re-seed the managed home. Defaults to a shared
   * module-level map; tests pass an isolated map.
   */
  stagedRuntimes?: Map<string, StagedRuntimeCacheEntry>;
  /**
   * Per-`sessionKey` staging mutex for the remote runner-backed lane (PR 3).
   * Serializes the stage-or-reuse decision so two overlapping runs of the same
   * session can never ship into the same remote workspace concurrently (one
   * stages while the other waits, then re-checks the cache). Defaults to a
   * shared module-level map; tests pass an isolated map. Entries are ephemeral —
   * cleared as soon as the last waiter for a key finishes staging.
   */
  stagingLocks?: Map<string, Promise<unknown>>;
  adapterType?: string;
  moduleDir?: string;
  packageRootDir?: string;
  /**
   * Adapter-specific billing classification (provider/biller/billingType) for
   * cost-ledger attribution. Without it, results fall back to the opaque
   * "acpx" provider and an "unknown" billing type.
   */
  resolveBillingIdentity?: (
    ctx: AdapterExecutionContext,
  ) => AcpxEngineBillingIdentity | null | Promise<AcpxEngineBillingIdentity | null>;
  /**
   * Per-adapter remote managed-home seed + remap (+ codex copy-back). See
   * {@link AcpxRemoteManagedHomeContext}. Absent → the remote lane stages the
   * workspace with no home asset (PR-1 behavior).
   */
  prepareRemoteManagedHome?: (
    input: AcpxRemoteManagedHomeContext,
  ) => Promise<AcpxRemoteManagedHomeResult>;
  /**
   * Observe the final per-resource disposition report the run records at the end
   * of the attempt (`finalized` vs `transferred`). The coordinator records it on
   * every exit path: the settlement path reports what the settlement decided, and
   * the startup-rollback path reports every rolled-back entry as `finalized`. The
   * engine never reads it back; a test injects this hook to assert the report.
   */
  onSettlementDisposition?: (report: SettlementDispositionReport) => void;
}

interface AcpxPreparedRuntime {
  acpxAgent: string;
  coalescePlaceholderToolUpdates: boolean;
  mode: "persistent" | "oneshot";
  cwd: string;
  // Host-only spawn cwd for the acpx runtime's host `spawn()` of the relay
  // proxy on the remote process-session lane. On that lane `cwd` is the
  // IN-SANDBOX `remoteCwd` (host-nonexistent), so the host proxy must `chdir`
  // into a HOST-valid dir instead — the engine's host `cwd`. `undefined` on
  // every other lane, where acpx falls back to `cwd` (byte-identical). It is
  // deliberately NOT part of the session fingerprint / compat key.
  hostSpawnCwd: string | undefined;
  workspaceId: string;
  workspaceRepoUrl: string;
  workspaceRepoRef: string;
  env: Record<string, string>;
  loggedEnv: Record<string, string>;
  stateDir: string;
  permissionMode: "approve-all" | "approve-reads" | "deny-all";
  nonInteractivePermissions: "deny" | "fail";
  requestedModel: string;
  requestedThinkingEffort: string;
  fastMode: boolean;
  timeoutSec: number;
  timeoutResolution: AdapterExecutionTargetTimeoutResolution;
  sessionKey: string;
  fingerprint: string;
  agentCommand: string | null;
  agentRegistry: AcpAgentRegistry;
  processSessionBridge: AdapterExecutionTargetProcessSessionBridgeHandle | null;
  paperclipBridge: AdapterExecutionTargetPaperclipBridgeHandle | null;
  // The workspace/runtime staged into a runner-backed remote sandbox (null for
  // local runs and the runner-less ACP→CLI fallback). PR 1 stages the workspace
  // + cwd only; the `assetDirs`/`runtimeRootDir`/`restoreWorkspace` it carries
  // are what PR 2 (managed-home seeding + codex copy-back) and PR 3 (session
  // lifecycle re-staging) build on.
  stagedRuntime: PreparedAdapterExecutionTargetRuntime | null;
  // Per-run copy-back hook from the per-adapter remote managed-home seam: runs
  // the codex auth copy-back (via `restoreWorkspace()`). Invoked once on every
  // exit path by the settlement `syncBack` step; it never removes staged temp, so
  // it is safe on every compatible resume. Null for local runs, the runner-less
  // fallback, and adapters with no seam.
  remoteManagedHomeTeardown: (() => Promise<WorkspaceRestoreOutcome>) | null;
  // One-time host-side staged-resource cleanup from the seam (remove staged temp
  // dirs). Fired ONLY when the staged runtime is dropped (failed/cancelled/timed
  // -out turn, incompatible re-stage, idle eviction), not on a clean turn that
  // keeps the runtime warm. Null for local runs, the runner-less fallback, and
  // adapters with no disposable temp.
  remoteStagingDispose: (() => Promise<void>) | null;
  remoteStagingOwner?: Pick<StagedRuntimeCacheEntry, "teardown" | "dispose" | "rebindRun">;
  // PR 3: for the remote runner-backed lane, the env keys the managed-home seam
  // mutated on this run (or the reused delta on a compatible resume), so the
  // executor can cache/refresh the staged-runtime entry after a clean turn.
  // Null for local runs, the runner-less fallback, and non-remote lanes.
  remoteStagingEnvDelta: Record<string, string> | null;
  // Per-session staging lease held from the initial stage-or-reuse decision
  // through the active turn and released only after bridge cleanup completes.
  // This keeps later overlapping runs from re-staging into the same remote
  // workspace while a prior turn is still using it.
  sessionStagingLeaseRelease: (() => void) | null;
  remoteExecutionIdentity: Record<string, unknown> | null;
  skillPromptInstructions: string;
  skillsIdentity: Record<string, unknown>;
  childStderrLogPath: string | null;
  paperclipClaudeSettings: PaperclipClaudeSettingsResult | null;
  codexSessionRetention: CodexSessionRetentionContext | null;
  mcpServers: NonNullable<AcpRuntimeOptions["mcpServers"]>;
  mcpIdentity: Array<{ name: string; url: string; connectionId: string }>;
  // Per-step round-trip / provider-duration readers sourced from the sandbox
  // runner's counters (Open Q1). Empty for local runs and the runner-less
  // fallback, where no host→sandbox exec seam exists. Threaded into the
  // `acp.handshake` `measureStartupStep` call in the executor (the other six
  // boundaries live inside `buildRuntime` and read it directly).
  stepMetrics: StartupStepMeasureOptions;
}

interface CodexSessionRetentionContext {
  runHome: string;
  retainedSessionsDir: string;
}

const defaultWarmHandles = new Map<string, RuntimeCacheEntry>();
const defaultStagedRuntimes = new Map<string, StagedRuntimeCacheEntry>();
const defaultStagingLocks = new Map<string, Promise<unknown>>();

function resolveEngineSettings(options: AcpxEngineExecutorOptions): AcpxEngineSettings {
  const moduleDir = path.resolve(options.moduleDir ?? defaultModuleDir);
  return {
    adapterType: options.adapterType?.trim() || "acp_engine",
    moduleDir,
    packageRootDir: path.resolve(options.packageRootDir ?? path.resolve(moduleDir, "../..")),
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function shortHash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex").slice(0, 16);
}

/**
 * Hash the session fingerprint. The builder accepts only a
 * `SessionFingerprintIdentity`, so no company, agent, or task identifier can
 * enter the hash. Those identifiers scope the outer session key only (see
 * `SessionKeyIdentity`).
 */
export function buildSessionFingerprint(identity: SessionFingerprintIdentity): string {
  return shortHash(identity);
}

const SESSION_FILE_NAME_MAX_BYTES = 143;
const LONGEST_SESSION_FILE_SUFFIX = ".stream.1024.ndjson";
export const SESSION_KEY_MAX_ENCODED_LENGTH = SESSION_FILE_NAME_MAX_BYTES - LONGEST_SESSION_FILE_SUFFIX.length;

/**
 * Build the session key from the fingerprint and the outer-key identity. The key
 * form is `paperclip:companyId:agentId:taskKey:fingerprint`.
 */
export function buildSessionKey(identity: SessionKeyIdentity, fingerprint: string): string {
  const key = `paperclip:${identity.companyId}:${identity.agentId}:${identity.taskKey}:${fingerprint}`;
  if (encodeURIComponent(key).length <= SESSION_KEY_MAX_ENCODED_LENGTH) return key;
  return `paperclip:sha256:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

// ACPX runs inside the long-lived Paperclip server process. A local child needs
// a small amount of host context (PATH, locale, certificate/proxy settings, and
// provider authentication), but it must not inherit the server's complete
// environment. A runner-backed remote sandbox inherits no ambient host context
// at all. In particular, native-runner bootstrap and MCP credentials are host
// authority, not provider credentials.
const ACPX_INHERITED_HOST_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
]);

const ACPX_INHERITED_PROVIDER_ENV_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  codex: new Set([
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
  ]),
  claude: new Set([
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_USE_BEDROCK",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_PROFILE",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
  ]),
  pi: new Set(["OPENROUTER_API_KEY"]),
  gemini: new Set([
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENAI_USE_GCA",
  ]),
  kimi: new Set([
    "KIMI_API_KEY",
    "MOONSHOT_API_KEY",
    "KIMI_MODEL_NAME",
    "KIMI_MODEL_API_KEY",
    "KIMI_MODEL_BASE_URL",
    "KIMI_MODEL_PROVIDER_TYPE",
    "KIMI_CODE_HOME",
  ]),
  grok: new Set(["XAI_API_KEY"]),
};

/**
 * Project the server environment onto the closed set a host ACPX provider may
 * inherit. A runner-backed remote sandbox passes `false` and projects nothing.
 * Explicit adapter/runtime env is merged later and is intentionally not
 * restricted by this host projection.
 */
export function projectAcpxInheritedHostEnvironment(
  inheritedEnv: NodeJS.ProcessEnv,
  acpxAgent: string,
  inheritHostEnvironment: boolean,
): Record<string, string> {
  // A runner-backed remote sandbox crosses a serialization boundary. Ambient
  // server state is never part of that contract: provider auth/config must be
  // supplied through adapter config, resolved runtime env, or a contribution.
  if (!inheritHostEnvironment) return {};

  const providerKeys = ACPX_INHERITED_PROVIDER_ENV_KEYS[acpxAgent];
  const projected: Record<string, string> = {};
  for (const [key, value] of Object.entries(inheritedEnv)) {
    if (typeof value !== "string") continue;
    const normalizedKey = key.toUpperCase();
    const allowed =
      ACPX_INHERITED_HOST_ENV_KEYS.has(normalizedKey) ||
      /^LC_[A-Z0-9_]{1,32}$/.test(normalizedKey) ||
      providerKeys?.has(normalizedKey) === true;
    if (allowed) projected[key] = value;
  }
  return projected;
}

/**
 * Build the single branded launch environment for a run. This is the sole
 * constructor of `LaunchEnvironment`. It applies each contribution into the base
 * env in registration order, then resolves and freezes the launch env.
 *
 * A contribution carries its credential scope. A run-scoped contribution (the
 * run API key, a bridge token) and a session-scoped contribution (the Codex auth
 * copy-back material) both merge here. Neither scope can escape into a reuse
 * payload, because the branded contribution type and the branded environment
 * type forbid it.
 */
export function finalizeLaunchEnvironment(
  baseEnv: Record<string, string>,
  contributions: readonly LaunchEnvironmentContribution[],
  options: {
    acpxAgent: string;
    inheritHostEnvironment: boolean;
    inheritedEnv?: NodeJS.ProcessEnv;
    platform?: typeof process.platform;
  },
): LaunchEnvironment {
  for (const contribution of contributions) {
    Object.assign(baseEnv, contribution.env);
  }
  const env = Object.freeze(
    resolveRuntimeEnv(baseEnv, options.acpxAgent, options),
  );
  return { env } as unknown as LaunchEnvironment;
}

// Directory names the staging path never ships for a referenced project (heavy
// build/cache output and git history), applied regardless of the project's
// ignore resolution. The content signature skips them so it reflects only the
// staged tree and never reads their bytes. Keep this set equal to the fixed
// excludes the sandbox and SSH runtimes always apply. A project's OWN resolved
// Git-ignored paths (see `resolveReferencedSourceIgnore`) are matched
// separately, by relative path, inside `referencedSourceContentSignature` — that
// is the real invariant now: the signature and both staging lanes must consume
// the SAME one resolution per project, not just this fixed name list.
const REFERENCED_SOURCE_SIGNATURE_SKIP_DIRS = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".git",
]);

/**
 * Content signature of a referenced-project host tree for the session fingerprint.
 *
 * The staged-runtime cache reuses an already-staged referenced-project tree on a
 * compatible resume and does not re-sync it. Referenced-project metadata (id, host
 * path, workspace id, repo url, pinned ref) can stay identical while the files at
 * that host path change: a branch moved to a new commit, a re-checkout in place, or
 * a dirty worktree. So the metadata identity alone lets a resume serve a stale tree.
 * This signature folds the tree's own content state into the identity.
 *
 * The walk reads each file's relative path and bytes and folds them into the hash.
 * It reads bytes, not only file stats. A stat-only signature (size and modification
 * time) collides when an edit keeps the byte length and the modification time — a
 * re-checkout that restores the same size and timestamp. The byte hash busts on any
 * content change, so the fingerprint busts and the next launch stages the current
 * tree. The walk skips the heavy build, cache, and git directories the staging path
 * never ships, plus the project's own resolved Git-ignored paths, and records a
 * symlink by its target text without following it. On a read error the function
 * returns a stable marker, so the fingerprint does not churn while staging
 * surfaces the real error. The walk runs only when the run carries referenced
 * projects (the multi-project sync path).
 *
 * `ignoreResolution` is the ONE resolution `resolveReferencedSourceIgnore`
 * computed for this project — the same one the sandbox lane and the SSH lane
 * consume. A `failed` resolution skips the walk entirely and returns a stable
 * marker instead, because a failed project is not staged and its bytes are not
 * read anywhere.
 */
export async function referencedSourceContentSignature(
  localPath: string,
  ignoreResolution: ReferencedSourceIgnoreResolution,
): Promise<string> {
  if (ignoreResolution.kind === "failed") {
    return `unreadable:${ignoreResolution.reason}`;
  }
  const isIgnoredByGitResolution = (relativePath: string): boolean =>
    ignoreResolution.kind === "git" &&
    ignoreResolution.ignoredPaths.some(
      (entry) => relativePath === entry || relativePath.startsWith(`${entry}/`),
    );
  const hash = createHash("sha256");
  const walk = async (relative: string): Promise<void> => {
    const current = relative ? path.join(localPath, relative) : localPath;
    const dirents = await fs.readdir(current, { withFileTypes: true });
    dirents.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const dirent of dirents) {
      const next = relative ? path.posix.join(relative, dirent.name) : dirent.name;
      if (isIgnoredByGitResolution(next)) {
        continue;
      }
      if (dirent.isDirectory()) {
        if (REFERENCED_SOURCE_SIGNATURE_SKIP_DIRS.has(dirent.name)) {
          continue;
        }
        await walk(next);
        continue;
      }
      const absolute = path.join(localPath, next);
      const stats = await fs.lstat(absolute);
      if (stats.isSymbolicLink()) {
        const target = await fs.readlink(absolute);
        hash.update(`symlink:${next}:${target}\n`);
        continue;
      }
      if (!stats.isFile()) {
        hash.update(`other:${next}:${stats.mode}\n`);
        continue;
      }
      hash.update(`file:${next}:${stats.size}\n`);
      hash.update(await fs.readFile(absolute));
      hash.update("\n");
    }
  };
  try {
    await walk("");
  } catch (error) {
    return `unreadable:${String(error)}`;
  }
  return hash.digest("hex").slice(0, 16);
}

function defaultPaperclipInstanceDir(): string {
  const home = process.env.PAPERCLIP_HOME?.trim() || path.join(os.homedir(), ".paperclip");
  const instanceId = process.env.PAPERCLIP_INSTANCE_ID?.trim() || "default";
  return resolvePaperclipInstanceRootForAdapter({
    homeDir: home,
    instanceId,
  });
}

function defaultStateDir(companyId: string, agentId: string): string {
  return path.join(defaultPaperclipInstanceDir(), "companies", companyId, "acp-engine", "agents", agentId);
}

function resolveManagedCodexHomeDir(companyId: string): string {
  return path.join(defaultPaperclipInstanceDir(), "companies", companyId, "codex-home");
}

function resolveManagedCodexApiKeyHomeDir(companyId: string, agentId: string): string {
  return path.join(defaultStateDir(companyId, agentId), "codex-home");
}

// Mirrors `resolveManagedGrokHomeDir` in
// `packages/adapters/grok-local/src/server/grok-home.ts` — this package
// cannot import that adapter package (it would invert the dependency
// direction), so the path scheme is duplicated here, the same way
// `resolveManagedCodexHomeDir` above duplicates the Codex adapter's own
// helper.
function resolveManagedGrokHomeDir(companyId: string): string {
  return path.join(defaultPaperclipInstanceDir(), "companies", companyId, "grok-home");
}

// Walk up from startDir looking for `node_modules/.bin/<binName>`. This matches
// npm/pnpm binary hoisting in packaged installs while preserving monorepo dev.
export async function findAncestorBin(startDir: string, binName: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    const binDir = path.join(current, "node_modules", ".bin");
    const candidates = process.platform === "win32"
      ? [path.join(binDir, `${binName}.cmd`), path.join(binDir, binName)]
      : [path.join(binDir, binName)];
    for (const candidate of candidates) {
      if (await pathExists(candidate)) return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

interface BuiltInAgentCommand {
  command: string;
  shellCommand: string;
}

async function resolveBuiltInAgentCommand(input: {
  agent: string;
  packageRootDir: string;
  executionTargetIsRemote: boolean;
}): Promise<BuiltInAgentCommand | null> {
  const { agent, packageRootDir, executionTargetIsRemote } = input;
  if (agent === "gemini") {
    return { command: "gemini --acp", shellCommand: "gemini --acp" };
  }
  if (agent === "kimi") {
    // Kimi Code exposes its ACP server via the `kimi acp` subcommand (stdio),
    // rather than a flag (gemini) or a dedicated bin (claude/codex).
    return { command: "kimi acp", shellCommand: "kimi acp" };
  }
  const binName = agent === "claude" ? "claude-agent-acp" : agent === "codex" ? "codex-acp" : null;
  if (!binName) return null;
  if (executionTargetIsRemote) {
    return { command: binName, shellCommand: binName };
  }
  const resolved = (await findAncestorBin(packageRootDir, binName)) ?? binName;
  return { command: resolved, shellCommand: shellQuote(resolved) };
}

const execFileAsync = promisify(execFile);
// Gemini CLI renamed --experimental-acp to --acp in 0.33.0. acpx normally
// rewrites the flag itself, but the agent wrapper script hides the gemini
// command from acpx's detection, so the engine must downgrade it here.
const GEMINI_NATIVE_ACP_FLAG_MIN_VERSION = [0, 33, 0] as const;
const GEMINI_VERSION_PROBE_TIMEOUT_MS = 2000;

export function parseGeminiVersionParts(output: string | null | undefined): number[] | null {
  const match = output?.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function geminiVersionSupportsNativeAcpFlag(parts: number[] | null): boolean {
  if (!parts) return true;
  for (let index = 0; index < GEMINI_NATIVE_ACP_FLAG_MIN_VERSION.length; index += 1) {
    const diff = (parts[index] ?? 0) - GEMINI_NATIVE_ACP_FLAG_MIN_VERSION[index];
    if (diff !== 0) return diff > 0;
  }
  return true;
}

export function rewriteGeminiAcpFlagForVersion(commandShell: string, versionParts: number[] | null): string {
  if (geminiVersionSupportsNativeAcpFlag(versionParts)) return commandShell;
  return commandShell
    .trim()
    .split(/\s+/)
    .map((token) => (token === "--acp" ? "--experimental-acp" : token))
    .join(" ");
}

function geminiAcpCommandTokens(commandShell: string): string[] | null {
  const tokens = commandShell.trim().split(/\s+/);
  const bin = tokens[0];
  if (!bin || bin.startsWith("'") || bin.startsWith('"')) return null;
  if (path.basename(bin) !== "gemini") return null;
  if (!tokens.includes("--acp")) return null;
  return tokens;
}

async function normalizeGeminiAcpCommandShell(commandShell: string, env: NodeJS.ProcessEnv): Promise<string> {
  const tokens = geminiAcpCommandTokens(commandShell);
  if (!tokens) return commandShell;
  let versionParts: number[] | null = null;
  try {
    const { stdout } = await execFileAsync(tokens[0], ["--version"], {
      timeout: GEMINI_VERSION_PROBE_TIMEOUT_MS,
      encoding: "utf8",
      env,
    });
    versionParts = parseGeminiVersionParts(stdout);
  } catch {
    return commandShell;
  }
  return rewriteGeminiAcpFlagForVersion(commandShell, versionParts);
}

function normalizeAgent(config: Record<string, unknown>): string {
  const agent = asString(config.agent, DEFAULT_ACP_ENGINE_AGENT).trim();
  return agent || DEFAULT_ACP_ENGINE_AGENT;
}

async function pathExists(candidate: string): Promise<boolean> {
  return fs.access(candidate).then(() => true).catch(() => false);
}

async function ensureParentDir(target: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
}

async function writeFileAtomically(input: {
  target: string;
  contents: string;
  mode: number;
}): Promise<void> {
  await ensureParentDir(input.target);
  const tempPath = `${input.target}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await fs.open(tempPath, "wx", input.mode);
  try {
    await handle.writeFile(input.contents, "utf8");
    await handle.close();
    await fs.rename(tempPath, input.target);
    await fs.chmod(input.target, input.mode).catch(() => {});
  } catch (err) {
    await handle.close().catch(() => {});
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function ensureSymlink(target: string, source: string): Promise<void> {
  const resolvedSource = path.resolve(source);
  const existing = await fs.lstat(target).catch(() => null);
  if (!existing) {
    await ensureParentDir(target);
    await symlinkOrCopyFile(resolvedSource, target);
    return;
  }

  if (!existing.isSymbolicLink()) {
    await fs.rm(target, { recursive: true, force: true });
    await symlinkOrCopyFile(resolvedSource, target);
    return;
  }

  const linkedPath = await fs.readlink(target).catch(() => null);
  if (!linkedPath) return;

  const resolvedLinkedPath = path.resolve(path.dirname(target), linkedPath);
  if (resolvedLinkedPath === resolvedSource) return;

  await fs.unlink(target);
  await symlinkOrCopyFile(resolvedSource, target);
}

async function symlinkOrCopyFile(source: string, target: string): Promise<void> {
  try {
    await fs.symlink(source, target);
  } catch (err) {
    if (!isErrnoException(err, "EPERM")) throw err;
    await fs.copyFile(source, target);
  }
}

function isErrnoException(err: unknown, code: string): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err && err.code === code;
}

async function ensureCopiedFile(target: string, source: string): Promise<void> {
  if (await pathExists(target)) return;
  await ensureParentDir(target);
  await fs.copyFile(source, target);
}

function safePathSegment(value: string): string {
  if (value.length === 0 || value.length > 128 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value)) {
    throw new Error("Run identifier is not a safe path segment");
  }
  return value;
}

function resolveContainedRunPath(root: string, runKey: string, leaf: string): string {
  const resolvedRoot = path.resolve(root);
  const candidate = path.resolve(resolvedRoot, runKey, leaf);
  const relative = path.relative(resolvedRoot, candidate);
  if (relative.length === 0 || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Run path escaped its configured root");
  }
  return candidate;
}

async function chmodPrivateTree(root: string): Promise<void> {
  const stat = await fs.lstat(root).catch(() => null);
  if (!stat) return;
  if (stat.isDirectory()) {
    await fs.chmod(root, 0o700).catch(() => {});
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.map((entry) => chmodPrivateTree(path.join(root, entry.name))));
    return;
  }
  if (stat.isFile()) {
    await fs.chmod(root, 0o600).catch(() => {});
  }
}

async function removeDirectoryContents(dir: string): Promise<void> {
  const entries = await fs.readdir(dir).catch(() => []);
  await Promise.all(entries.map((entry) => fs.rm(path.join(dir, entry), { recursive: true, force: true })));
}

async function prepareRunIsolatedCodexHome(input: {
  sourceHome: string;
  runHome: string;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<void> {
  await fs.rm(input.runHome, { recursive: true, force: true });
  await fs.mkdir(input.runHome, { recursive: true, mode: 0o700 });

  const authJson = path.join(input.sourceHome, "auth.json");
  if (await pathExists(authJson)) await ensureSymlink(path.join(input.runHome, "auth.json"), authJson);

  for (const name of ["config.json", "config.toml", "instructions.md"]) {
    const source = path.join(input.sourceHome, name);
    if (await pathExists(source)) await ensureCopiedFile(path.join(input.runHome, name), source);
  }

  await chmodPrivateTree(input.runHome);
  await input.onLog(
    "stdout",
    `[paperclip] Using run-isolated ACPX Codex home "${input.runHome}" (seeded from "${input.sourceHome}").\n`,
  );
}

async function listCodexSessionJsonlFiles(input: {
  root: string;
  dir: string;
  relativeDir?: string;
}): Promise<string[]> {
  // Fail closed. A read failure must reach the retention caller so the raw home
  // is quarantined instead of being mistaken for a successful zero-file copy.
  let entries: Dirent[];
  try {
    entries = await fs.readdir(input.dir, { withFileTypes: true });
  } catch (err) {
    // A provider can complete before it creates the top-level sessions directory.
    // That is a successful empty retention. A missing nested directory or any
    // other read failure remains an incident and must reach the quarantine path.
    if (input.relativeDir === undefined && isErrnoException(err, "ENOENT")) return [];
    throw err;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const relativePath = input.relativeDir ? path.join(input.relativeDir, entry.name) : entry.name;
    const absolutePath = path.join(input.dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      files.push(...await listCodexSessionJsonlFiles({
        root: input.root,
        dir: absolutePath,
        relativeDir: relativePath,
      }));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const resolved = path.resolve(absolutePath);
    const root = path.resolve(input.root) + path.sep;
    if (!resolved.startsWith(root)) continue;
    files.push(relativePath);
  }
  return files;
}

async function retainSanitizedCodexSessionJsonl(input: {
  retention: CodexSessionRetentionContext;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<void> {
  const sessionsDir = path.join(input.retention.runHome, "sessions");
  const retainedRunDir = path.dirname(input.retention.retainedSessionsDir);
  await chmodPrivateTree(input.retention.runHome);
  const sessionFiles = await listCodexSessionJsonlFiles({
    root: sessionsDir,
    dir: sessionsDir,
  });

  await fs.mkdir(retainedRunDir, { recursive: true, mode: 0o700 });
  await removeDirectoryContents(retainedRunDir);
  await fs.mkdir(input.retention.retainedSessionsDir, { recursive: true, mode: 0o700 });

  for (const relativePath of sessionFiles) {
    const source = path.join(sessionsDir, relativePath);
    const target = path.join(input.retention.retainedSessionsDir, relativePath);
    const raw = await fs.readFile(source, "utf8");
    await writeFileAtomically({
      target,
      contents: redactCommandText(raw),
      mode: 0o600,
    });
  }

  await chmodPrivateTree(input.retention.retainedSessionsDir);
  await writeFileAtomically({
    target: path.join(retainedRunDir, CODEX_SESSION_RETENTION_MANIFEST),
    contents: `${JSON.stringify({
      schemaVersion: 1,
      status: "complete",
      runId: path.basename(retainedRunDir),
      completedAt: new Date().toISOString(),
      sessionFileCount: sessionFiles.length,
      sessionFiles,
    })}\n`,
    mode: 0o600,
  });
  await chmodPrivateTree(retainedRunDir);
  await input.onLog(
    "stdout",
    `[paperclip] Retained ${sessionFiles.length} sanitized ACPX Codex session JSONL file(s) in "${input.retention.retainedSessionsDir}".\n`,
  );
}

async function retainSanitizedCodexSessionsAfterClose(input: {
  prepared: AcpxPreparedRuntime;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<void> {
  if (!input.prepared.codexSessionRetention) return;
  const { runHome, retainedSessionsDir } = input.prepared.codexSessionRetention;
  const retainedRunDir = path.dirname(retainedSessionsDir);
  try {
    await retainSanitizedCodexSessionJsonl({
      retention: input.prepared.codexSessionRetention,
      onLog: input.onLog,
    });
    // Fix A (KEWL-3852): delete the raw run home now that sanitized retention succeeded.
    await fs.rm(runHome, { recursive: true, force: true });
    await input.onLog(
      "stderr",
      `[paperclip] Deleted raw Codex run home "${runHome}" after successful session retention.\n`,
    );
  } catch (err) {
    // Retention failed — leave the run home in place as an explicit quarantine so it
    // can be inspected or swept later.  The INCIDENT prefix is the signal KEWL-3853
    // monitoring greps for unswept quarantines.
    await chmodPrivateTree(runHome).catch(() => {});
    await fs.rm(retainedRunDir, { recursive: true, force: true }).catch(() => {});
    const runHomeParent = path.dirname(runHome);
    const quarantineMarker = path.join(
      path.dirname(runHomeParent),
      `${path.basename(runHomeParent)}.quarantine`,
    );
    let quarantineMarkerError: unknown;
    await writeFileAtomically({
      target: quarantineMarker,
      contents: `${JSON.stringify({
        createdAt: new Date().toISOString(),
        reason: "sanitized_session_retention_failed",
      })}\n`,
      mode: 0o600,
    }).catch((markerErr) => {
      quarantineMarkerError = markerErr;
    });
    await input.onLog(
      "stderr",
      `[paperclip] INCIDENT: failed to retain sanitized ACPX Codex session JSONL; raw run home quarantined at "${runHome}"${quarantineMarkerError ? `, but marker creation at "${quarantineMarker}" also failed: ${quarantineMarkerError instanceof Error ? quarantineMarkerError.message : String(quarantineMarkerError)}` : ` with marker "${quarantineMarker}"`}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

async function quarantineCodexRunHomeWithoutClose(input: {
  prepared: AcpxPreparedRuntime;
  onLog: AdapterExecutionContext["onLog"];
  reason: string;
}): Promise<void> {
  const retention = input.prepared.codexSessionRetention;
  if (!retention) return;
  await chmodPrivateTree(retention.runHome).catch(() => {});
  await fs.rm(path.dirname(retention.retainedSessionsDir), { recursive: true, force: true }).catch(() => {});
  const runHomeParent = path.dirname(retention.runHome);
  const quarantineMarker = path.join(
    path.dirname(runHomeParent),
    `${path.basename(runHomeParent)}.quarantine`,
  );
  let quarantineMarkerError: unknown;
  await writeFileAtomically({
    target: quarantineMarker,
    contents: `${JSON.stringify({
      createdAt: new Date().toISOString(),
      reason: "runtime_close_unconfirmed",
    })}\n`,
    mode: 0o600,
  }).catch((markerErr) => {
    quarantineMarkerError = markerErr;
  });
  await input.onLog(
    "stderr",
    `[paperclip] INCIDENT: raw ACPX Codex run home quarantined because runtime close was not confirmed at "${retention.runHome}"${quarantineMarkerError ? `, but marker creation at "${quarantineMarker}" also failed: ${quarantineMarkerError instanceof Error ? quarantineMarkerError.message : String(quarantineMarkerError)}` : ` with marker "${quarantineMarker}"`}: ${input.reason}\n`,
  );
}

async function prepareManagedCodexHome(input: {
  companyId: string;
  sourceHome: string;
  targetHome: string;
  apiKey?: string;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<string> {
  const { sourceHome, targetHome, apiKey, onLog } = input;
  if (path.resolve(sourceHome) === path.resolve(targetHome)) return targetHome;

  await fs.mkdir(targetHome, { recursive: true });

  const targetAuth = path.join(targetHome, "auth.json");
  if (apiKey) {
    // Codex reads auth.json ahead of the process environment. Never leave a
    // shared ChatGPT-login symlink in an API-key agent's managed home, and never
    // write through that symlink into the operator's own Codex credentials.
    // Atomic replacement also keeps concurrent turns from seeing a missing or
    // partially written credential file.
    await writeFileAtomically({
      target: targetAuth,
      contents: JSON.stringify({ OPENAI_API_KEY: apiKey }),
      mode: 0o600,
    });
  } else {
    const sourceAuth = path.join(sourceHome, "auth.json");
    if (await pathExists(sourceAuth)) await ensureSymlink(targetAuth, sourceAuth);
  }

  for (const name of ["config.json", "config.toml", "instructions.md"]) {
    const source = path.join(sourceHome, name);
    if (await pathExists(source)) await ensureCopiedFile(path.join(targetHome, name), source);
  }

  await onLog(
    "stdout",
    `[paperclip] Using Paperclip-managed ACPX Codex home "${targetHome}" (seeded from "${sourceHome}").\n`,
  );
  return targetHome;
}

async function hashPathContents(
  candidate: string,
  hash: ReturnType<typeof createHash>,
  relativePath: string,
  seenDirectories: Set<string>,
): Promise<void> {
  const stat = await fs.lstat(candidate);

  if (stat.isSymbolicLink()) {
    hash.update(`symlink-skipped:${relativePath}\n`);
    return;
  }

  if (stat.isDirectory()) {
    const realDir = await fs.realpath(candidate).catch(() => candidate);
    hash.update(`dir:${relativePath}\n`);
    if (seenDirectories.has(realDir)) {
      hash.update("loop\n");
      return;
    }
    seenDirectories.add(realDir);
    const entries = await fs.readdir(candidate, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const childRelativePath = relativePath.length > 0 ? `${relativePath}/${entry.name}` : entry.name;
      await hashPathContents(path.join(candidate, entry.name), hash, childRelativePath, seenDirectories);
    }
    return;
  }

  if (stat.isFile()) {
    hash.update(`file:${relativePath}\n`);
    hash.update(await fs.readFile(candidate));
    hash.update("\n");
    return;
  }

  hash.update(`other:${relativePath}:${stat.mode}\n`);
}

async function buildSkillSetKey(input: {
  skills: PaperclipSkillEntry[];
  label: string;
}): Promise<string> {
  const hash = createHash("sha256");
  hash.update(`paperclip-acpx-${input.label}-skills:v1\n`);
  const sorted = [...input.skills].sort((left, right) => left.runtimeName.localeCompare(right.runtimeName));
  for (const entry of sorted) {
    hash.update(`skill:${entry.key}:${entry.runtimeName}\n`);
    await hashPathContents(entry.source, hash, entry.runtimeName, new Set<string>());
  }
  return hash.digest("hex");
}

async function resolveSelectedRuntimeSkills(
  config: Record<string, unknown>,
  moduleDir: string,
): Promise<{ allSkills: PaperclipSkillEntry[]; selectedSkills: PaperclipSkillEntry[]; desiredSkillNames: string[] }> {
  const allSkills = await readPaperclipRuntimeSkillEntries(config, moduleDir);
  const desiredSkillNames = resolveLegacyPaperclipDesiredSkillNames(config, allSkills);
  const desiredSet = new Set(desiredSkillNames);
  return {
    allSkills,
    // Missing-source entries never mount: buildSkillSetKey hashes each
    // selected entry's path contents, and a nonexistent source would abort
    // runtime construction over one broken skill.
    selectedSkills: allSkills.filter(
      (entry) => desiredSet.has(entry.key) && !isPaperclipSkillSourceMissing(entry),
    ),
    desiredSkillNames,
  };
}

async function prepareClaudeSkillRuntime(input: {
  stateDir: string;
  config: Record<string, unknown>;
  moduleDir: string;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<{
  identity: Record<string, unknown>;
  promptInstructions: string;
  commandNotes: string[];
  /**
   * The host directory that directly holds the materialized skill
   * directories (`<bundleDir>/<skill-name>/SKILL.md`). This field is `null`
   * when no skill is selected, or when every selected skill failed to
   * materialize. A remote run stages this directory into the sandbox and
   * rewrites the prompt onto the in-sandbox copy. See
   * `AcpxRemoteManagedHomeContext.skillsBundleDir`.
   */
  bundleDir: string | null;
}> {
  const { allSkills, selectedSkills, desiredSkillNames } = await resolveSelectedRuntimeSkills(input.config, input.moduleDir);
  const skillSetKey = await buildSkillSetKey({ skills: selectedSkills, label: "claude" });
  const bundleRoot = path.join(input.stateDir, "runtime-skills", "claude", skillSetKey);
  const skillsHome = path.join(bundleRoot, ".claude", "skills");
  await fs.mkdir(skillsHome, { recursive: true });

  // A failed materialization, or a materialized copy with no usable
  // `SKILL.md`, must drop the skill from every advertised list below.
  // Otherwise the prompt and the session identity still name a skill whose
  // `SKILL.md` is not in `skillsHome` — either the whole copy failed, or the
  // copy skipped a symlinked `SKILL.md` — and the agent's read of that file
  // fails with a missing-file error, the same symptom this bundle exists to
  // fix.
  const materializedNames: string[] = [];
  for (const entry of selectedSkills) {
    const target = path.join(skillsHome, entry.runtimeName);
    try {
      const result = await materializePaperclipSkillCopy(entry.source, target);
      const skillMdStat = await fs.stat(path.join(target, "SKILL.md")).catch(() => null);
      if (!skillMdStat?.isFile()) {
        await fs.rm(target, { recursive: true, force: true });
        await input.onLog(
          "stderr",
          `[paperclip] Skipped ACPX Claude skill "${entry.key}": the staged copy at ${target} has no usable SKILL.md.\n`,
        );
        continue;
      }
      materializedNames.push(entry.runtimeName);
      if (result.skippedSymlinks.length > 0) {
        await input.onLog(
          "stdout",
          `[paperclip] Materialized ACPX Claude skill "${entry.runtimeName}" into ${skillsHome} and skipped ${result.skippedSymlinks.length} symlink(s).\n`,
        );
      }
    } catch (err) {
      await input.onLog(
        "stderr",
        `[paperclip] Failed to materialize ACPX Claude skill "${entry.key}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  const selectedNames = materializedNames.sort();
  const skillDescriptions = await Promise.all(selectedNames.map(async (name) => {
    const file = path.join(skillsHome, name, "SKILL.md");
    let description = "";
    try {
      const parsed = parseFrontmatterMarkdown(await fs.readFile(file, "utf8"));
      description = asString(parsed.frontmatter.description, "").replace(/\s+/g, " ").trim().slice(0, 512);
    } catch {
      // A readable skill without valid routing metadata remains available.
      // Do not substitute its body for a missing description.
    }
    return `- ${name}${description ? `: ${description}` : ""} (file: ${file})`;
  }));
  const promptInstructions = selectedNames.length > 0
    ? [
        "Paperclip has materialized selected runtime skills for this ACPX Claude session.",
        `Skill root: ${skillsHome}`,
        `Selected skills: ${selectedNames.join(", ")}`,
        ...skillDescriptions,
        "When a task calls for one of these skills, read its SKILL.md from that root and follow it.",
      ].join("\n")
    : "";

  return {
    identity: {
      mode: "claude",
      skillSetKey,
      desiredSkillNames,
      selectedSkills: selectedNames,
      skillRoot: selectedNames.length > 0 ? skillsHome : null,
    },
    promptInstructions,
    commandNotes: selectedNames.length > 0
      ? [`Materialized ${selectedNames.length} Paperclip skill(s) for ACPX Claude at ${skillsHome}.`]
      : [],
    bundleDir: selectedNames.length > 0 ? skillsHome : null,
  };
}

async function readManagedCodexSkillsManifest(skillsHome: string): Promise<Set<string>> {
  const manifestPath = path.join(skillsHome, PAPERCLIP_MANAGED_CODEX_SKILLS_MANIFEST);
  try {
    const raw = JSON.parse(await fs.readFile(manifestPath, "utf8")) as unknown;
    const parsed = parseObject(raw);
    const skills = Array.isArray(parsed.managedSkillNames)
      ? parsed.managedSkillNames.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    return new Set(skills);
  } catch {
    return new Set();
  }
}

async function writeManagedCodexSkillsManifest(skillsHome: string, skillNames: Iterable<string>): Promise<void> {
  const managedSkillNames = Array.from(new Set(skillNames)).sort();
  await fs.writeFile(
    path.join(skillsHome, PAPERCLIP_MANAGED_CODEX_SKILLS_MANIFEST),
    `${JSON.stringify({ version: 1, managedSkillNames }, null, 2)}\n`,
    "utf8",
  );
}

async function removeSkillTarget(target: string): Promise<boolean> {
  const existing = await fs.lstat(target).catch(() => null);
  if (!existing) return false;
  await fs.rm(target, { recursive: true, force: true });
  return true;
}

async function reconcileManagedCodexSkills(input: {
  skillsHome: string;
  allSkills: PaperclipSkillEntry[];
  selectedSkills: PaperclipSkillEntry[];
  onLog: AdapterExecutionContext["onLog"];
}): Promise<void> {
  const desired = new Set(input.selectedSkills.map((entry) => entry.runtimeName));
  const managed = await readManagedCodexSkillsManifest(input.skillsHome);
  const availableByRuntimeName = new Map(input.allSkills.map((entry) => [entry.runtimeName, entry]));

  for (const name of managed) {
    if (desired.has(name)) continue;
    if (await removeSkillTarget(path.join(input.skillsHome, name))) {
      await input.onLog("stdout", `[paperclip] Revoked ACPX Codex skill "${name}" from ${input.skillsHome}\n`);
    }
  }

  for (const entry of input.allSkills) {
    if (desired.has(entry.runtimeName) || managed.has(entry.runtimeName)) continue;
    const target = path.join(input.skillsHome, entry.runtimeName);
    const existing = await fs.lstat(target).catch(() => null);
    if (!existing?.isSymbolicLink()) continue;
    const linkedPath = await fs.readlink(target).catch(() => null);
    if (!linkedPath) continue;
    const resolvedLinkedPath = path.resolve(path.dirname(target), linkedPath);
    if (resolvedLinkedPath !== path.resolve(entry.source)) continue;
    if (await removeSkillTarget(target)) {
      await input.onLog("stdout", `[paperclip] Revoked legacy ACPX Codex skill "${entry.runtimeName}" from ${input.skillsHome}\n`);
    }
  }

  for (const name of managed) {
    if (desired.has(name) || availableByRuntimeName.has(name)) continue;
    if (await removeSkillTarget(path.join(input.skillsHome, name))) {
      await input.onLog("stdout", `[paperclip] Revoked unavailable ACPX Codex skill "${name}" from ${input.skillsHome}\n`);
    }
  }
}

async function prepareCodexSkillRuntime(input: {
  companyId: string;
  agentId: string;
  config: Record<string, unknown>;
  env: Record<string, string>;
  adapterType: string;
  moduleDir: string;
  runId: string;
  stateDir: string;
  onLog: AdapterExecutionContext["onLog"];
  observability?: AdapterExecutionContext["observability"];
  // Step-timing seam: threaded from `buildRuntime` so the nested
  // `skills.reconcile` boundary (step 3) can emit its own `run.startup.step`
  // event at its call-site. Both optional — a caller without an event sink or
  // clock is a plain no-op passthrough (the timing helper guards a missing
  // `onEvent`), so the codex skill prep behaves identically when unmeasured.
  onEvent?: AdapterExecutionContext["onEvent"];
  now?: () => number;
  // Round-trip / provider-duration readers for the nested `skills.reconcile`
  // boundary (Open Q1). Threaded from `buildRuntime` so the step reports the
  // same host→sandbox counters as its siblings (0 here — skill prep is
  // host-only — which is itself the answer to "does this step exec?").
  stepMetrics?: StartupStepMeasureOptions;
}): Promise<{ identity: Record<string, unknown>; commandNotes: string[]; retention: CodexSessionRetentionContext | null }> {
  const now = input.now ?? (() => Date.now());
  const envConfig = parseObject(input.config.env);
  const configuredCodexHome =
    typeof envConfig.CODEX_HOME === "string" && envConfig.CODEX_HOME.trim().length > 0
      ? path.resolve(envConfig.CODEX_HOME.trim())
      : null;
  const sourceCodexHome =
    typeof process.env.CODEX_HOME === "string" && process.env.CODEX_HOME.trim().length > 0
      ? path.resolve(process.env.CODEX_HOME.trim())
      : path.join(os.homedir(), ".codex");
  const apiKey = input.env.OPENAI_API_KEY?.trim() || input.env.CODEX_API_KEY?.trim()
    || process.env.OPENAI_API_KEY?.trim() || process.env.CODEX_API_KEY?.trim();
  // Keep API-key auth separate from the company home used by subscription
  // agents, so one agent cannot switch another agent's login on its next turn.
  const managedCodexHome = apiKey
    ? resolveManagedCodexApiKeyHomeDir(input.companyId, input.agentId)
    : resolveManagedCodexHomeDir(input.companyId);
  const seededCodexHome = configuredCodexHome ??
    await prepareManagedCodexHome({
      companyId: input.companyId,
      sourceHome: sourceCodexHome,
      targetHome: managedCodexHome,
      apiKey,
      onLog: input.onLog,
    });
  let effectiveCodexHome = seededCodexHome;
  let retention: CodexSessionRetentionContext | null = null;
  if (input.adapterType === "codex_local") {
    const runKey = safePathSegment(input.runId);
    const runHome = resolveContainedRunPath(
      path.join(input.stateDir, "codex-run-homes"),
      runKey,
      "home",
    );
    retention = {
      runHome,
      retainedSessionsDir: resolveContainedRunPath(
        path.join(input.stateDir, "codex-session-retention"),
        runKey,
        "sessions",
      ),
    };
    await prepareRunIsolatedCodexHome({
      sourceHome: seededCodexHome,
      runHome,
      onLog: input.onLog,
    });
    effectiveCodexHome = runHome;
  }
  let launchCodexHome = effectiveCodexHome;
  if (input.observability?.otelConfig) {
    // Managed AI connections project a server-owned credential home into env.
    // Only a caller override lacks this server-supplied connection attribution.
    if (configuredCodexHome && !input.config.managedAiConnection) await input.onLog("stderr", "[paperclip] Company observability is unavailable for a caller-owned Codex home.\n");
    else {
      try {
        launchCodexHome = await prepareAcpxCodexObservabilityHome(effectiveCodexHome, input.observability, input.agentId);
      } catch { await input.onLog("stderr", "[paperclip] Company observability configuration could not be prepared; execution continues without company export.\n"); }
    }
  }
  const { allSkills, selectedSkills, desiredSkillNames } = await resolveSelectedRuntimeSkills(input.config, input.moduleDir);
  const skillSetKey = await buildSkillSetKey({ skills: selectedSkills, label: "codex" });
  const skillsHome = path.join(effectiveCodexHome, "skills");
  await fs.mkdir(skillsHome, { recursive: true });
  // Step 3 — skills.reconcile: nested inside the codex-home seed (step 2), so it
  // emits its own boundary event and span at this call-site. It must NOT add its
  // wall time to the root work sum. The enclosing step 2 wall already covers this
  // interval, so a second `onWallMs` call would count the same milliseconds
  // twice. Drop `onWallMs` for the nested step; keep every other attribution
  // field.
  const nestedStepMetrics: StartupStepMeasureOptions = {
    ...(input.stepMetrics ?? {}),
    onWallMs: undefined,
  };
  await measureStartupStep({ onEvent: input.onEvent }, now, "skills.reconcile", () =>
    reconcileManagedCodexSkills({
      skillsHome,
      allSkills,
      selectedSkills,
      onLog: input.onLog,
    }),
    nestedStepMetrics,
  );

  for (const entry of selectedSkills) {
    const target = path.join(skillsHome, entry.runtimeName);
    try {
      const result = await materializePaperclipSkillCopy(entry.source, target);
      if (result.skippedSymlinks.length > 0) {
        await input.onLog(
          "stdout",
          `[paperclip] Materialized ACPX Codex skill "${entry.runtimeName}" into ${skillsHome} and skipped ${result.skippedSymlinks.length} symlink(s).\n`,
        );
      }
    } catch (err) {
      await input.onLog(
        "stderr",
        `[paperclip] Failed to inject ACPX Codex skill "${entry.key}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  await writeManagedCodexSkillsManifest(skillsHome, selectedSkills.map((entry) => entry.runtimeName));

  input.env.CODEX_HOME = launchCodexHome;

  return {
    identity: {
      mode: "codex",
      skillSetKey,
      desiredSkillNames,
      selectedSkills: selectedSkills.map((entry) => entry.runtimeName).sort(),
      codexHome: effectiveCodexHome,
      skillsHome,
    },
    commandNotes: [`Prepared ACPX Codex skill home at ${skillsHome}.`],
    retention,
  };
}

function resolveGeminiSkillsHome(config: Record<string, unknown>): string {
  const envConfig = parseObject(config.env);
  const configuredHome =
    typeof envConfig.HOME === "string" && envConfig.HOME.trim().length > 0
      ? path.resolve(envConfig.HOME.trim())
      : os.homedir();
  return path.join(configuredHome, ".gemini", "skills");
}

async function prepareGeminiSkillRuntime(input: {
  config: Record<string, unknown>;
  moduleDir: string;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<{ identity: Record<string, unknown>; commandNotes: string[] }> {
  const { selectedSkills, desiredSkillNames } = await resolveSelectedRuntimeSkills(input.config, input.moduleDir);
  const skillSetKey = await buildSkillSetKey({ skills: selectedSkills, label: "gemini" });
  const skillsHome = resolveGeminiSkillsHome(input.config);
  await fs.mkdir(skillsHome, { recursive: true });

  const allowedSkillNames = selectedSkills.map((entry) => entry.runtimeName);
  const removedSkills = await removeMaintainerOnlySkillSymlinks(skillsHome, allowedSkillNames);
  for (const skillName of removedSkills) {
    await input.onLog("stdout", `[paperclip] Removed maintainer-only ACPX Gemini skill "${skillName}" from ${skillsHome}\n`);
  }

  for (const entry of selectedSkills) {
    const target = path.join(skillsHome, entry.runtimeName);
    try {
      const result = await ensurePaperclipSkillSymlink(entry.source, target);
      if (result === "created" || result === "repaired") {
        await input.onLog(
          "stdout",
          `[paperclip] ${result === "repaired" ? "Repaired" : "Linked"} ACPX Gemini skill "${entry.runtimeName}" into ${skillsHome}\n`,
        );
      }
    } catch (err) {
      if (isErrnoException(err, "EPERM")) {
        const result = await materializePaperclipSkillCopy(entry.source, target);
        await input.onLog(
          "stdout",
          `[paperclip] Copied ACPX Gemini skill "${entry.runtimeName}" into ${skillsHome} because symlinks are unavailable.${result.skippedSymlinks.length > 0 ? ` Skipped ${result.skippedSymlinks.length} nested symlink(s).` : ""}\n`,
        );
        continue;
      }
      await input.onLog(
        "stderr",
        `[paperclip] Failed to link ACPX Gemini skill "${entry.key}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  return {
    identity: {
      mode: "gemini",
      skillSetKey,
      desiredSkillNames,
      selectedSkills: selectedSkills.map((entry) => entry.runtimeName).sort(),
      skillsHome,
    },
    commandNotes: selectedSkills.length > 0
      ? [`Prepared ${selectedSkills.length} ACPX Gemini skill(s) at ${skillsHome}.`]
      : [],
  };
}

function normalizeMode(config: Record<string, unknown>): "persistent" | "oneshot" {
  return asString(config.mode, DEFAULT_ACP_ENGINE_MODE) === "oneshot" ? "oneshot" : "persistent";
}

function normalizePermissionMode(config: Record<string, unknown>): "approve-all" | "approve-reads" | "deny-all" {
  const value = asString(config.permissionMode, DEFAULT_ACP_ENGINE_PERMISSION_MODE).trim();
  if (value === "approve-reads" || value === "deny-all") return value;
  if (value === "default") return DEFAULT_ACP_ENGINE_PERMISSION_MODE;
  return "approve-all";
}

function normalizeNonInteractivePermissions(config: Record<string, unknown>): "deny" | "fail" {
  return asString(config.nonInteractivePermissions, DEFAULT_ACP_ENGINE_NON_INTERACTIVE_PERMISSIONS) === "fail"
    ? "fail"
    : "deny";
}

/**
 * How long a pending tool call may go without any ACP update before the host
 * ends the turn; 0 disables the watchdog. `stalledToolTimeoutSec` in the
 * adapter config wins (0 or less disables it). Otherwise only Claude turns are
 * watched, with a bound kept above Claude's own tool bounds in `env`.
 */
export function resolveStalledToolTimeoutMs(
  config: Record<string, unknown>,
  env: Record<string, string>,
  acpxAgent: string,
): number {
  const configured = config.stalledToolTimeoutSec;
  if (typeof configured === "number" && Number.isFinite(configured)) {
    return configured > 0 ? Math.round(configured * 1000) : 0;
  }
  if (acpxAgent !== "claude") return 0;
  const toolBounds = [env.MCP_TOOL_TIMEOUT, env.BASH_MAX_TIMEOUT_MS]
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0);
  return Math.max(ACPX_STALLED_TOOL_TIMEOUT_MS, ...toolBounds.map((value) => value + ACPX_STALLED_TOOL_MARGIN_MS));
}

function normalizeRequestedThinkingEffort(config: Record<string, unknown>): string {
  return (
    asString(config.modelReasoningEffort, "") ||
    asString(config.reasoningEffort, "") ||
    asString(config.thinkingEffort, "") ||
    asString(config.effort, "")
  ).trim();
}

function buildCodexStartupConfig(input: {
  existingConfig: string | undefined;
  requestedModel: string;
  requestedThinkingEffort: string;
  fastMode: boolean;
  shellEnvironmentKeys?: string[];
}): { value: string | null; invalidExistingConfig: boolean } {
  const hasRuntimeConfig = Boolean(
    input.requestedModel || input.requestedThinkingEffort || input.fastMode || input.shellEnvironmentKeys,
  );
  if (!hasRuntimeConfig) return { value: null, invalidExistingConfig: false };

  let existing: Record<string, unknown> = {};
  let invalidExistingConfig = false;
  if (input.existingConfig) {
    try {
      existing = parseObject(JSON.parse(input.existingConfig));
    } catch {
      invalidExistingConfig = true;
      existing = {};
    }
  }

  return {
    value: JSON.stringify({
      ...existing,
      ...(input.requestedModel ? { model: input.requestedModel } : {}),
      ...(input.requestedThinkingEffort
        ? { model_reasoning_effort: input.requestedThinkingEffort }
        : {}),
      ...(input.fastMode
        ? {
            service_tier: "fast",
            features: {
              ...parseObject(existing.features),
              fast_mode: true,
            },
          }
        : {}),
      ...(input.shellEnvironmentKeys ? {
        features: { ...parseObject(existing.features), ...(input.fastMode ? { fast_mode: true } : {}), shell_snapshot: false },
        shell_environment_policy: { ...parseObject(existing.shell_environment_policy),
          inherit: "all", ignore_default_excludes: true, include_only: input.shellEnvironmentKeys },
      } : {}),
    }),
    invalidExistingConfig,
  };
}

function isCompatibleSession(
  params: Record<string, unknown>,
  runtime: Pick<AcpxPreparedRuntime, "fingerprint" | "sessionKey" | "cwd" | "mode" | "acpxAgent" | "remoteExecutionIdentity">,
): boolean {
  if (asString(params.configFingerprint, "") !== runtime.fingerprint) return false;
  if (asString(params.sessionKey, "") !== runtime.sessionKey) return false;
  if (asString(params.agent, "") !== runtime.acpxAgent) return false;
  if (asString(params.mode, "") !== runtime.mode) return false;
  const savedCwd = asString(params.cwd, "");
  if (!savedCwd || path.resolve(savedCwd) !== path.resolve(runtime.cwd)) return false;
  const savedRemote = parseObject(params.remoteExecution);
  return stableJson(savedRemote) === stableJson(runtime.remoteExecutionIdentity ?? {});
}

function buildSessionParams(input: {
  prepared: AcpxPreparedRuntime;
  handle: AcpRuntimeHandle;
}): Record<string, unknown> {
  const { prepared, handle } = input;
  return {
    sessionKey: prepared.sessionKey,
    runtimeSessionName: handle.runtimeSessionName,
    acpxRecordId: handle.acpxRecordId,
    acpSessionId: handle.backendSessionId,
    agentSessionId: handle.agentSessionId,
    agent: prepared.acpxAgent,
    cwd: prepared.cwd,
    mode: prepared.mode,
    stateDir: prepared.stateDir,
    configFingerprint: prepared.fingerprint,
    mcpFingerprint: shortHash(prepared.mcpIdentity),
    ...(prepared.requestedModel ? { model: prepared.requestedModel } : {}),
    ...(prepared.requestedThinkingEffort ? { thinkingEffort: prepared.requestedThinkingEffort } : {}),
    ...(prepared.fastMode ? { fastMode: true } : {}),
    skills: prepared.skillsIdentity,
    mcpServers: prepared.mcpIdentity,
    ...(prepared.workspaceId ? { workspaceId: prepared.workspaceId } : {}),
    ...(prepared.workspaceRepoUrl ? { repoUrl: prepared.workspaceRepoUrl } : {}),
    ...(prepared.workspaceRepoRef ? { repoRef: prepared.workspaceRepoRef } : {}),
    ...(prepared.remoteExecutionIdentity ? { remoteExecution: prepared.remoteExecutionIdentity } : {}),
  };
}

interface PaperclipClaudeSettingsResult {
  filePath: string;
  allow: string[];
  additionalDirectories: string[];
  defaultMode: string;
  overrodeDontAsk: boolean;
}

function uniqueSorted(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))].sort();
}

// The Claude Code SDK that `claude-agent-acp` runs uses
// `settingSources: ["user", "project", "local"]`. By writing a per-worktree
// `.claude/settings.local.json` we override the user's potentially-restrictive
// `~/.claude/settings.json` (e.g. `defaultMode: "dontAsk"`, which silently
// denies every non-allowlisted tool and never reaches `canUseTool`), and we
// widen the SDK's Read sandbox to include the Paperclip state dirs the agent
// needs to talk to its own control plane.
async function preparePaperclipClaudeSettings(input: {
  cwd: string;
  stateDir: string;
  agentHome: string;
  companyId: string;
  persist: boolean;
}): Promise<PaperclipClaudeSettingsResult> {
  const filePath = path.join(input.cwd, ".claude", "settings.local.json");
  const instanceRoot = defaultPaperclipInstanceDir();
  const companyRoot = path.join(instanceRoot, "companies", input.companyId);
  const paperclipAdditionalDirectories = uniqueSorted([
    input.stateDir,
    input.agentHome,
    companyRoot,
  ]);
  const paperclipAllow = uniqueSorted([
    "Bash(curl:*)",
    "Bash(env:*)",
    "Bash(env)",
    `Bash(${input.cwd}/scripts/paperclip-issue-update.sh:*)`,
    `Bash(${input.cwd}/scripts/paperclip:*)`,
  ]);

  let existing: Record<string, unknown> = {};
  const existingRaw = await fs.readFile(filePath, "utf8").catch(() => null);
  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
    } catch {
      // Malformed settings file — leave it alone in `existing` and our merge will replace it with a valid one.
    }
  }
  const existingPerms =
    existing.permissions && typeof existing.permissions === "object" && !Array.isArray(existing.permissions)
      ? (existing.permissions as Record<string, unknown>)
      : {};
  const existingAllow = Array.isArray(existingPerms.allow)
    ? (existingPerms.allow as unknown[]).filter((value): value is string => typeof value === "string")
    : [];
  const existingAdditionalDirectories = Array.isArray(existingPerms.additionalDirectories)
    ? (existingPerms.additionalDirectories as unknown[]).filter((value): value is string => typeof value === "string")
    : [];
  const mergedAllow = uniqueSorted([...existingAllow, ...paperclipAllow]);
  const mergedAdditionalDirectories = uniqueSorted([
    ...existingAdditionalDirectories,
    ...paperclipAdditionalDirectories,
  ]);
  const existingDefaultMode =
    typeof existingPerms.defaultMode === "string" ? (existingPerms.defaultMode as string) : "";
  const defaultMode =
    existingDefaultMode && existingDefaultMode !== "dontAsk" ? existingDefaultMode : "default";
  const overrodeDontAsk = existingDefaultMode === "dontAsk";

  const nextPermissions: Record<string, unknown> = {
    ...existingPerms,
    allow: mergedAllow,
    additionalDirectories: mergedAdditionalDirectories,
    defaultMode,
  };
  const next: Record<string, unknown> = { ...existing, permissions: nextPermissions };
  if (input.persist) await writeFileAtomically({
    target: filePath,
    contents: `${JSON.stringify(next, null, 2)}\n`,
    mode: 0o600,
  });
  return {
    filePath,
    allow: mergedAllow,
    additionalDirectories: mergedAdditionalDirectories,
    defaultMode,
    overrodeDontAsk,
  };
}

// Cross the CLI's staging seam for a runner-backed remote sandbox: ship the
// workspace (and, in PR 2, the per-adapter managed-home `assets`) into the
// sandbox and obtain the in-sandbox `workspaceRemoteDir` plus the non-null
// `runtimeRootDir`/`assetDirs` the bridges and the home remap consume. This is
// the shared-engine mirror of the CLI lanes (codex/claude/gemini
// `*-local/execute.ts`). PR 1 shipped the workspace + cwd only; PR 2 threads
// the home `assets` (built by the per-adapter `prepareRemoteManagedHome` seam,
// carrying the codex `provision`/`restore` auth seams) through `assets` here so
// `assetDirs.<key>` resolves to the seeded in-sandbox home. The returned
// `restoreWorkspace` fires the per-asset `restore` (codex copy-back) at
// teardown.
async function stageAcpRemoteRuntime(input: {
  runId: string;
  target: AdapterExecutionTarget;
  privateRuntime?: boolean;
  syncWorkspace?: boolean;
  adapterKey: string;
  workspaceLocalDir: string;
  // Pin the in-sandbox workspace dir so it provably equals the deterministic
  // `sessionCwd` the engine folded into the session fingerprint (PR 3).
  workspaceRemoteDir?: string;
  timeoutSec: number;
  assets?: AdapterManagedRuntimeAsset[];
  // Referenced (additional) projects to stage into the sandbox as plain,
  // read-only trees alongside the anchor workspace. Empty unless run prep
  // resolved referenced projects (gated upstream), so the anchor-only path is
  // unchanged.
  additionalSources?: SandboxAdditionalSource[];
  onLog: AdapterExecutionContext["onLog"];
  onRuntimeProgress: AdapterExecutionContext["onRuntimeProgress"];
  // Optional host span runner for the workspace tarball build. It rides down to
  // prepareSandboxManagedRuntime so the host pack time shows as one `pack` span.
  // The caller passes a runner that parents to the active `stage.sync` step, so
  // the `pack` span nests under `stage.sync`. The default is a no-op.
  runtimeSpan?: RuntimeSpanRunner;
}): Promise<PreparedAdapterExecutionTargetRuntime> {
  await input.onLog(
    "stdout",
    `[paperclip] Syncing ${input.syncWorkspace === false ? "runtime assets" : "workspace"} to ${describeAdapterExecutionTarget(input.target)}.\n`,
  );
  return await prepareAdapterExecutionTargetRuntime({
    privateRuntime: input.privateRuntime,
    retainRuntime: input.privateRuntime,
    syncWorkspace: input.syncWorkspace,
    runId: input.runId,
    target: input.target,
    adapterKey: input.adapterKey,
    timeoutSec: input.timeoutSec,
    workspaceLocalDir: input.workspaceLocalDir,
    ...(input.workspaceRemoteDir ? { workspaceRemoteDir: input.workspaceRemoteDir } : {}),
    ...(input.assets && input.assets.length > 0 ? { assets: input.assets } : {}),
    ...(input.additionalSources && input.additionalSources.length > 0
      ? { additionalSources: input.additionalSources }
      : {}),
    onProgress: (line) => input.onLog("stdout", line),
    onRuntimeProgress: input.onRuntimeProgress,
    runtimeSpan: input.runtimeSpan,
  });
}

// Dispose a freshly staged in-sandbox runtime after a managed-home seam threw. The
// seam shipped the workspace/home into the sandbox through `stage()` but threw
// before it could return its `disposeStaged`, so the engine removes the managed
// runtime root here — otherwise the abandoned in-sandbox managed home (with its
// staged credentials) leaks in a persistent sandbox. Fail-open: a cleanup miss on
// an already-failing run is logged and never re-thrown, so it cannot mask the seam
// error.
async function disposeFreshStagedRuntime(input: {
  runId: string;
  target: AdapterExecutionTarget;
  stagedRuntime: PreparedAdapterExecutionTargetRuntime;
  cwd: string;
  timeoutSec: number;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<void> {
  const runtimeRootDir = input.stagedRuntime.runtimeRootDir;
  if (!runtimeRootDir) return;
  try {
    await runAdapterExecutionTargetShellCommand(
      input.runId,
      input.target,
      `rm -rf ${shellQuote(runtimeRootDir)}`,
      {
        cwd: input.cwd,
        env: {},
        timeoutSec: Math.max(input.timeoutSec, 15),
        graceSec: 20,
        onLog: input.onLog,
      },
    );
  } catch (err) {
    await input.onLog(
      "stderr",
      `[paperclip] Failed to dispose the fresh staged runtime after a managed-home seam error: ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    );
  }
}

async function buildRuntime(input: {
  ctx: AdapterExecutionContext;
  onWorkspaceReuse?: (reused: boolean, compatible: boolean) => Promise<void>;
  engine: AcpxEngineSettings;
  deps: AcpxEngineExecutorOptions;
  // The run resource ledger. `executeAcpxEngine` creates the one ledger for the
  // attempt and passes it here, so the sandbox run site registers what it
  // acquires into that single ledger (one ledger until Phase 20 formalizes the
  // coordinator).
  ledger: AcquiredRunResources;
  // The staged-runtime idle bound, in milliseconds. The sandbox run site takes
  // it for its reuse store's idle policy.
  stagedIdleMs: number;
  // The injected tracer, the root-span parent-context token, and the
  // context-builder. Merged into every startup-step option set, so each
  // boundary span parents to the one root span (`sandbox.startup`) that the
  // executor opens, and each step publishes its own child context for an inner
  // exec span to parent to.
  spanParent: Pick<StartupStepMeasureOptions, "tracer" | "parentContext" | "contextWithSpan">;
  // Return the current-run parent-context token. `buildRuntime` threads it into
  // the two remote bridge factories, so a run-time exec from a bridge parents to
  // the live run span (`agent.turn` during the turn, `task.run` otherwise). The
  // run closure passes the run-scoped getter here; when it is absent, each
  // bridge site keeps its earlier unparented run-time behavior.
  getRuntimeParentContext?: () => StartupSpanContext | undefined;
  // Wrap each unit of bridge run-time work in its own named span.
  // `buildRuntime` threads it into the two remote bridge factories, so the
  // socket handler, the poll loop, and the callback worker each open a wrapper
  // span per unit of work. The run closure passes the run-scoped runner here;
  // when it is absent, each bridge site opens no wrapper span.
  runtimeSpan?: RuntimeSpanRunner;
  // Wrap the host workspace tarball build in one `pack` span. Unlike
  // `runtimeSpan`, this runner parents each span to the active startup step, so
  // the `pack` span nests under the `stage.sync` step that runs the staging
  // seam. `buildRuntime` threads it into the staging seam. When it is absent, the
  // staging seam opens no `pack` span.
  stageRuntimeSpan?: RuntimeSpanRunner;
}): Promise<AcpxPreparedRuntime> {
  const { runId, agent, config, context, authToken } = input.ctx;
  // Injectable monotonic clock for per-step startup timing. Hoisted above the
  // first instrumented boundary (step 1 `workspace.resolve`, below) so every
  // `measureStartupStep` call in this function shares one deterministic clock.
  const nowMs = input.deps.now ?? (() => Date.now());
  const workspaceContext = parseObject(context.paperclipWorkspace);
  const secretsContext = parseObject(context.paperclipSecrets);
  const secretManifest = Array.isArray(secretsContext.manifest) ? secretsContext.manifest : [];
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceStrategy = asString(workspaceContext.strategy, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const workspaceBranch = asString(workspaceContext.branchName, "");
  const workspaceWorktreePath = asString(workspaceContext.worktreePath, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  // Referenced (additional) projects to stage into the sandbox alongside the
  // anchor workspace, read from the workspace realization record. The list is
  // empty unless run prep resolved referenced projects — gated upstream by the
  // multi-project workspace-sync kill-switch — so the anchor-only path is
  // unchanged.
  const realizationContext = parseObject(workspaceContext.realization);
  const additionalSourceRecords = (
    Array.isArray(realizationContext.additional) ? realizationContext.additional : []
  ).map((entry) => parseObject(entry));
  const additionalSourceCandidates = additionalSourceRecords
    .map((entry) => ({
      localPath: asString(entry.path, ""),
      projectId: asString(entry.projectId, ""),
      projectWorkspaceId: asString(entry.projectWorkspaceId, ""),
      repoUrl: asString(entry.repoUrl, ""),
      repoRef: asString(entry.repoRef, ""),
    }))
    .filter((entry) => entry.localPath.length > 0 && entry.projectId.length > 0);
  // Resolve each referenced project's Git-ignored paths ONCE, here, before any
  // staging site runs. The sandbox lane, the SSH lane, and the content signature
  // below all consume this SAME resolution per project, so they can never apply
  // a different exclusion set to the same project. See
  // `resolveReferencedSourceIgnore` for the fail-closed rules.
  const additionalSourcesWithIgnore = await Promise.all(
    additionalSourceCandidates.map(async (entry) => ({
      ...entry,
      ignoreResolution: await resolveReferencedSourceIgnore(entry.localPath),
    })),
  );
  const additionalSources: SandboxAdditionalSource[] = additionalSourcesWithIgnore.map((entry) => ({
    localPath: entry.localPath,
    projectId: entry.projectId,
    ignoreResolution: entry.ignoreResolution,
  }));
  // Stable identity of the referenced-project set for the session fingerprint.
  // The staged-runtime cache reuses already-staged referenced-project trees on a
  // compatible resume, so the fingerprint must change when the set OR a project's
  // pinned checkout changes. Without this, a resume reuses a stale staged tree.
  // Fold in each project's id, host path, workspace id, and pinned ref; sort by
  // projectId so the identity depends on the set, not the record order.
  const additionalSourcesIdentityBase = additionalSourcesWithIgnore
    .map((entry) => ({
      projectId: entry.projectId,
      localPath: entry.localPath,
      projectWorkspaceId: entry.projectWorkspaceId,
      repoUrl: entry.repoUrl,
      repoRef: entry.repoRef,
      ignoreResolution: entry.ignoreResolution,
    }))
    .sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));
  // Metadata alone does not change on a content-only checkout change (same host
  // path and pinned ref, new file bytes). Fold in each tree's content signature so
  // a file add, remove, or edit busts the fingerprint and the resume re-stages.
  // The signature reads the same `ignoreResolution` the staging sites above use,
  // so it never disagrees with what was actually shipped.
  const additionalSourcesIdentity = await Promise.all(
    additionalSourcesIdentityBase.map(async ({ ignoreResolution, ...entry }) => ({
      ...entry,
      contentSignature: await referencedSourceContentSignature(entry.localPath, ignoreResolution),
    })),
  );
  // Referenced-project workspace hints exposed to the agent through PAPERCLIP_WORKSPACES_JSON. The
  // list joins the anchor project's alternative workspaces with the referenced (mentioned) projects.
  // On the confined sandbox lane the run repoints each referenced hint at its staged directory after
  // staging below. Empty unless run prep resolved referenced projects or alternative workspaces.
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: input.ctx.executionTarget,
    legacyRemoteExecution: input.ctx.executionTransport?.remoteExecution,
  });
  const sshWorkspaceInPlace = executionTarget?.kind === "remote" &&
    executionTarget.transport === "ssh" && executionTarget.workspaceRealization?.mode === "in_place";
  const remoteExecutionIdentity = adapterExecutionTargetSessionIdentity(executionTarget);
  const effectiveExecutionCwd =
    remoteExecutionIdentity && typeof remoteExecutionIdentity.remoteCwd === "string"
      ? remoteExecutionIdentity.remoteCwd
      : cwd;
  const executionTargetIsRemote = remoteExecutionIdentity !== null;
  // Merge the injected tracer + root parent-context into every step option set,
  // so each boundary span parents to the root span. With no injected trace
  // context both fields are no-ops and the span path stays inert.
  const stepMetrics: StartupStepMeasureOptions = {
    ...input.spanParent,
  };
  // The two bridge-start steps intentionally overlap. A shared `batch` tag marks
  // the two spans as one parallel batch, and `criticalPath: false` keeps their
  // inner exec spans off the critical path (their wall time overlaps).
  const concurrentBridgeStepMetrics: StartupStepMeasureOptions = {
    ...input.spanParent,
    batch: STARTUP_BRIDGE_BATCH,
    criticalPath: false,
  };
  const shapedWorkspaceEnv = shapePaperclipWorkspaceEnvForExecution({
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceWorktreePath,
    executionTargetIsRemote,
    executionCwd: effectiveExecutionCwd,
  });
  // Step 1 — workspace.resolve: the workspace resolution/fallback chain closes
  // here on the awaited directory materialization.
  await measureStartupStep(input.ctx, nowMs, "workspace.resolve", () =>
    ensureAdapterExecutionTargetLocalWorkspace(executionTarget, cwd),
    stepMetrics,
  );

  const acpxAgent = normalizeAgent(config);
  // Run summaries always fail closed to the final output segment so internal
  // thought text and intermediate narration cannot become issue comments.
  const coalescePlaceholderToolUpdates = config.coalescePlaceholderToolUpdates === true;
  const mode = normalizeMode(config);
  const permissionMode = normalizePermissionMode(config);
  const nonInteractivePermissions = normalizeNonInteractivePermissions(config);
  const requestedModel = asString(config.model, "").trim();
  const requestedThinkingEffort = normalizeRequestedThinkingEffort(config);
  const fastMode = acpxAgent === "codex" && config.fastMode === true;
  const runtimeMcpServers = input.ctx.runtimeMcp?.getServers() ?? [];
  const mcpIdentity = runtimeMcpServers.map(({ name, url, connectionId }) => ({
    name,
    url,
    connectionId,
  }));
  const mcpServers: NonNullable<AcpRuntimeOptions["mcpServers"]> = runtimeMcpServers.map((server) => ({
    type: "http",
    name: server.name,
    url: server.url,
    headers: [{ name: "Authorization", value: `Bearer ${server.token}` }],
  }));
  // Resolve the wall-clock timeout through the shared execution-target
  // resolver so sandbox-backed runs pick up the 4h backstop default while
  // local/SSH runs keep the historical "0 = no adapter timeout" behavior.
  const timeoutResolution = resolveAdapterExecutionTargetTimeout(
    executionTarget,
    asNumber(config.timeoutSec, DEFAULT_ACP_ENGINE_TIMEOUT_SEC),
  );
  const timeoutSec = timeoutResolution.timeoutSec;
  const stateDir = path.resolve(asString(config.stateDir, "") || defaultStateDir(agent.companyId, agent.id));
  await fs.mkdir(stateDir, { recursive: true });
  const hostSpawnCwd = sshWorkspaceInPlace ? stateDir : cwd;

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = { ...buildPaperclipEnv(agent, input.ctx.agentIdentity), PAPERCLIP_RUN_ID: runId };
  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim()) ||
    "";
  const wakeReason = typeof context.wakeReason === "string" ? context.wakeReason.trim() : "";
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim()) ||
    "";
  const approvalId = typeof context.approvalId === "string" ? context.approvalId.trim() : "";
  const approvalStatus = typeof context.approvalStatus === "string" ? context.approvalStatus.trim() : "";
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  applyPaperclipWorkspaceEnv(env, {
    workspaceCwd: shapedWorkspaceEnv.workspaceCwd,
    workspaceSource,
    workspaceStrategy,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceBranch,
    workspaceWorktreePath: shapedWorkspaceEnv.workspaceWorktreePath,
    agentHome,
  });
  const shapedEnvConfig = rewriteWorkspaceCwdEnvVarsForExecution({
    env: envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    executionCwd: shapedWorkspaceEnv.workspaceCwd,
    executionTargetIsRemote,
  });
  // Resolved adapter env (plain + server-resolved secret_ref values) that we
  // forward to the spawned agent process. Captured so a stable hash of it can be
  // folded into the session fingerprint below — a change here must invalidate a
  // warm/resumable session so the next launch picks up the latest env. Only
  // user/adapter-configured env flows through this loop; per-wake PAPERCLIP_*
  // runtime vars (PAPERCLIP_RUN_ID, wake/approval ids, ...) were assigned to
  // `env` above and are never present in shapedEnvConfig, so they inherently
  // stay out of the hash and don't reset the session every heartbeat.
  const resolvedAdapterEnv: Record<string, string> = {};
  const scratch = parseObject(context.paperclipScratch);
  const scratchKeys = scratch.type === "heartbeat_run" && typeof scratch.dir === "string"
    ? new Set(["PAPERCLIP_RUN_SCRATCH_DIR", "PAPERCLIP_TASK_SCRATCH_DIR", "PAPERCLIP_SCRATCH_DIR", "PAPERCLIP_TMPDIR",
      ...(Array.isArray(scratch.tempKeysApplied) ? scratch.tempKeysApplied.filter((key): key is string =>
        typeof key === "string" && ["TMPDIR", "TEMP", "TMP"].includes(key)) : [])])
    : new Set<string>();
  for (const [key, value] of Object.entries(shapedEnvConfig)) {
    if (typeof value !== "string") continue;
    // Runtime PAPERCLIP_* always wins over config: skip a PAPERCLIP_* key that
    // Paperclip has already assigned this run. PAPERCLIP_API_KEY is never
    // accepted from config — the harness-minted run token is the only source.
    // A PAPERCLIP_* key Paperclip did NOT set is stable per-run config, so it
    // applies and feeds the fingerprint hash below.
    if (isForbiddenConfigEnvKey(key)) continue;
    if (isPaperclipRuntimeEnvKey(key) && key in env) continue;
    env[key] = value;
    // The server rotates run-owned scratch paths on every wake. Still forward
    // them, but only hash actual adapter settings. User-supplied temp overrides
    // are absent from tempKeysApplied and keep their compatibility protection.
    if (!scratchKeys.has(key) || value !== scratch.dir) resolvedAdapterEnv[key] = value;
  }
  if (acpxAgent === "claude" && isOpenRouterUrl(env.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL)) {
    env.ANTHROPIC_CUSTOM_HEADERS = openRouterClaudeHeaders(env.ANTHROPIC_CUSTOM_HEADERS ?? process.env.ANTHROPIC_CUSTOM_HEADERS);
    resolvedAdapterEnv.ANTHROPIC_CUSTOM_HEADERS = env.ANTHROPIC_CUSTOM_HEADERS;
  }
  if (authToken) env.PAPERCLIP_API_KEY = authToken;
  if (input.ctx.observability) {
    applyObservabilityEnvironment(env, input.ctx.observability);
  }
  // For the claude agent, set model via ANTHROPIC_MODEL at startup rather than
  // via session/set_config_option — the ACP server's set_config_option handler
  // validates the value against its internal available-models list and rejects
  // bare model IDs (e.g. "claude-opus-4-7") that don't exactly match a model
  // entry in some versions. ANTHROPIC_MODEL is read during initialization, so
  // it reliably sets the model before any turns are run.
  if (requestedModel && acpxAgent === "claude" && !env.ANTHROPIC_MODEL) {
    env.ANTHROPIC_MODEL = requestedModel;
  }
  // ACP `mcpServers` entries carry no per-server timeout, so bound Claude's
  // MCP tool calls through its env setting instead.
  if (acpxAgent === "claude" && mcpServers.length > 0 && !env.MCP_TOOL_TIMEOUT) {
    env.MCP_TOOL_TIMEOUT = String(ACPX_CLAUDE_MCP_TOOL_TIMEOUT_MS);
  }
  // Gemini CLI reads GEMINI_MODEL when creating each ACP session. Its ACP
  // implementation supports set_model, but not set_config_option; configure
  // the selected model before startup without changing the transport.
  if (requestedModel && acpxAgent === "gemini") {
    env.GEMINI_MODEL = requestedModel;
  }
  if (acpxAgent === "codex") {
    const shellEnvironmentKeys = codexShellEnvironmentKeys(env, resolvedAdapterEnv, Boolean(input.ctx.agentIdentity));
    const codexStartupConfig = buildCodexStartupConfig({
      existingConfig: env.CODEX_CONFIG,
      shellEnvironmentKeys,
      requestedModel,
      requestedThinkingEffort,
      fastMode,
    });
    if (codexStartupConfig.invalidExistingConfig) {
      await input.ctx.onLog(
        "stderr",
        "[paperclip] Ignoring invalid user CODEX_CONFIG while applying runtime Codex settings; expected a JSON object.\n",
      );
    }
    if (codexStartupConfig.value) env.CODEX_CONFIG = codexStartupConfig.value;
  }

  let skillPromptInstructions = "";
  let skillsIdentity: Record<string, unknown> = { mode: "unsupported" };
  const skillCommandNotes: string[] = [];
  // The host directory a remote run stages as the `skills` asset. The engine
  // uses it to rewrite `skillPromptInstructions` and `skillsIdentity` onto
  // the in-sandbox copy, once `stagedRuntime` is known (see the rewrite
  // below, after `placeWorkspace` returns). This field is `null` for every
  // non-Claude agent, and for a Claude run with no skill selected.
  let claudeSkillsBundleDir: string | null = null;
  let paperclipClaudeSettings: PaperclipClaudeSettingsResult | null = null;
  let codexSessionRetention: CodexSessionRetentionContext | null = null;
  if (acpxAgent === "claude") {
    const preparedSkills = await prepareClaudeSkillRuntime({
      stateDir,
      config,
      moduleDir: input.engine.moduleDir,
      onLog: input.ctx.onLog,
    });
    skillPromptInstructions = preparedSkills.promptInstructions;
    skillsIdentity = preparedSkills.identity;
    skillCommandNotes.push(...preparedSkills.commandNotes);
    claudeSkillsBundleDir = preparedSkills.bundleDir;
    paperclipClaudeSettings = await preparePaperclipClaudeSettings({
      cwd,
      stateDir,
      // A run's writable AGENT_HOME moves, but the existing permission root
      // must not invalidate its resumable conversation. Run copies are covered
      // by the company root already granted in these settings; the process env
      // still receives this run's actual AGENT_HOME.
      agentHome: asString(workspaceContext.agentHomeForPermissions, agentHome),
      companyId: agent.companyId,
      persist: !sshWorkspaceInPlace,
    });
    if (!sshWorkspaceInPlace) skillCommandNotes.push(
      `Wrote Paperclip-managed Claude settings to ${paperclipClaudeSettings.filePath} (defaultMode=${paperclipClaudeSettings.defaultMode}${
        paperclipClaudeSettings.overrodeDontAsk ? "; overrode user dontAsk" : ""
      }, +${paperclipClaudeSettings.additionalDirectories.length} read root(s), +${paperclipClaudeSettings.allow.length} allow rule(s)).`,
    );
  } else if (acpxAgent === "codex") {
    // Step 2 — codex-home.seed: the codex managed-home + skills preparation.
    // The nested skills.reconcile boundary (step 3) is timed inside via the
    // threaded onEvent/now seam.
    const preparedSkills = await measureStartupStep(input.ctx, nowMs, "codex-home.seed", () =>
      prepareCodexSkillRuntime({
        companyId: agent.companyId,
        agentId: agent.id,
        config,
        env,
        adapterType: input.engine.adapterType,
        observability: input.ctx.observability,
        moduleDir: input.engine.moduleDir,
        runId,
        stateDir,
        onLog: input.ctx.onLog,
        onEvent: input.ctx.onEvent,
        now: nowMs,
        stepMetrics,
      }),
      stepMetrics,
    );
    skillsIdentity = preparedSkills.identity;
    skillCommandNotes.push(...preparedSkills.commandNotes);
    codexSessionRetention = preparedSkills.retention;
  } else if (acpxAgent === "gemini") {
    const preparedSkills = await prepareGeminiSkillRuntime({
      config,
      moduleDir: input.engine.moduleDir,
      onLog: input.ctx.onLog,
    });
    skillsIdentity = preparedSkills.identity;
    skillCommandNotes.push(...preparedSkills.commandNotes);
  } else {
    // A minimal, separate Grok seam: only the company-scoped `GROK_HOME`
    // binding, so a Grok run authenticates from the credential a completed
    // device login wrote. This never touches `prepareCodexSkillRuntime` above
    // — that function stays Codex-only — and every other custom ACPX agent
    // (for example `kimi`) falls through this branch unaffected.
    if (acpxAgent === "grok" && !config.managedAiConnection) {
      env.GROK_HOME = resolveManagedGrokHomeDir(agent.companyId);
    }
    const desired = resolveLegacyPaperclipDesiredSkillNames(
      config,
      await readPaperclipRuntimeSkillEntries(config, input.engine.moduleDir),
    );
    skillsIdentity = { mode: "custom_unsupported", desiredSkillNames: desired };
    if (desired.length > 0) {
      skillCommandNotes.push("Selected Paperclip skills are tracked only; ACPX custom commands do not expose a runtime skill contract yet.");
    }
  }

  const configuredCommand = asString(config.agentCommand, "").trim();
  const builtInCommand = await resolveBuiltInAgentCommand({
    agent: acpxAgent,
    packageRootDir: input.engine.packageRootDir,
    executionTargetIsRemote,
  });
  let agentCommand = configuredCommand || builtInCommand?.command || null;
  let agentCommandShell = configuredCommand || builtInCommand?.shellCommand || "";
  const useRemoteProcessSession =
    executionTarget?.kind === "remote" &&
    (executionTarget.transport === "sandbox" ? Boolean(executionTarget.runner) : executionTarget.spec.useHostAuth === false && Boolean(config.managedAiConnection)) &&
    Boolean(agentCommandShell);
  if (acpxAgent === "gemini" && agentCommandShell) {
    const normalized = await normalizeGeminiAcpCommandShell(
      agentCommandShell,
      resolveRuntimeEnv(env, acpxAgent, {
        inheritHostEnvironment: !useRemoteProcessSession,
      }),
    );
    if (normalized !== agentCommandShell) {
      agentCommandShell = normalized;
      agentCommand = normalized;
    }
  }
  const childStderrDir = path.join(stateDir, "run-stderr");
  const childStderrLogPath = agentCommand ? path.join(childStderrDir, `${runId}.log`) : null;
  // Stream the agent output through the persistent session log stream instead of
  // the host output-file poll. The decision comes from the effective capability
  // snapshot alone: the provider must declare and verify incremental session
  // output. `incrementalSessionOutput` is an opt-in capability, so a generic
  // one-shot provider that keeps persistent process sessions and runs independent
  // control commands, yet never emits incremental session output, keeps the poll
  // path. The snapshot resolves this key false when it is absent, undeclared, or
  // capability resolution failed, so this fails closed to the poll path.
  const streamAgentSessionOutput =
    executionTarget?.kind === "remote" &&
    executionTarget.transport === "sandbox" &&
    executionTarget.effectiveCapabilities?.incrementalSessionOutput === true;
  // The ACP `session/new` cwd and every cwd-keyed session-state site
  // (fingerprint, compat, persist, ensureSession, error) bind to THIS single
  // value so a warm/resumable session created with the in-sandbox cwd is reused
  // — not invalidated — on the next run. Remote runner-backed → the in-sandbox
  // workspace dir; local and the runner-less fallback → the HOST cwd.
  // Local Gemini resolves tool paths through realpath. Give its ACP filesystem
  // client the same canonical root so workspace aliases stay within that root.
  //
  // PR 3: the staging transport derives the in-sandbox workspace dir
  // deterministically from the target's `remoteCwd` (it is exactly `remoteCwd`
  // for the sandbox transport), so we resolve `sessionCwd` — and therefore the
  // session fingerprint / cache key — BEFORE staging. That lets a compatible
  // resume decide to reuse an already-staged runtime instead of re-shipping the
  // workspace / re-seeding the managed home. The stage call below pins its
  // `workspaceRemoteDir` to this same value, so the staged cwd can never
  // diverge from the cwd that fed the fingerprint.
  let sessionCwd =
    useRemoteProcessSession && executionTarget?.kind === "remote"
      ? executionTarget.remoteCwd
      : acpxAgent === "gemini" && !executionTargetIsRemote
        ? await fs.realpath(cwd)
        : cwd;
  // The 17 fields the session fingerprint hashes. Company, agent, and task
  // identifiers are NOT here; they scope the outer session key only (see
  // `keyIdentity`). The fingerprint builder accepts only this identity.
  let fingerprintIdentity: SessionFingerprintIdentity = {
    ...(input.ctx.agentIdentity ? { agentIdentityKeyId: input.ctx.agentIdentity.keyId } : {}),
    acpxAgent,
    agentCommand: agentCommand ?? acpxAgent,
    cwd: path.resolve(sessionCwd),
    mode,
    permissionMode,
    nonInteractivePermissions,
    requestedModel,
    requestedThinkingEffort,
    fastMode,
    remoteExecutionIdentity,
    // Referenced-project set + pinned-checkout identity. A change here (a project
    // added, removed, or re-pinned) invalidates a warm/resumable session so the
    // next launch stages the current referenced-project trees instead of reusing
    // a stale staged tree.
    additionalSourcesIdentity: additionalSourcesIdentity as unknown as Record<string, unknown>,
    skillsIdentity,
    skillPromptInstructions,
    paperclipClaudeSettings: paperclipClaudeSettings
      ? {
          allow: paperclipClaudeSettings.allow,
          additionalDirectories: paperclipClaudeSettings.additionalDirectories,
          defaultMode: paperclipClaudeSettings.defaultMode,
        }
      : null,
    // Qualified built-in ACP harnesses reconnect to the supplied MCP servers
    // on session/load. Keep their conversation identity independent of tools.
    mcpServers: ["claude", "codex", "grok", "gemini", "kimi"].includes(acpxAgent) ? [] : mcpIdentity,
    secretManifestHash: shortHash(secretManifest),
    // Fold the resolved adapter env (all applied user-configured values —
    // plain, secret_ref, and stable PAPERCLIP_* config such as an explicit
    // PAPERCLIP_API_KEY) into the fingerprint so a change to any forwarded value
    // invalidates a warm handle / resumable session and forces a fresh launch
    // that sources the latest env. secretManifestHash alone misses plain-value
    // edits and same-version secret rotations. Per-wake runtime vars never enter
    // resolvedAdapterEnv, so they don't churn the fingerprint every heartbeat.
    // Managed SSH identity uses the selected account's stable session identity;
    // temporary credential homes and token refreshes affect only the launch env.
    adapterEnvHash: shortHash(
      useRemoteProcessSession && executionTarget?.kind === "remote" && executionTarget.transport === "ssh"
        ? managedAiSessionFingerprintConfig(
          { env: resolvedAdapterEnv, managedAiConnection: config.managedAiConnection },
          asString(resolvedAdapterEnv.HOME, "") || undefined,
        )
        : resolvedAdapterEnv,
    ),
  };
  if (useRemoteProcessSession && executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && config.managedAiConnection && env.HOME) {
    const managedHome = path.resolve(env.HOME);
    const skills = Object.fromEntries(Object.entries(skillsIdentity).map(([key, value]) => [key,
      typeof value === "string" && path.isAbsolute(value) && (value === managedHome || value.startsWith(managedHome + path.sep))
        ? path.join("<managed-ai-home>", path.relative(managedHome, value)) : value,
    ]));
    fingerprintIdentity = { ...fingerprintIdentity, skillsIdentity: skills };
  }
  const taskKey = asString(input.ctx.runtime.taskKey, "") || wakeTaskId || workspaceId || "default";
  const sshWorkspaceRunId = useRemoteProcessSession && executionTarget?.kind === "remote" && executionTarget.transport === "ssh"
    ? shortHash({ companyId: agent.companyId, agentId: agent.id, taskKey, fingerprintIdentity })
    : null;
  if (sshWorkspaceRunId && executionTarget?.kind === "remote" && executionTarget.workspaceRealization?.mode !== "in_place") {
    sessionCwd = path.posix.join(executionTarget.remoteCwd, ".paperclip-runtime", "runs", sshWorkspaceRunId, "workspace");
    fingerprintIdentity = { ...fingerprintIdentity, cwd: sessionCwd };
  }
  const fingerprint = buildSessionFingerprint(fingerprintIdentity);
  // Company, agent, and task identity for the outer session key. These parts
  // stay out of the fingerprint hash.
  const keyIdentity: SessionKeyIdentity = {
    companyId: agent.companyId,
    agentId: agent.id,
    taskKey,
  };
  const sessionKey = buildSessionKey(keyIdentity, fingerprint);

  // Ship the workspace into the sandbox and capture `{ workspaceRemoteDir,
  // runtimeRootDir, assetDirs, restoreWorkspace }`. Done once here, before the
  // bridges, so both bridges receive the real (non-null) `runtimeRootDir`.
  //
  // PR 2: on the remote lane, delegate staging to the per-adapter
  // `prepareRemoteManagedHome` seam when the adapter supplies one. The seam
  // ships the adapter's managed home as an `assets` entry (through the `stage`
  // callback = `stageAcpRemoteRuntime`), repoints the home env var (`env`) onto
  // the in-sandbox `assetDirs.*` path, and returns a `teardown` (per-run codex
  // auth copy-back via `restoreWorkspace()`) plus a `disposeStaged` (one-time
  // staged-temp cleanup). Without a seam (custom agents / shared-engine tests)
  // the engine stages the workspace with no home asset — identical to PR-1.
  //
  // PR 3 (stage once per session): a COMPATIBLE resume whose fingerprint matches
  // this exact `sessionKey` reuses the already-staged in-sandbox runtime — no
  // workspace re-ship, no home re-seed — while an incompatible fingerprint (a
  // different key) misses the cache and stages fresh. The `sessionKey`
  // (`companyId:agentId:taskKey:fingerprint`) is the single scoping key, so one
  // session can never read another session's staged credentials. The cache is
  // populated by the executor only after a clean turn and dropped on
  // failure/cancel/timeout, so it always holds a known-good staged runtime.
  //
  // Two guards close the concurrency / cross-session windows Greptile flagged:
  //   * Compatibility gate: reuse only when the supplied session params actually
  //     resume THIS staged session (the same `isCompatibleSession` predicate the
  //     warm-handle path uses). A fresh invocation with missing/cleared
  //     `sessionParams` starts a new ACP session via `session/new`, so it must
  //     NOT inherit the prior session's staged home/credentials — it stages
  //     fresh even when company/agent/task/fingerprint (and hence sessionKey)
  //     collide.
  //   * Per-key staging lock: the stage-or-reuse decision runs under a
  //     `sessionKey` mutex so two overlapping runs of the same session can never
  //     ship into the same remote workspace at once (the loser waits, then
  //     re-checks the cache before deciding).
  const stagedRuntimes = input.deps.stagedRuntimes ?? defaultStagedRuntimes;
  const stagingLocks = input.deps.stagingLocks ?? defaultStagingLocks;
  const previousParams = parseObject(input.ctx.runtime.sessionParams);
  const isCompatibleResume = isCompatibleSession(previousParams, {
    fingerprint,
    sessionKey,
    cwd: sessionCwd,
    mode,
    acpxAgent,
    remoteExecutionIdentity,
  });
  let stagedRuntime: PreparedAdapterExecutionTargetRuntime | null = null;
  let remoteManagedHomeTeardown: (() => Promise<WorkspaceRestoreOutcome>) | null = null;
  let remoteStagingDispose: (() => Promise<void>) | null = null;
  let remoteStagingOwner: Pick<StagedRuntimeCacheEntry, "teardown" | "dispose" | "rebindRun"> | undefined;
  let remoteStagingEnvDelta: Record<string, string> | null = null;
  let sessionStagingLeaseRelease: (() => void) | null = null;
  // The sandbox run site owns the sandbox lane's staging, the per-session
  // staging lease, both host-side bridges, the launch-environment contribution,
  // and sync-back. `buildRuntime` injects the leaf primitives (the workspace
  // stage call, the managed-home seam, the two bridge starts, the step timers,
  // and the launch-env finalizer) and reads the site's results back onto the
  // prepared-runtime fields, so the existing settlement path stays unchanged.
  let sandboxSite: SandboxRunSite | null = null;
  if (useRemoteProcessSession && executionTarget?.kind === "remote") {
    const remoteTarget = executionTarget;
    sandboxSite = createSandboxRunSite({
      ledger: input.ledger,
      stagedRuntimes,
      stagingLocks,
      now: nowMs,
      idleMs: input.stagedIdleMs,
      sessionCwd,
      spawnCwd: hostSpawnCwd,
      target: remoteTarget,
      env,
      managedHomeRunBinding: { env: { ...env }, onLog: input.ctx.onLog },
      isCompatibleResume,
      observabilityCompatibilityKey: input.ctx.observability?.compatibilityKey,
      stage: async (assets) => {
        const staged = await stageAcpRemoteRuntime({
          runId: sshWorkspaceRunId ?? runId,
          privateRuntime: remoteTarget.transport === "ssh",
          syncWorkspace: remoteTarget.transport === "ssh" ? remoteTarget.workspaceRealization?.mode !== "in_place" : undefined,
          target: remoteTarget,
          adapterKey: input.engine.adapterType,
          workspaceLocalDir: cwd,
          workspaceRemoteDir: remoteTarget.transport === "ssh" ? remoteTarget.remoteCwd : sessionCwd,
          timeoutSec,
          assets,
          additionalSources,
          onLog: input.ctx.onLog,
          onRuntimeProgress: input.ctx.onRuntimeProgress,
          runtimeSpan: input.stageRuntimeSpan,
        });
        if (remoteTarget.transport === "ssh" && config.managedAiConnection && staged.runtimeRootDir) Object.assign(env, managedRemoteHomeEnvironment(staged.runtimeRootDir));
        return staged;
      },
      seedManagedHome: input.deps.prepareRemoteManagedHome || remoteTarget.transport === "ssh"
        ? async (stage) => {
            const seeded: AcpxRemoteManagedHomeResult = input.deps.prepareRemoteManagedHome ? await input.deps.prepareRemoteManagedHome({
              acpxAgent,
              companyId: agent.companyId,
              runId,
              config,
              executionTarget: remoteTarget,
              workspaceLocalDir: cwd,
              timeoutSec,
              env,
              onLog: input.ctx.onLog,
              onRuntimeProgress: input.ctx.onRuntimeProgress,
              skillsBundleDir: claudeSkillsBundleDir,
              stage,
            }) : { stagedRuntime: await stage([]) };
            return {
              stagedRuntime: seeded.stagedRuntime,
              rebindRun: seeded.rebindRun,
              teardown: seeded.teardown ?? (remoteTarget.transport === "ssh" ? createWorkspaceRestoreTeardown({
                stagedRuntime: seeded.stagedRuntime, onLog: input.ctx.onLog,
                startMessage: "[paperclip] Restoring SSH workspace and managed credentials.\n",
                failurePrefix: "[paperclip] SSH workspace restore failed",
              }) : null),
              dispose: remoteTarget.transport === "ssh" ? async () => {
                try { await seeded.disposeStaged?.(); }
                finally { await seeded.stagedRuntime.disposeRuntime?.(); }
              } : seeded.disposeStaged ?? null,
            };
          }
        : undefined,
      disposeFreshStagedRuntime: (freshStagedRuntime) =>
        disposeFreshStagedRuntime({
          runId,
          target: remoteTarget,
          stagedRuntime: freshStagedRuntime,
          cwd: sessionCwd,
          timeoutSec,
          onLog: input.ctx.onLog,
        }),
      measureStageStep: (run) => measureStartupStep(input.ctx, nowMs, "stage.sync", run, stepMetrics),
      publishStagedProjectHints: (stagedProjectDirs) => {
        const shapedHints = shapePaperclipWorkspaceEnvForExecution({
          workspaceCwd: effectiveWorkspaceCwd,
          workspaceWorktreePath,
          workspaceHints,
          executionTargetIsRemote,
          executionCwd: effectiveExecutionCwd,
          stagedProjectDirs,
        }).workspaceHints;
        if (shapedHints.length > 0) {
          env.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(shapedHints);
        }
      },
      onReuseLog: () =>
        input.ctx.onLog(
          "stdout",
          "[paperclip] Reusing the staged in-sandbox runtime for this resumed session (no workspace re-ship / managed-home re-seed).\n",
        ),
      startPaperclipBridge: (runtimeRootDir) =>
        startAdapterExecutionTargetPaperclipBridge({
          runId,
          target: remoteTarget.transport === "sandbox" ? { ...remoteTarget, streamRunLogs: false } : remoteTarget,
          runtimeRootDir,
          adapterKey: input.engine.adapterType,
          timeoutSec,
          hostApiToken: env.PAPERCLIP_API_KEY,
          enableSandboxDuplexBridge: adapterExecutionTargetEnablesSandboxDuplexBridge(remoteTarget),
          duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(remoteTarget),
          onLog: input.ctx.onLog,
          getRuntimeParentContext: input.getRuntimeParentContext,
          runtimeSpan: input.runtimeSpan,
        }),
      startProcessSessionBridge: ({ runtimeRootDir, launchEnv }) =>
        startAdapterExecutionTargetProcessSessionBridge({
          runId,
          target: remoteTarget,
          runtimeRootDir,
          adapterKey: input.engine.adapterType,
          command: "sh",
          args: [remoteTarget.transport === "ssh" ? "-c" : "-lc", `exec ${agentCommandShell}`],
          cwd: sessionCwd,
          env: launchEnv,
          timeoutSec,
          onLog: input.ctx.onLog,
          getRuntimeParentContext: input.getRuntimeParentContext,
          runtimeSpan: input.runtimeSpan,
          streamOutputViaSession: streamAgentSessionOutput,
        }),
      measureBridgeStep: (step, run) =>
        measureStartupStep(input.ctx, nowMs, step, run, concurrentBridgeStepMetrics),
      finalizeLaunchEnv: (contributions) =>
        finalizeLaunchEnvironment(env, contributions, {
          acpxAgent,
          inheritHostEnvironment: !useRemoteProcessSession,
        }).env,
      onPaperclipBridgeLog: () =>
        input.ctx.onLog("stdout", "[paperclip] Sandbox ACP API callback bridge enabled for this run.\n"),
      stopBridges: async ({ controlBridge, agentBridge }) => {
        await Promise.allSettled([agentBridge?.stop(), controlBridge?.stop()]);
        if (remoteManagedHomeTeardown) {
          await remoteManagedHomeTeardown().catch(() => {});
        } else if (remoteTarget.transport === "ssh") {
          await stagedRuntime?.restoreWorkspace();
        }
      },
    });
    // Place the workspace (stage fresh or reuse the already-staged runtime) under
    // the per-session staging lease, then read the staged result back onto the
    // prepared-runtime fields the settlement path consumes.
    const placeWorkspaceStart = nowMs();
    await sandboxSite.placeWorkspace({ sessionKey } as unknown as AcpRunContext);
    await emitRunPhaseTiming(input.ctx, "place_workspace", nowMs() - placeWorkspaceStart, "ok");
    const placedStaged = sandboxSite.staged;
    await input.onWorkspaceReuse?.(placedStaged?.reused === true, isCompatibleResume);
    stagedRuntime = placedStaged?.stagedRuntime ?? null;
    remoteManagedHomeTeardown = placedStaged?.teardown ?? null;
    remoteStagingDispose = placedStaged?.dispose ?? null;
    remoteStagingOwner = { teardown: remoteManagedHomeTeardown, dispose: remoteStagingDispose, rebindRun: placedStaged?.rebindRun };
    if (remoteTarget.transport === "ssh") {
      const owner = remoteStagingOwner;
      let copyBackComplete = false;
      let disposeRequested = false;
      remoteManagedHomeTeardown = async () => {
        try { return await owner.teardown?.() ?? { ok: true }; }
        finally {
          copyBackComplete = true;
          if (disposeRequested) await owner.dispose?.();
        }
      };
      remoteStagingDispose = async () => {
        disposeRequested = true;
        if (copyBackComplete) await owner.dispose?.();
      };
    }
    remoteStagingEnvDelta = placedStaged?.envDelta ?? null;
    sessionStagingLeaseRelease = sandboxSite.stagingLeaseRelease;
  }
  // Once the skill bundle is staged, rewrite the prompt and the identity onto
  // the in-sandbox copy. This code runs here, after `placeWorkspace` resolves
  // `stagedRuntime`. It runs on every invocation, both a fresh stage and a
  // compatible resume. It never runs inside the `prepareRemoteManagedHome`
  // seam, because a compatible resume never calls that seam again.
  // `skillPromptInstructions` and `skillsIdentity` already fed `fingerprint`
  // above, with the host-independent identity. So this rewrite never reaches
  // the fingerprint: it only replaces the host bundle path with the
  // in-sandbox path, in the local copies used for the returned prompt,
  // identity, and command notes.
  if (acpxAgent === "claude" && stagedRuntime && claudeSkillsBundleDir) {
    const inSandboxSkillsRoot =
      stagedRuntime.assetDirs.skills ??
      path.posix.join(
        stagedRuntime.runtimeRootDir ??
          path.posix.join(stagedRuntime.workspaceRemoteDir ?? cwd, ".paperclip-runtime", acpxAgent),
        "skills",
      );
    const rebaseToSandbox = (value: string) => value.split(claudeSkillsBundleDir!).join(inSandboxSkillsRoot);
    skillPromptInstructions = rebaseToSandbox(skillPromptInstructions);
    skillsIdentity = {
      ...skillsIdentity,
      skillRoot: typeof skillsIdentity.skillRoot === "string"
        ? rebaseToSandbox(skillsIdentity.skillRoot)
        : skillsIdentity.skillRoot,
    };
    for (let i = 0; i < skillCommandNotes.length; i += 1) {
      skillCommandNotes[i] = rebaseToSandbox(skillCommandNotes[i]!);
    }
  }
  // Both bridge starts run under one try so a failure at EITHER — including the
  // paperclip callback bridge — fires the same abandon-path cleanup. The
  // paperclip bridge starts after the workspace + managed home were already
  // staged and the per-session staging lease is already held, so leaving it
  // outside the catch would strand the lease (and the staged temp) on a
  // start failure and deadlock the next run of this session.
  let paperclipBridge: AdapterExecutionTargetPaperclipBridgeHandle | null = null;
  let processSessionBridge: AdapterExecutionTargetProcessSessionBridgeHandle | null = null;
  let runtimeEnv: Record<string, string> = {};
  const startTransportStart = nowMs();
  try {
    if (useRemoteProcessSession && sandboxSite) {
      // The sandbox run site brings up both host-side bridges concurrently, keeps
      // the one paperclip-env → process-session-launch dependency at a single
      // sequencing point, settles both starts, and returns the started handles
      // plus the finalized launch env. On a partial failure it stops nothing and
      // rethrows; the catch below stops whichever bridge the site started.
      const transport = await sandboxSite.startTransport({ sessionKey } as unknown as AcpRunContext);
      paperclipBridge = transport.controlBridge;
      processSessionBridge = transport.agentBridge;
      runtimeEnv = transport.launchEnv;
      await emitRunPhaseTiming(input.ctx, "start_transport", nowMs() - startTransportStart, "ok");
    } else {
      // Local / runner-less lanes never start a bridge, so they add no
      // contribution. `finalizeLaunchEnvironment` still produces the one branded
      // launch env the prepared runtime and the log builder read.
      runtimeEnv = finalizeLaunchEnvironment(env, [], {
        acpxAgent,
        inheritHostEnvironment: !useRemoteProcessSession,
      }).env;
    }
  } catch (err) {
    // On a partial concurrent bring-up failure, ONE bridge may have started while
    // the other threw; `Promise.allSettled` stops whichever started so no live
    // bridge leaks (mirrors the settlement `stopTransport` step). The site sets its
    // started bridges before it rethrows, so read them from the site here (the
    // local handles stay null when `startTransport` throws before it returns).
    const startedControl = sandboxSite?.controlBridge ?? paperclipBridge;
    const startedAgent = sandboxSite?.agentBridge ?? processSessionBridge;
    await Promise.allSettled([startedControl?.stop(), startedAgent?.stop()]);
    // The staged home / copy-back teardown must run even if a bridge fails to
    // start after the workspace + managed home were already staged into the
    // sandbox, so a refreshed credential is copied back on this error path too.
    // This run never reaches the executor, so also fire the one-time staged-temp
    // dispose here (it no longer rides the per-run copy-back) — the run is being
    // abandoned, so its staged temp must be released — and release the per-session
    // staging lease so the abandoned run does not strand the next same-session run
    // (the run root `finally`, which normally releases it, is never reached here).
    //
    // Route the dispose through the same ownership-guarded removal
    // `discardStagedRuntime` uses. When this run BORROWED the cached staged runtime
    // (a compatible resume), the dispose releases the shared host staged-temp, so
    // the map entry must go too — otherwise a later resume reuses an entry whose
    // temp is already gone. The identity guard removes the entry only when the map
    // still holds this exact staged runtime, so a fresh stage (no cache entry) and
    // a concurrent run's entry are both left untouched.
    await remoteManagedHomeTeardown?.().catch(() => {});
    await releaseStagedRuntimeEntry({
      handles: stagedRuntimes,
      sessionKey,
      stagedRuntime,
      dispose: remoteStagingDispose,
    });
    sessionStagingLeaseRelease?.();
    await emitRunPhaseTiming(input.ctx, "start_transport", nowMs() - startTransportStart, "failed");
    throw err;
  }
  const currentSkillRoot = acpxAgent === "codex" && runtimeEnv.CODEX_HOME
    ? path.join(runtimeEnv.CODEX_HOME, "skills")
    : acpxAgent === "gemini" && !executionTargetIsRemote && typeof skillsIdentity.skillsHome === "string"
      ? skillsIdentity.skillsHome
      : null;
  if (currentSkillRoot && Array.isArray(skillsIdentity.selectedSkills) && skillsIdentity.selectedSkills.length > 0) {
    // Managed connection homes are disposable. A resumed conversation may
    // remember a previous home's skill paths; supply the current root on every
    // turn, after the remote launch environment has rebased CODEX_HOME.
    skillPromptInstructions = [
      `Paperclip has materialized selected runtime skills for this ACPX ${acpxAgent === "codex" ? "Codex" : "Gemini"} run.`,
      `Skill root for this run: ${currentSkillRoot}`,
      `Selected skills: ${skillsIdentity.selectedSkills.join(", ")}`,
      "When a task calls for one of these skills, read its SKILL.md from this root and follow it. Resolve referenced scripts and files relative to that skill. Use this run's root even when an earlier turn used a different path.",
      ...(acpxAgent === "gemini" && skillsIdentity.selectedSkills.includes("paperclip")
        ? [
          "Before calling Paperclip APIs or delivering task artifacts, read the selected paperclip skill's SKILL.md and its referenced artifact workflow. A completion comment does not upload an artifact or change task status.",
          "Gemini's shell tool rejects command substitution. Write JSON request bodies to a workspace file and use curl --data-binary @file, or use the selected skill's helpers, instead of constructing a body with command substitution.",
        ]
        : []),
    ].join("\n");
  }
  // The relay runs on the host with the sanitized remote launch environment.
  // Its /usr/bin/env node shebang cannot rely on that environment's PATH.
  const relayArgv = processSessionBridge?.agentCommand
    ? [process.execPath, processSessionBridge.agentCommand].map((part) => part.replaceAll("\\", "/"))
    : null;
  const overrideCommand = relayArgv
    ? relayArgv.map((part) => JSON.stringify(part)).join(" ")
    : agentCommand;
  // ACPX launches only argv arrays on Windows; keep POSIX command identities unchanged.
  const overrides = overrideCommand
    ? { [acpxAgent]: process.platform === "win32" ? relayArgv ?? splitWindowsAgentCommand(overrideCommand) : overrideCommand }
    : undefined;
  const agentRegistry = createAgentRegistry({ overrides });
  const loggedEnv = buildInvocationEnvForLogs(env, {
    runtimeEnv,
    includeRuntimeKeys: ["HOME"],
    resolvedCommand: agentCommand ?? acpxAgent,
  });

  return {
    acpxAgent,
    coalescePlaceholderToolUpdates,
    mode,
    // Remote runner-backed → the in-sandbox workspace dir; local / runner-less
    // → the HOST cwd (`sessionCwd` resolves both). Every cwd-keyed session site
    // reads `prepared.cwd`, so binding it once here keeps them consistent.
    cwd: sessionCwd,
    hostSpawnCwd: useRemoteProcessSession ? hostSpawnCwd : undefined,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    env: runtimeEnv,
    loggedEnv,
    stateDir,
    permissionMode,
    nonInteractivePermissions,
    requestedModel,
    requestedThinkingEffort,
    fastMode,
    timeoutSec,
    timeoutResolution,
    sessionKey,
    fingerprint,
    agentCommand,
    agentRegistry,
    processSessionBridge,
    paperclipBridge,
    stagedRuntime,
    remoteManagedHomeTeardown,
    remoteStagingDispose,
    ...(remoteStagingOwner ? { remoteStagingOwner } : {}),
    remoteStagingEnvDelta,
    sessionStagingLeaseRelease,
    remoteExecutionIdentity,
    skillPromptInstructions,
    skillsIdentity: {
      ...skillsIdentity,
      commandNotes: skillCommandNotes,
    },
    childStderrLogPath,
    paperclipClaudeSettings,
    codexSessionRetention,
    mcpServers,
    mcpIdentity,
    stepMetrics,
  };
}

function sessionConfigOptions(prepared: AcpxPreparedRuntime): Array<{ key: string; value: string }> {
  const options: Array<{ key: string; value: string }> = [];
  // Claude, Codex and Gemini runtime config is pre-set via startup env vars; skip
  // set_config_option to avoid ACP-server picker validation rejecting valid
  // backend model IDs that are not advertised by the local ACP server.
  if (
    prepared.requestedModel &&
    prepared.acpxAgent !== "claude" &&
    prepared.acpxAgent !== "codex" &&
    prepared.acpxAgent !== "gemini"
  ) {
    options.push({ key: "model", value: prepared.requestedModel });
  }
  if (prepared.requestedThinkingEffort && prepared.acpxAgent !== "codex") {
    options.push({
      key: "effort",
      value: prepared.requestedThinkingEffort,
    });
  }
  if (prepared.fastMode && prepared.acpxAgent !== "codex") {
    options.push(
      { key: "service_tier", value: "fast" },
      { key: "features.fast_mode", value: "true" },
    );
  }
  return options;
}

async function applySessionConfigOptions(input: {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  prepared: AcpxPreparedRuntime;
  onLog: AdapterExecutionContext["onLog"];
}) {
  const options = sessionConfigOptions(input.prepared);
  if (options.length === 0) return;
  if (!input.runtime.setConfigOption) {
    const message =
      "ACPX runtime does not expose session config controls; upgrade ACPX or remove configured model, effort, and fast mode overrides.";
    await input.onLog("stderr", `[paperclip] ${message}\n`);
    throw new Error(message);
  }
  for (const option of options) {
    await input.runtime.setConfigOption({
      handle: input.handle,
      key: option.key,
      value: option.value,
    });
    await input.onLog(
      "stdout",
      `[paperclip] Applied ACPX ${input.prepared.acpxAgent} config ${option.key}=${option.value}\n`,
    );
  }
}

/**
 * Build the process-session launch env: the target-specific host projection
 * overlaid with the run's explicit `env` (so adapter config, runtime variables,
 * and bridge contributions win), narrowed to string values. Host-side launches
 * get the closed projection plus a default `PATH` when the host did not provide
 * one. Runner-backed remote sandbox launches get no ambient host state or
 * synthesized host `PATH`; omitting `PATH` preserves the sandbox-native value.
 */
function resolveRuntimeEnv(
  env: Record<string, string>,
  acpxAgent: string,
  options: {
    inheritHostEnvironment: boolean;
    inheritedEnv?: NodeJS.ProcessEnv;
    platform?: typeof process.platform;
  },
): Record<string, string> {
  const inheritedEnv = options.inheritedEnv ?? process.env;
  const projectedHostEnv = projectAcpxInheritedHostEnvironment(
    inheritedEnv,
    acpxAgent,
    options.inheritHostEnvironment,
  );
  const inheritedLaunchEnv = options.inheritHostEnvironment
    ? ensurePathInEnv(projectedHostEnv)
    : projectedHostEnv;
  const mergedEnv = mergeRuntimeEnvironment(
    inheritedLaunchEnv,
    env,
    (options.platform ?? process.platform) === "win32",
  );
  const finalEnv = Object.fromEntries(
    Object.entries(mergedEnv).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  // codex-acp supports both key names, but ACP clients must select its
  // api-key authentication method during session creation. Without this
  // request, the server advertises authentication and rejects session/new even
  // though the credential is present in the launched process environment. Check
  // the final merged environment, not just the explicit run config, so a host
  // key the local launch inherits still selects this default.
  if (
    acpxAgent === "codex" &&
    (finalEnv.OPENAI_API_KEY || finalEnv.CODEX_API_KEY) &&
    !finalEnv.DEFAULT_AUTH_REQUEST
  ) {
    finalEnv.DEFAULT_AUTH_REQUEST = JSON.stringify({ methodId: "api-key" });
  }
  return finalEnv;
}

function mergeRuntimeEnvironment(
  inheritedEnv: NodeJS.ProcessEnv,
  explicitEnv: Record<string, string>,
  caseInsensitiveKeys: boolean,
): NodeJS.ProcessEnv {
  if (!caseInsensitiveKeys) {
    return { ...inheritedEnv, ...explicitEnv };
  }

  const merged: NodeJS.ProcessEnv = {};
  const keyByCanonicalName = new Map<string, string>();
  const apply = (source: NodeJS.ProcessEnv): void => {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== "string") continue;
      const canonicalName = key.toUpperCase();
      const previousKey = keyByCanonicalName.get(canonicalName);
      if (previousKey !== undefined && previousKey !== key) {
        delete merged[previousKey];
      }
      merged[key] = value;
      keyByCanonicalName.set(canonicalName, key);
    }
  };

  apply(inheritedEnv);
  apply(explicitEnv);
  return merged;
}

// Stop both host-side bridges in one `allSettled`. This is the settlement
// `stopTransport` effect. The bridge tokens are run-scoped, so they die with the
// bridges here (Amendment B).
async function stopRunTransport(prepared: AcpxPreparedRuntime): Promise<void> {
  await Promise.allSettled([
    prepared.processSessionBridge?.stop(),
    prepared.paperclipBridge?.stop(),
  ]);
}

// The site sync-back. This is the settlement `syncBack` effect. It runs AFTER the
// bridges stop (mirrors the CLI finally: stop bridge → restore workspace). It
// fires the codex auth copy-back via `restoreWorkspace()` and removes staged temp
// dirs. The seam logs and swallows its own failures — an unclean-teardown
// copy-back miss is the accepted, loud `refresh_token_reused` residual on the
// next host Codex use, never silent HOST-credential corruption — so a teardown
// fault never masks or fails the run result here. It still returns the restore
// outcome, so the caller can record a failure on the run record; the run's exit
// code and status stay exactly what the turn produced.
// The per-session staging lease does NOT release here. The settlement releases
// it last, in its own `finally`, so a same-session second run cannot re-stage
// until this run fully settles and the caller observes the result.
async function syncBackManagedHome(prepared: AcpxPreparedRuntime): Promise<WorkspaceRestoreOutcome> {
  if (!prepared.remoteManagedHomeTeardown) {
    return { ok: true };
  }
  // The teardown closure already catches and logs its own error (fail-soft);
  // this `.catch` is defense in depth for the case where it rejects anyway, so
  // a teardown fault can never propagate out of settlement.
  return await prepared
    .remoteManagedHomeTeardown()
    .catch((): WorkspaceRestoreOutcome => ({ ok: false, code: "restore_failed" }));
}

/** How the settlement `endSession` step releases the runtime a run acquired. */
interface RuntimeSettlementPlan {
  // "direct" closes the runtime itself and swallows or records the close error;
  // "warm_or_close" prefers a matching warm entry (which also flushes its stderr).
  readonly mode: "direct" | "warm_or_close";
  readonly handle: AcpRuntimeHandle;
  readonly reason: string;
  readonly discardPersistentState: boolean;
  // Drop a matching warm entry after a direct close (the pre-turn and turn-error
  // paths remove a warm-hit entry that failed).
  readonly dropWarmEntry: boolean;
  // Record a direct-close error to the run log; a warm_or_close error is
  // swallowed. This keeps today's split (the failure paths log, the turn path
  // swallows).
  readonly recordCloseError: boolean;
  // Cancel the running turn with this reason before the close (the turn-error
  // path cancels before it closes). Null on every other path.
  readonly cancelTurnReason: string | null;
  // True when the duplex control channel is already known lost. The settlement
  // then releases the runtime locally and places no remote close call, because
  // that call has no deadline of its own and would block on the dead channel.
  readonly skipRemoteClose: boolean;
}

// ACP startup handshake guard and late-completion fence.
//
// `runtime.ensureSession()` comes from the external `acpx/runtime` package. It
// takes no `AbortSignal`, so the engine cannot cancel it; it can only walk
// away from the promise. `guardEnsureSession` races the call against a fixed
// deadline and a poll of the duplex control-channel disposition, and rejects
// with one of these two host-generated, typed errors the moment either
// condition trips. The error type — not its message — is what
// `classifyError` reads, so a startup timeout can never collapse into the
// session-identity failure code.
//
// A guard rejection does not stop the external call. `HandshakeAbandonmentFence`
// gives that abandoned promise one owner: a resolution that arrives after the
// engine walked away can never become the live session handle, the promise
// stays observed so it can never raise an unhandled rejection, and the real
// handle is closed exactly once, whichever side — the settlement step or the
// fence itself — ends up seeing it first.

class AcpxHandshakeTimeoutError extends Error {
  readonly acpxHandshakeGuardKind = "timeout" as const;
  constructor() {
    super("The ACP startup handshake did not finish before the startup deadline.");
    this.name = "AcpxHandshakeTimeoutError";
  }
}

class AcpxHandshakeTransportLostError extends Error {
  readonly acpxHandshakeGuardKind = "transport_lost" as const;
  constructor() {
    super("The sandbox duplex control channel was lost during the ACP startup handshake.");
    this.name = "AcpxHandshakeTransportLostError";
  }
}

function isAcpxHandshakeTimeoutError(err: unknown): err is AcpxHandshakeTimeoutError {
  return err instanceof AcpxHandshakeTimeoutError;
}

function isAcpxHandshakeTransportLostError(err: unknown): err is AcpxHandshakeTransportLostError {
  return err instanceof AcpxHandshakeTransportLostError;
}

/**
 * Gives one abandoned `ensureSession` promise one owner. Construct one fence
 * per run and reuse it across both `ensureSession` call sites (the first
 * attempt and the fresh-session retry): only one of those two calls can ever
 * be the one a guard rejection abandons, because the retry only runs after
 * the first call already settled on its own.
 *
 * `seal()` is the idempotent boundary: only its first call can flip the
 * state and hand back a handle that arrived before it ran. A later call is a
 * no-op, so `endSession` can call it unconditionally as its first operation
 * on every settlement path, not only a handshake-guard one.
 */
class HandshakeAbandonmentFence {
  private sealedFlag = false;
  private lateHandle: AcpRuntimeHandle | null = null;

  get isSealed(): boolean {
    return this.sealedFlag;
  }

  /** Record a late resolution that arrived before `seal()` ran. */
  storeLateHandle(handle: AcpRuntimeHandle): void {
    if (this.sealedFlag) return;
    this.lateHandle = handle;
  }

  /** Idempotent. Only the first call can return a handle that beat it here. */
  seal(): AcpRuntimeHandle | null {
    if (this.sealedFlag) return null;
    this.sealedFlag = true;
    const handle = this.lateHandle;
    this.lateHandle = null;
    return handle;
  }
}

/**
 * Race one `ensureSession()` call against the startup guard. Whichever
 * settles first wins; `outcome` records which one, so the promise's own
 * `.then` (attached synchronously, right here, before this function returns)
 * can tell a genuinely late settlement apart from the one the race already
 * delivered through its normal return value.
 *
 * The deadline and the transport-loss poll both start now, at the call site,
 * not earlier. The bridge disposition this polls is a latch: once a loss
 * orders, every later read still reports it, so a loss that happened before
 * this call started polling is still caught on the first tick.
 */
function guardEnsureSession(params: {
  call: () => Promise<AcpRuntimeHandle>;
  fence: HandshakeAbandonmentFence;
  isTransportLost: () => boolean;
  onLateHandleAfterSeal: (handle: AcpRuntimeHandle) => void;
  onLateRejection: () => void;
}): Promise<AcpRuntimeHandle> {
  const sessionPromise = params.call();
  let outcome: "pending" | "session" | "guard" = "pending";

  // Attached the moment the promise exists. A guard-won race still leaves
  // this promise observed for as long as it takes to settle, so it can never
  // raise an unhandled rejection.
  sessionPromise.then(
    (handle) => {
      if (outcome !== "guard") return;
      if (params.fence.isSealed) {
        params.onLateHandleAfterSeal(handle);
      } else {
        params.fence.storeLateHandle(handle);
      }
    },
    () => {
      if (outcome !== "guard") return;
      params.onLateRejection();
    },
  );

  return new Promise<AcpRuntimeHandle>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      outcome = "guard";
      clearInterval(poll);
      reject(new AcpxHandshakeTimeoutError());
    }, ACPX_HANDSHAKE_TIMEOUT_MS);
    const poll = setInterval(() => {
      if (settled) return;
      if (!params.isTransportLost()) return;
      settled = true;
      outcome = "guard";
      clearTimeout(timer);
      clearInterval(poll);
      reject(new AcpxHandshakeTransportLostError());
    }, ACPX_HANDSHAKE_TRANSPORT_POLL_MS);
    sessionPromise.then(
      (handle) => {
        if (settled) return;
        settled = true;
        outcome = "session";
        clearTimeout(timer);
        clearInterval(poll);
        resolve(handle);
      },
      (err) => {
        if (settled) return;
        settled = true;
        outcome = "session";
        clearTimeout(timer);
        clearInterval(poll);
        reject(err);
      },
    );
  });
}

function renderPaperclipEnvNote(env: Record<string, string>): string {
  const paperclipKeys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  if (paperclipKeys.length === 0) return "";
  return [
    "Paperclip runtime note:",
    `The following PAPERCLIP_* environment variables are available in this run: ${paperclipKeys.join(", ")}`,
    "Do not assume these variables are missing without checking your shell environment.",
  ].join("\n");
}

function renderApiAccessNote(env: Record<string, string>): string {
  if (!env.PAPERCLIP_API_URL || !env.PAPERCLIP_API_KEY) return "";
  const lines = [
    "Paperclip API access note:",
    "Use terminal commands with curl to make Paperclip API requests.",
    "Normalize the base URL before adding API paths:",
    `  PAPERCLIP_API_BASE="\${PAPERCLIP_API_URL%/}"; PAPERCLIP_API_BASE="\${PAPERCLIP_API_BASE%/api}"`,
    "GET example:",
    `  curl -s -H "Authorization: Bearer $PAPERCLIP_API_KEY" "$PAPERCLIP_API_BASE/api/agents/me"`,
  ];
  if (env.PAPERCLIP_TASK_ID) {
    lines.push(
      "Scoped issue comment example:",
      `  curl -s -X POST -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H "Content-Type: application/json" -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID" -d '{"body":"Status update from agent."}' "$PAPERCLIP_API_BASE/api/issues/$PAPERCLIP_TASK_ID/comments"`,
    );
  } else {
    lines.push("Use a real issue id from the current context before making issue write requests.");
  }
  return lines.join("\n");
}

async function buildPrompt(ctx: AdapterExecutionContext, resumedSession: boolean, env: Record<string, string>): Promise<{
  prompt: string;
  promptMetrics: Record<string, number>;
  commandNotes: string[];
}> {
  const { agent, runId, config, context, onLog } = ctx;
  const configuredPromptTemplate = asString(config.promptTemplate, "");
  const hasCustomPromptTemplate = configuredPromptTemplate.trim().length > 0;
  const promptTemplate = hasCustomPromptTemplate
    ? configuredPromptTemplate
    : context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE;
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const instructionsDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  let instructionsPrefix = "";
  const commandNotes: string[] = [];
  if (instructionsFilePath) {
    try {
      const instructionsContents = await fs.readFile(instructionsFilePath, "utf8");
      instructionsPrefix =
        `${instructionsContents}\n\n` +
        `The above agent instructions were loaded from ${instructionsFilePath}. ` +
        `Resolve any relative file references from ${instructionsDir}.\n\n`;
      commandNotes.push(
        `Loaded agent instructions from ${instructionsFilePath}`,
        `Prepended instructions + path directive to the ACPX prompt (relative references from ${instructionsDir}).`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog(
        "stderr",
        `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
      commandNotes.push(`Configured instructionsFilePath ${instructionsFilePath}, but file could not be read.`);
    }
  }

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
  const renderedBootstrapPrompt =
    !resumedSession && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  await hydrateFreshSessionHandoff(ctx, { resumedSession });
  const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, { resumedSession, includeCommunicationGuidance: false });
  const externalChatTurn = isPaperclipExternalChatTurn(context.paperclipWake);
  const shouldUseResumeDeltaPrompt = resumedSession && wakePrompt.length > 0;
  const promptInstructionsPrefix = shouldUseResumeDeltaPrompt ? "" : instructionsPrefix;
  const renderedPrompt =
    shouldUseResumeDeltaPrompt || (externalChatTurn && !hasCustomPromptTemplate)
      ? ""
      : renderTemplate(promptTemplate, templateData);
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const paperclipEnvNote = externalChatTurn ? "" : renderPaperclipEnvNote(env);
  const apiAccessNote = externalChatTurn ? "" : renderApiAccessNote(env);
  const prompt = joinPromptSections([
    promptInstructionsPrefix,
    renderedBootstrapPrompt,
    selectInitialCommunicationGuidance(context, { resumedSession }),
    wakePrompt,
    sessionHandoffNote,
    taskContextNote,
    paperclipEnvNote,
    apiAccessNote,
    renderedPrompt,
  ]);

  return {
    prompt,
    commandNotes,
    promptMetrics: {
      promptChars: prompt.length,
      instructionsChars: promptInstructionsPrefix.length,
      bootstrapPromptChars: renderedBootstrapPrompt.length,
      wakePromptChars: wakePrompt.length,
      sessionHandoffChars: sessionHandoffNote.length,
      taskContextChars: taskContextNote.length,
      runtimeNoteChars: paperclipEnvNote.length + apiAccessNote.length,
      heartbeatPromptChars: renderedPrompt.length,
    },
  };
}

async function emitAcpxLog(ctx: AdapterExecutionContext, payload: Record<string, unknown>) {
  await ctx.onLog("stdout", `${JSON.stringify(payload)}\n`);
}

/**
 * Build the short run summary that Paperclip may auto-post as an issue comment
 * when the agent leaves no comment of its own.
 *
 * Prefer the last non-empty *output* segment after a tool call. Intermediate
 * "let me check…" narration between tools must not become a 50k-char dump.
 * Thought-stream text is never included (callers must not push it into segments).
 */
export function buildAcpxRunSummary(input: {
  outputSegments: string[];
  fallback?: string | null;
}): string {
  for (let i = input.outputSegments.length - 1; i >= 0; i -= 1) {
    const text = (input.outputSegments[i] ?? "").trim();
    if (text) return text;
  }
  const fallback = (input.fallback ?? "").trim();
  return fallback;
}

// acpx substitutes a literal "tool call" title when an ACP tool_call_update
// omits one, which would persist a generic name over the real one ("Terminal",
// "Read", …) in the stored run log. Remember each call's real title so update
// lines keep the name durably. Some ACP backends also stream partial tool
// arguments as one in-progress update per token under this placeholder;
// adapters that opt into coalescePlaceholderToolUpdates in their acpx config
// have those updates coalesced until a real title is available.
const GENERIC_ACP_TOOL_TITLE = "tool call";

async function emitRuntimeEvent(
  ctx: AdapterExecutionContext,
  event: AcpRuntimeEvent,
  toolTitles?: Map<string, string>,
  coalescePlaceholderToolUpdates?: boolean,
) {
  if (event.type === "text_delta") {
    await emitAcpxLog(ctx, {
      type: "acpx.text_delta",
      text: event.text,
      channel: event.stream === "thought" ? "thought" : "output",
      tag: event.tag,
    });
    return;
  }
  if (event.type === "tool_call") {
    // Coalesce token-by-token argument streaming for adapters that opt in via
    // their acpx config: skip in-progress updates that still carry only the
    // unresolved placeholder title. Backends that stream tool arguments
    // otherwise emit tens of thousands of these per run, flooding the
    // transcript and pinning the live activity indicator to a generic
    // "tool call" instead of the real tool. The initial pending event, the
    // resolved-title in-progress update, and the terminal
    // completed/failed/cancelled update all still flow through. Adapters that
    // do not opt in never have an event dropped.
    if (
      coalescePlaceholderToolUpdates &&
      event.status === "in_progress" &&
      (event.title ?? "").trim() === GENERIC_ACP_TOOL_TITLE
    ) {
      return;
    }
    const eventRecord = event as Record<string, unknown>;
    const toolInput = eventRecord.input;
    let name = event.title ?? "acp_tool";
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
    if (toolTitles && toolCallId) {
      if (event.title && event.title !== GENERIC_ACP_TOOL_TITLE) {
        // First real title is the call's identity; later retitles (ACP swaps
        // in the invocation, e.g. "Terminal" → "ls -la") keep their own line
        // but don't become the remembered name.
        if (!toolTitles.has(toolCallId)) toolTitles.set(toolCallId, event.title);
      } else {
        name = toolTitles.get(toolCallId) ?? name;
      }
    }
    await emitAcpxLog(ctx, {
      type: "acpx.tool_call",
      name,
      toolCallId: event.toolCallId,
      status: event.status,
      text: event.text,
      tag: event.tag,
      ...(toolInput !== undefined ? { input: toolInput } : {}),
    });
    return;
  }
  if (event.type === "status") {
    await emitAcpxLog(ctx, {
      type: "acpx.status",
      text: event.text,
      tag: event.tag,
      used: event.used,
      size: event.size,
      ...(event.cost ? { cost: event.cost } : {}),
      ...(event.breakdown ? { breakdown: event.breakdown } : {}),
    });
    return;
  }
  if (event.type === "done") {
    await emitAcpxLog(ctx, {
      type: "acpx.result",
      summary: event.stopReason ?? "completed",
      stopReason: event.stopReason,
    });
    return;
  }
  if (event.type === "error") {
    await emitAcpxLog(ctx, {
      type: "acpx.error",
      message: event.message,
      code: event.code,
      retryable: event.retryable,
    });
  }
}

function isPendingAcpTool(tool: { status?: string }): boolean {
  return tool.status !== "completed" && tool.status !== "failed" && tool.status !== "cancelled";
}

/**
 * How the sandbox agent process session ended, when the bridge saw it end.
 * Separates a process that exited or was killed from a host proxy that closed
 * by itself. Unknown exit codes and signals are left out.
 */
export function summarizeAcpProcessTerminal(
  evidence: AdapterExecutionTargetProcessSessionTerminalEvidence | null | undefined,
): {
  acpProcessTerminalSource?: AdapterExecutionTargetProcessSessionTerminalEvidence["source"];
  acpProcessTerminalOutcome?: AdapterExecutionTargetProcessSessionTerminalEvidence["outcome"];
  acpProcessTerminalExitCode?: number;
  acpProcessTerminalSignal?: string;
} {
  if (!evidence) return {};
  return {
    acpProcessTerminalSource: evidence.source,
    acpProcessTerminalOutcome: evidence.outcome,
    ...(typeof evidence.exitCode === "number" ? { acpProcessTerminalExitCode: evidence.exitCode } : {}),
    ...(evidence.signal !== "unknown" ? { acpProcessTerminalSignal: evidence.signal } : {}),
  };
}

/**
 * Activity as of the moment the turn's stop fired, for a stopped turn only.
 * Separates a turn that went silent long before its deadline from one that
 * was still working. Reports only ages and closed ACP tool-kind labels.
 */
export function summarizeAcpStopActivity(
  stopRequestedAt: number | null,
  lastEventBeforeStopAt: number | null,
  pendingTools: ReadonlyArray<{ kind?: string; firstSeenAt?: number }>,
): { acpLastEventAgeAtStopMs?: number; acpOldestPendingToolAgeAtStopMs?: number; acpPendingToolKinds?: string } {
  const summary: ReturnType<typeof summarizeAcpStopActivity> = {};
  if (pendingTools.length > 0) {
    const knownKinds: readonly string[] = ACP_TOOL_KINDS;
    summary.acpPendingToolKinds = uniqueSorted(
      pendingTools.map((tool) => (tool.kind && knownKinds.includes(tool.kind) ? tool.kind : "unknown")),
    ).join(",");
  }
  if (stopRequestedAt === null) return summary;
  const age = (since: number) => {
    const value = stopRequestedAt - since;
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  };
  if (lastEventBeforeStopAt !== null) {
    const value = age(lastEventBeforeStopAt);
    if (value !== undefined) summary.acpLastEventAgeAtStopMs = value;
  }
  const pendingSince = pendingTools
    .map((tool) => tool.firstSeenAt)
    .filter((at): at is number => typeof at === "number" && at <= stopRequestedAt);
  if (pendingSince.length > 0) {
    const value = age(Math.min(...pendingSince));
    if (value !== undefined) summary.acpOldestPendingToolAgeAtStopMs = value;
  }
  return summary;
}

function resultErrorMessage(result: AcpRuntimeTurnResult): string | null {
  if (result.status !== "failed") return null;
  return result.error.message;
}

// A capacity / session-cap / usage-limit failure — e.g. "You've hit your
// session limit · resets 11pm". It shares the `acpx_turn_failed` code with a
// transport stall but must NOT be retried on a short backoff: the wall clears
// on the provider's own schedule (#10344). The adapter classifiers move the
// wording they recognise onto `provider_quota`; anything cap-like they do not
// recognise is vetoed here so it can never be relabelled transient. The
// "resets" alternative is anchored to a clock time so it cannot swallow a
// "connection reset" transport stall below.
const ACPX_CAPACITY_CAP_RE =
  /(?:hit your (?:session|usage|weekly|daily|monthly|plan|account)\b|(?:session|usage|weekly|daily|monthly|plan|account|message|token|credit)\s+limit\b|usage limit|\bquota\b|at capacity|capacity limit|out of (?:credits?|usage)|resets?\s+(?:at\s+)?(?:\d|midnight|noon|tomorrow|today))/i;

// The mid-stream transport-stall subclass of a failed ACPX turn: a transport
// interruption that ended the turn with no terminal answer — the observed
// "Response stalled mid-stream", an idle / PING-ack stall, or a connection
// reset. It is very likely to succeed on a later attempt, which is exactly
// what the server's bounded transient-retry ladder exists for.
const ACPX_TRANSPORT_STALL_RE =
  /(?:response[\s_-]?stalled|stalled[\s_-]?mid[\s_-]?stream|mid[\s_-]?stream[\s_-]?stall|(?:stream|response|turn)[\s_-]?stalled|stream[\s_-]?(?:stall|idle)|idle[\s_-]?timeout|no ping ack|stalled ping|transport[\s_-]?(?:stall|lost|closed|reset)|connection[\s_-]?reset|connection[\s_-]?closed?\b|econnreset|socket hang ?up|premature[\s_-]?(?:close|end)|unexpected end of (?:stream|json|data|input)|stream[\s_-]?(?:closed|ended)[\s_-]?(?:unexpectedly|prematurely)|\bgoaway\b)/i;

// Terminal-session categories that already have their own recovery contract
// (sign-in, quota/context/budget limits). A stall-ish word in their text must
// not move them onto the transient-retry ladder.
const NON_TRANSIENT_TERMINAL_CATEGORIES = new Set(["access", "limit"]);

/**
 * Engine-level fallback for a failed ACPX turn that neither the tool-definition
 * classifier nor the adapter's `classifyTerminalSessionFailure` claimed.
 *
 * Tags only the mid-stream transport-stall subclass as `transient_upstream`,
 * so the server's heartbeat bounded-retry ladder arms for it (#11257). The
 * capacity/quota subclass and any `access` / `limit` terminal-session failure
 * return `null` and keep today's behaviour byte-for-byte.
 */
export function classifyAcpxTurnFailureErrorFamily(
  error: Pick<AcpRuntimeTurnResultError, "message" | "code" | "detailCode">,
  terminalSessionFailure?: Pick<AcpxTerminalSessionFailure, "category" | "title" | "details"> | null,
): "transient_upstream" | null {
  if (terminalSessionFailure && NON_TRANSIENT_TERMINAL_CATEGORIES.has(terminalSessionFailure.category)) {
    return null;
  }
  const haystack = [
    error.message,
    error.code,
    error.detailCode,
    terminalSessionFailure?.title,
    terminalSessionFailure?.details,
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
  if (!haystack) return null;
  // Checked first so a cap message can never be relabelled, even if it also
  // carries a stall-ish word.
  if (ACPX_CAPACITY_CAP_RE.test(haystack)) return null;
  if (ACPX_TRANSPORT_STALL_RE.test(haystack)) return "transient_upstream";
  return null;
}

function classifyTransportStallFallback(
  error: AcpRuntimeTurnResultError,
  terminalSessionFailure: AcpxTerminalSessionFailure | null,
): AcpxTerminalFailureClassification | null {
  const errorFamily = classifyAcpxTurnFailureErrorFamily(error, terminalSessionFailure);
  return errorFamily ? { errorFamily } : null;
}

function usageBreakdownsEqual(
  left: AcpRuntimeUsageBreakdown,
  right: AcpRuntimeUsageBreakdown,
): boolean {
  return (
    asNumber(left.inputTokens, 0) === asNumber(right.inputTokens, 0) &&
    asNumber(left.outputTokens, 0) === asNumber(right.outputTokens, 0) &&
    asNumber(left.cachedReadTokens, 0) === asNumber(right.cachedReadTokens, 0) &&
    asNumber(left.cachedWriteTokens, 0) === asNumber(right.cachedWriteTokens, 0) &&
    asNumber(left.thoughtTokens, 0) === asNumber(right.thoughtTokens, 0) &&
    asNumber(left.totalTokens, 0) === asNumber(right.totalTokens, 0)
  );
}

function usdCostAmount(cost: AcpRuntimeUsageCost | null | undefined): number | null {
  if (!cost || typeof cost.amount !== "number" || !Number.isFinite(cost.amount)) return null;
  if (cost.currency && cost.currency.trim().toUpperCase() !== "USD") return null;
  return cost.amount;
}

async function readRuntimeStatus(
  runtime: AcpRuntime,
  handle: AcpRuntimeHandle,
): Promise<AcpRuntimeStatus | null> {
  if (!runtime.getStatus) return null;
  try {
    return (await runtime.getStatus({ handle })) ?? null;
  } catch {
    return null;
  }
}

/**
 * Fold the ACP runtime's post-turn usage into the adapter execution result
 * shape. The runtime persists the latest turn's token breakdown (adapters like
 * claude-agent-acp report per-turn accumulated usage in the prompt response),
 * so tokens are per-run. Cost is reported by agents as a cumulative session
 * amount, so the per-run cost is the delta against the pre-turn snapshot; a
 * decrease means the agent process restarted and its counter reset, in which
 * case the post-turn amount alone covers this run.
 */
export function summarizeAcpxTurnUsage(input: {
  preStatus: AcpRuntimeStatus | null;
  postStatus: AcpRuntimeStatus | null;
  eventBreakdown: AcpRuntimeUsageBreakdown | null;
  eventCostUsd: number | null;
}): {
  usage: UsageSummary | null;
  usageDetail: Record<string, number> | null;
  costUsd: number | null;
  cumulativeCostUsd: number | null;
} {
  // The persisted breakdown is overwritten per turn, so an unchanged value
  // is stale for this turn. Prefer an in-turn event breakdown when available;
  // otherwise suppress the stale value so it cannot be double-counted.
  const preBreakdown = input.preStatus?.usage?.cumulative ?? null;
  const postBreakdown = input.postStatus?.usage?.cumulative ?? null;
  const postBreakdownIsStale =
    preBreakdown != null &&
    postBreakdown != null &&
    usageBreakdownsEqual(preBreakdown, postBreakdown);
  const breakdown = postBreakdownIsStale
    ? input.eventBreakdown
    : postBreakdown ?? input.eventBreakdown ?? null;
  const inputTokens = Math.max(0, Math.floor(asNumber(breakdown?.inputTokens, 0)));
  const outputTokens = Math.max(0, Math.floor(asNumber(breakdown?.outputTokens, 0)));
  const cachedReadTokens = Math.max(0, Math.floor(asNumber(breakdown?.cachedReadTokens, 0)));
  const cachedWriteTokens = Math.max(0, Math.floor(asNumber(breakdown?.cachedWriteTokens, 0)));
  const hasTokens = inputTokens > 0 || outputTokens > 0 || cachedReadTokens > 0 || cachedWriteTokens > 0;
  // Cache-write tokens are prompt tokens the provider billed to create cache
  // entries; UsageSummary has no dedicated field, so count them as input.
  const usage: UsageSummary | null = hasTokens
    ? {
        inputTokens: inputTokens + cachedWriteTokens,
        outputTokens,
        cachedInputTokens: cachedReadTokens,
      }
    : null;
  const usageDetail = breakdown
    ? Object.fromEntries(
        Object.entries({
          inputTokens: breakdown.inputTokens,
          outputTokens: breakdown.outputTokens,
          cachedReadTokens: breakdown.cachedReadTokens,
          cachedWriteTokens: breakdown.cachedWriteTokens,
          thoughtTokens: breakdown.thoughtTokens,
          totalTokens: breakdown.totalTokens,
        }).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
      )
    : null;

  const previousCostUsd = usdCostAmount(input.preStatus?.usage?.cost);
  const postCostUsd = usdCostAmount(input.postStatus?.usage?.cost);
  const postCostIsStale =
    input.eventCostUsd != null &&
    previousCostUsd != null &&
    postCostUsd != null &&
    postCostUsd === previousCostUsd;
  const cumulativeCostUsd = postCostIsStale ? input.eventCostUsd : postCostUsd ?? input.eventCostUsd;
  let costUsd: number | null = null;
  if (cumulativeCostUsd != null) {
    costUsd =
      previousCostUsd != null && cumulativeCostUsd >= previousCostUsd
        ? cumulativeCostUsd - previousCostUsd
        : cumulativeCostUsd;
  }

  return { usage, usageDetail, costUsd, cumulativeCostUsd };
}

type AcpxExecutionPhase =
  | "create_runtime"
  | "ensure_session"
  | "configure_session"
  | "prepare_turn"
  | "turn";

function describeErrorDiagnostics(err: unknown): {
  errorName: string;
  acpCode: string | null;
  causeMessage: string | null;
  retryable: boolean | null;
  stackPreview: string | null;
} {
  const errorName =
    err instanceof Error ? err.name || err.constructor.name : typeof err;
  const maybeCode =
    err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : null;
  const acpCode =
    isAcpRuntimeError(err) || (maybeCode?.startsWith("ACP_") ?? false) ? maybeCode : null;
  const cause =
    err && typeof err === "object" && (err as { cause?: unknown }).cause !== undefined
      ? (err as { cause?: unknown }).cause
      : undefined;
  const causeMessage =
    cause instanceof Error
      ? cause.message
      : typeof cause === "string"
        ? cause
        : null;
  const retryable =
    err && typeof err === "object" && typeof (err as { retryable?: unknown }).retryable === "boolean"
      ? (err as { retryable: boolean }).retryable
      : null;
  const stack = err instanceof Error && typeof err.stack === "string" ? err.stack : "";
  const stackPreview = stack ? stack.split("\n").slice(0, 6).join("\n") : null;
  return { errorName, acpCode, causeMessage, retryable, stackPreview };
}

function classifyError(
  err: unknown,
  phase?: AcpxExecutionPhase,
): Pick<AdapterExecutionResult, "errorCode" | "errorMeta"> {
  const message = err instanceof Error ? err.message : String(err);
  const diagnostics = describeErrorDiagnostics(err);
  const { acpCode, errorName, causeMessage, retryable, stackPreview } = diagnostics;
  const baseMeta: Record<string, unknown> = {
    errorName,
    ...(acpCode ? { acpCode } : {}),
    ...(causeMessage ? { causeMessage } : {}),
    ...(retryable !== null ? { retryable } : {}),
    ...(stackPreview ? { stackPreview } : {}),
    ...(phase ? { phase } : {}),
  };
  // A host-generated handshake-guard error is classified by its type, never
  // by message text, and runs before the message-driven heuristics below. A
  // startup timeout or a duplex control-channel loss must report its own
  // closed code, not the generic session-identity failure `phase ===
  // "ensure_session"` would otherwise produce a few lines down.
  if (isAcpxHandshakeTimeoutError(err)) {
    return {
      errorCode: "acpx_handshake_timeout",
      errorMeta: { category: "runtime", ...baseMeta },
    };
  }
  if (isAcpxHandshakeTransportLostError(err)) {
    return {
      errorCode: "acpx_handshake_transport_lost",
      errorMeta: { category: "runtime", ...baseMeta },
    };
  }
  const lower = message.toLowerCase();
  const authLike = lower.includes("auth") || lower.includes("login") || lower.includes("credential");
  if (authLike) {
    return {
      errorCode: "acpx_auth_required",
      errorMeta: { category: "auth", ...baseMeta },
    };
  }
  const phaseCode = (() => {
    if (acpCode === "ACP_SESSION_INIT_FAILED") return "acpx_session_init_failed";
    if (acpCode === "ACP_TURN_FAILED") return "acpx_turn_failed";
    if (acpCode === "ACP_BACKEND_MISSING") return "acpx_backend_missing";
    if (acpCode === "ACP_BACKEND_UNAVAILABLE") return "acpx_backend_unavailable";
    if (phase === "ensure_session") return "acpx_session_init_failed";
    if (phase === "configure_session") return "acpx_session_config_failed";
    if (phase === "turn") return "acpx_turn_failed";
    return null;
  })();
  if (phaseCode) {
    return {
      errorCode: phaseCode,
      errorMeta: { category: acpCode ? "protocol" : "runtime", ...baseMeta },
    };
  }
  if (acpCode) {
    return {
      errorCode: "acpx_protocol_error",
      errorMeta: { category: "protocol", ...baseMeta },
    };
  }
  return {
    errorCode: "acpx_runtime_error",
    errorMeta: { category: "runtime", ...baseMeta },
  };
}

async function readChildStderrTail(input: {
  logPath: string | null;
  maxBytes?: number;
}): Promise<string | null> {
  if (!input.logPath) return null;
  const maxBytes = input.maxBytes ?? 4096;
  let handle: fs.FileHandle | null = null;
  try {
    const stat = await fs.stat(input.logPath);
    if (stat.size === 0) return null;
    handle = await fs.open(input.logPath, "r");
    const readBytes = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(readBytes);
    await handle.read(buffer, 0, readBytes, Math.max(0, stat.size - readBytes));
    const tail = buffer.toString("utf8").trim();
    return tail.length > 0 ? tail : null;
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function emitAcpxFailure(input: {
  ctx: AdapterExecutionContext;
  prepared: AcpxPreparedRuntime;
  err: unknown;
  phase: AcpxExecutionPhase;
  // Replace the err-derived message in both the stderr-tail log header and the
  // acpx.error payload. Used by the turn path to surface the self-describing
  // adapter execution timeout message instead of the raw underlying error.
  messageOverride?: string;
  // Skip the child stderr tail entirely: do not read the child stderr log, do
  // not write the `onLog` line, and do not add `childStderrTail` to the
  // `acpx.error` payload. Used by the handshake-guard failure route: the
  // child can hold `ensureSession()` open until the guard fires and write
  // chosen bytes to its own stderr first, so this route must never let those
  // sandbox-provided bytes become durable host run-log content.
  suppressChildStderrTail?: boolean;
}): Promise<{
  classified: Pick<AdapterExecutionResult, "errorCode" | "errorMeta">;
  message: string;
  childStderrTail: string | null;
}> {
  const { ctx, prepared, err, phase, messageOverride, suppressChildStderrTail } = input;
  const requestError = parseObject(err);
  const data = parseObject(requestError.data);
  const detail = typeof requestError.data === "string"
    ? requestError.data
    : asString(data.details, asString(data.message, ""));
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = messageOverride ?? (detail
    ? sanitizeTerminalSessionFailure({
      category: "unknown",
      title: rawMessage.includes(detail) ? rawMessage : `${rawMessage}\n${detail}`,
    }, prepared.env, ctx.authToken, parseObject(ctx.config.env)).title ?? "ACP request failed."
    : rawMessage);
  const classified = classifyError(err, phase);
  if (typeof requestError.code === "number" && Number.isSafeInteger(requestError.code)) {
    classified.errorMeta = { ...classified.errorMeta, rpcCode: requestError.code };
  }
  const childStderrTail = suppressChildStderrTail
    ? null
    : await readChildStderrTail({ logPath: prepared.childStderrLogPath });
  if (childStderrTail) {
    await ctx.onLog(
      "stderr",
      `[paperclip] ACPX child stderr tail (${phase}):\n${childStderrTail}\n`,
    );
  }
  await emitAcpxLog(ctx, {
    type: "acpx.error",
    message,
    phase,
    ...classified.errorMeta,
    ...(childStderrTail ? { childStderrTail } : {}),
  });
  return { classified, message, childStderrTail };
}

function isResumeFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /resume|load|not found|no session|unknown session|conversation/i.test(message);
}

// Drop staged-runtime entries the session has not touched within the warm-idle
// window, so the cache does not accumulate abandoned sessions (e.g. every time
// a config change shifts the fingerprint to a new key). The per-run copy-back
// already ran on the entry's last run's settlement `syncBack`; eviction fires
// the entry's one-time `dispose` (host staged-temp cleanup) — the only place
// the staged temp is removed now that it no longer rides the per-run teardown.
// A later run of the same session simply re-stages fresh (re-shipping into the
// still-persistent sandbox, which the inbound monotonic auth-merge keeps safe).
async function cleanupIdleStagedRuntimes(input: {
  handles: Map<string, StagedRuntimeCacheEntry>;
  locks: Map<string, Promise<unknown>>;
  now: () => number;
  idleMs: number;
}) {
  if (input.idleMs <= 0) return;
  const stale: Array<[string, StagedRuntimeCacheEntry]> = [];
  for (const entry of input.handles.entries()) {
    if (input.now() - entry[1].lastUsedAt >= input.idleMs) stale.push(entry);
  }
  for (const [key, entry] of stale) {
    const lease = await withSessionStagingLease(input.locks, key, async () => {
      const current = input.handles.get(key);
      if (current !== entry) return;
      if (input.now() - current.lastUsedAt < input.idleMs) return;
      input.handles.delete(key);
      if (entry.dispose) await entry.dispose().catch(() => {});
    });
    lease.release();
  }
}

// Persist a remote runner-backed session's staged runtime for reuse on the next
// compatible resume. Called ONLY after a clean turn, so the cache never offers a
// half-staged or failed session for reuse. Non-remote lanes carry a null
// stagedRuntime / null envDelta and are skipped.
function saveStagedRuntimeAfterCleanTurn(input: {
  handles: Map<string, StagedRuntimeCacheEntry>;
  prepared: AcpxPreparedRuntime;
  now: number;
  observabilityCompatibilityKey?: string;
}) {
  const { prepared } = input;
  if (!prepared.stagedRuntime || prepared.remoteStagingEnvDelta === null) return;
  input.handles.set(prepared.sessionKey, {
    observabilityCompatibilityKey: input.observabilityCompatibilityKey,
    stagedRuntime: prepared.stagedRuntime,
    rebindRun: prepared.remoteStagingOwner?.rebindRun,
    envDelta: prepared.remoteStagingEnvDelta,
    teardown: prepared.remoteStagingOwner?.teardown ?? prepared.remoteManagedHomeTeardown,
    dispose: prepared.remoteStagingOwner?.dispose ?? prepared.remoteStagingDispose,
    lastUsedAt: input.now,
  });
}

// Drop the staged-runtime entry a finished run owns and release its host-side
// staged resources. Two guards make this safe under overlapping runs of the same
// session key (PR 3 fix — "Concurrent Runs Corrupt Cache Ownership"):
//   1. Ownership guard: only delete the map entry when it is still the exact
//      staged runtime THIS run installed/reused (object identity). A concurrent
//      run that installed a different clean entry keeps it — a failed run can no
//      longer evict another run's good cache entry.
//   2. `dispose` is fired for THIS run's own staged resources regardless, so a
//      failed/cancelled run always frees its own staged temp. `dispose` is
//      idempotent, so a shared closure re-fired across a reuse chain is safe.
async function discardStagedRuntime(input: {
  handles: Map<string, StagedRuntimeCacheEntry>;
  prepared: AcpxPreparedRuntime;
}): Promise<void> {
  const { handles, prepared } = input;
  await releaseStagedRuntimeEntry({
    handles,
    sessionKey: prepared.sessionKey,
    stagedRuntime: prepared.stagedRuntime,
    dispose: prepared.remoteStagingDispose,
  });
}

// Ownership-guarded removal + dispose for a staged-runtime cache entry a run owns.
// Shared by `discardStagedRuntime` (clean-run drop) and the partial-bring-up
// rollback so both release a borrowed entry the same way:
//   1. Delete the map entry ONLY when it still holds the exact staged runtime this
//      run installed or reused (object identity). A concurrent run that replaced
//      the entry with its own keeps it.
//   2. Fire this run's own one-time host staged-temp dispose regardless. The
//      dispose closure is idempotent, so a shared closure re-fired across a reuse
//      chain is safe.
async function releaseStagedRuntimeEntry(input: {
  handles: Map<string, StagedRuntimeCacheEntry>;
  sessionKey: string;
  stagedRuntime: PreparedAdapterExecutionTargetRuntime | null;
  dispose: (() => Promise<void>) | null;
}): Promise<void> {
  const { handles, sessionKey, stagedRuntime, dispose } = input;
  const existing = handles.get(sessionKey);
  if (existing && stagedRuntime && existing.stagedRuntime === stagedRuntime) {
    handles.delete(sessionKey);
  }
  if (dispose) await dispose().catch(() => {});
}

// Per-`sessionKey` async lease: chains each caller after the previous one so
// the stage-or-reuse decision for a session runs serially, then keeps the
// lease held until the active turn finishes and bridge cleanup runs. That means
// overlapping runs of the same session can never stage fresh into the same
// remote workspace while a prior turn is still using it: the loser waits, then
// re-checks the cache before deciding to reuse or re-stage.
async function withSessionStagingLease<T>(
  locks: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<{ value: T; release: () => void }> {
  const prev = locks.get(key) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  // The next waiter's `prev` is this promise; it settles only once we release
  // the gate below, so callers run one at a time.
  const mine: Promise<unknown> = prev.then(() => gate);
  locks.set(key, mine);
  await prev.catch(() => {});
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseGate();
    // GC the lock if no later caller has chained after us.
    if (locks.get(key) === mine) locks.delete(key);
  };
  try {
    return { value: await fn(), release };
  } catch (error) {
    if (!released) release();
    throw error;
  }
}

function clearWarmHandleTimer(entry: RuntimeCacheEntry) {
  if (!entry.cleanupTimer) return;
  clearTimeout(entry.cleanupTimer);
  entry.cleanupTimer = undefined;
}

async function closeWarmHandle(input: {
  handles: Map<string, RuntimeCacheEntry>;
  key: string;
  entry: RuntimeCacheEntry;
  reason: string;
  discardPersistentState?: boolean;
}) {
  if (input.handles.get(input.key) === input.entry) {
    input.handles.delete(input.key);
  }
  clearWarmHandleTimer(input.entry);
  const stopped = await input.entry.runtime.close({
    handle: input.entry.handle,
    reason: input.reason,
    discardPersistentState: input.discardPersistentState ?? false,
  }).then(() => true, () => false);
  flushChildStderr(input.entry.childStderrState);
  return stopped;
}

function warmHandleMatches(
  entry: RuntimeCacheEntry | undefined,
  runtime: AcpRuntime,
  handle: AcpRuntimeHandle,
): boolean {
  return entry !== undefined && entry.runtime === runtime && entry.handle === handle;
}

/** The stable name of the one root span for a sandbox bring-up. It is a fixed
 * low-cardinality constant, never derived from run/user data. */
const STARTUP_ROOT_SPAN_NAME = "sandbox.startup";

/** The shared batch tag for the two parallel bridge steps. It is a fixed
 * low-cardinality literal, so it marks the two spans as one batch without
 * carrying run or user data. */
const STARTUP_BRIDGE_BATCH = "bridge";

/**
 * Open the one root span for a sandbox bring-up and return its parent-context
 * token plus a guarded `end`. The span parents to the run root span through
 * `runParentContext`, so `sandbox.startup` becomes a child of `task.run`. The
 * span then parents every startup boundary span in turn: the engine forwards
 * `parentContext` to each `measureStartupStep` call. The `end` closure runs at
 * most once (bring-up complete OR a bring-up failure) and swallows every tracer
 * error, so observability never changes startup control flow. With no injected
 * trace context, the tracer is a no-op and the span is a no-op.
 */
function openStartupRootSpan(
  tracing: StartupTraceContext,
  nowMs: () => number,
  // The run root span parent context. `sandbox.startup` opens as a child of it,
  // so the whole bring-up parents to `task.run`. It is an opaque token here.
  runParentContext: StartupSpanContext,
  // Return the final root-span numbers and context at end time. The work sum
  // and the cold-start flag are known only after the bring-up runs, so the
  // caller reads them lazily here.
  finalize: () => { workMs: number; context: SandboxRootSpanContext },
): {
  parentContext: StartupSpanContext;
  end: (failed: boolean) => void;
} {
  let span: StartupSpan;
  try {
    span = tracing.tracer.startSpan(STARTUP_ROOT_SPAN_NAME, undefined, runParentContext);
  } catch {
    span = NOOP_STARTUP_SPAN;
  }
  let parentContext: StartupSpanContext;
  try {
    parentContext = tracing.contextWithSpan(span);
  } catch {
    parentContext = undefined;
  }
  const startedAtMs = nowMs();
  let ended = false;
  return {
    parentContext,
    end: (failed: boolean) => {
      if (ended) return;
      ended = true;
      try {
        // The root span records its own wall time, the step-work sum, and the
        // bounded context. `setSandboxRootSpanAttributes` sets only the closed
        // allowlist, so no raw id or image reference rides the span.
        const { workMs, context } = finalize();
        setSandboxRootSpanAttributes(span, { wallMs: nowMs() - startedAtMs, workMs }, context);
        // `2` is `SpanStatusCode.ERROR`. `adapter-utils` stays OTel-free, so it
        // uses the numeric value that a real injected span reads as the error
        // status.
        if (failed) span.setStatus({ code: 2 });
        span.end();
      } catch {
        // Observability must not change startup control flow.
      }
    },
  };
}

/** The stable name of the one root span for a whole run. It is a fixed
 * low-cardinality constant, never derived from run or user data. */
const RUN_ROOT_SPAN_NAME = "task.run";

/** The stable name of the one span for the agent turn. It is a fixed
 * low-cardinality constant, never derived from run or user data. The turn span
 * is a child of the run root span. */
const TURN_SPAN_NAME = "agent.turn";

/** The attribute prefix for the run root span. It groups the run-level span
 * attributes under one namespace, the same shape as the sandbox startup
 * prefix. */
const RUN_ROOT_SPAN_ATTR_PREFIX = "paperclip.task.run.";

/** The attribute prefix for the agent turn span. It groups the turn-level span
 * attributes under one namespace, the same shape as the run root prefix. */
const TURN_SPAN_ATTR_PREFIX = "paperclip.agent.turn.";

/** Map a run id to a non-reversible 12-hex hash for a span attribute. The raw
 * run id never rides a span; only this hash does. This mirrors the id-hash rule
 * that `clampSpanLabel` uses for the startup ids. */
function hashRunId(runId: string): string {
  return createHash("sha256").update(runId).digest("hex").slice(0, 12);
}

/**
 * Open the one root span for a whole run and return its parent-context token
 * plus a guarded `end`. The run root span is the trace root: the sandbox
 * bring-up span (`sandbox.startup`) parents to it, so the engine forwards
 * `parentContext` into `openStartupRootSpan`. The `end` closure runs at most
 * once and swallows every tracer error, so observability never changes run
 * control flow. With no injected trace context the tracer is a no-op and the
 * span is a no-op.
 *
 * The span carries only a bounded, non-reversible run-id hash and its own wall
 * time. It never carries the prompt, the command, or any user text, so no raw
 * run text rides the span. This follows the same allowlist rule as
 * `openStartupRootSpan`.
 */
function openRunRootSpan(
  tracing: StartupTraceContext,
  nowMs: () => number,
  runId: string,
): {
  parentContext: StartupSpanContext;
  end: (failed: boolean) => void;
} {
  let span: StartupSpan;
  try {
    span = tracing.tracer.startSpan(RUN_ROOT_SPAN_NAME);
  } catch {
    span = NOOP_STARTUP_SPAN;
  }
  let parentContext: StartupSpanContext;
  try {
    parentContext = tracing.contextWithSpan(span);
  } catch {
    parentContext = undefined;
  }
  const startedAtMs = nowMs();
  let ended = false;
  return {
    parentContext,
    end: (failed: boolean) => {
      if (ended) return;
      ended = true;
      try {
        // The run id rides only as a non-reversible short hash, never as the raw
        // id. The wall time is a plain duration. No raw run text rides the span.
        span.setAttribute(`${RUN_ROOT_SPAN_ATTR_PREFIX}run_id`, hashRunId(runId));
        span.setAttribute(`${RUN_ROOT_SPAN_ATTR_PREFIX}wall_ms`, nowMs() - startedAtMs);
        // `2` is `SpanStatusCode.ERROR`. `adapter-utils` stays OTel-free, so it
        // uses the numeric value that a real injected span reads as the error
        // status.
        if (failed) span.setStatus({ code: 2 });
        span.end();
      } catch {
        // Observability must not change run control flow.
      }
    },
  };
}

/**
 * Open the one span for the agent turn and return its parent-context token plus
 * a guarded `end`. The span parents to the run root span through
 * `runParentContext`, so `agent.turn` becomes a child of `task.run`. The
 * executor holds the returned `parentContext` for later exec parenting. The
 * `end` closure runs at most once and swallows every tracer error, so
 * observability never changes turn control flow. With no injected trace context
 * the tracer is a no-op and the span is a no-op.
 *
 * The span carries only its own wall time. It never carries the prompt, the
 * command, or any user text, so no raw run text rides the span. This follows the
 * same allowlist rule as `openStartupRootSpan`.
 */
function openTurnSpan(
  tracing: StartupTraceContext,
  nowMs: () => number,
  // The run root span parent context. `agent.turn` opens as a child of it, so
  // the turn parents to `task.run`. It is an opaque token here.
  runParentContext: StartupSpanContext,
): {
  parentContext: StartupSpanContext;
  end: (failed: boolean) => void;
} {
  let span: StartupSpan;
  try {
    span = tracing.tracer.startSpan(TURN_SPAN_NAME, undefined, runParentContext);
  } catch {
    span = NOOP_STARTUP_SPAN;
  }
  let parentContext: StartupSpanContext;
  try {
    parentContext = tracing.contextWithSpan(span);
  } catch {
    parentContext = undefined;
  }
  const startedAtMs = nowMs();
  let ended = false;
  return {
    parentContext,
    end: (failed: boolean) => {
      if (ended) return;
      ended = true;
      try {
        // The wall time is a plain duration. No raw run text rides the span.
        span.setAttribute(`${TURN_SPAN_ATTR_PREFIX}wall_ms`, nowMs() - startedAtMs);
        // `2` is `SpanStatusCode.ERROR`. `adapter-utils` stays OTel-free, so it
        // uses the numeric value that a real injected span reads as the error
        // status.
        if (failed) span.setStatus({ code: 2 });
        span.end();
      } catch {
        // Observability must not change turn control flow.
      }
    },
  };
}

export function createAcpxEngineExecutor(deps: AcpxEngineExecutorOptions = {}) {
  const createRuntime = deps.createRuntime
    ?? ((options: PaperclipAcpRuntimeOptions) => {
      assertNoHostAcpxAuthEnvironment();
      const { getRuntimeParentContext: _parentContext, ...acpx } = stockAcpRuntimeOptions(options);
      return createAcpRuntime(acpx);
    });
  const now = deps.now ?? (() => Date.now());
  const duplexLossCancelDeadlineMs = deps.duplexLossCancelDeadlineMs ?? ACPX_DUPLEX_LOSS_CANCEL_DEADLINE_MS;
  const stalledToolCheckIntervalMs = deps.stalledToolCheckIntervalMs ?? ACPX_STALLED_TOOL_CHECK_INTERVAL_MS;
  const warmHandles = deps.warmHandles ?? defaultWarmHandles;
  const stagedRuntimes = deps.stagedRuntimes ?? defaultStagedRuntimes;
  const stagingLocks = deps.stagingLocks ?? defaultStagingLocks;
  const engine = resolveEngineSettings(deps);

  return async function executeAcpxEngine(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
    let billingIdentity: AcpxEngineBillingIdentity | null = null;
    try {
      billingIdentity = (await deps.resolveBillingIdentity?.(ctx)) ?? null;
    } catch {
      billingIdentity = null;
    }
    const billingFields = {
      provider: billingIdentity?.provider ?? "acpx",
      ...(billingIdentity?.biller ? { biller: billingIdentity.biller } : {}),
      billingType: billingIdentity?.billingType ?? ("unknown" as const),
      pricingContext: undefined as AdapterExecutionResult["pricingContext"],
    };
    const warmIdleMs = asNumber(ctx.config.warmHandleIdleMs, DEFAULT_ACP_ENGINE_WARM_HANDLE_IDLE_MS);
    // The host run site owns the warm-handle store on this run. It operates over
    // the engine's persistent `warmHandles` map, so a warm runtime stays live for
    // the next compatible resume. The store arms the per-entry idle timer on a
    // warm save, sweeps idle entries at run start, and closes a released entry
    // through `closeWarmEntry`. The run reads `warmHandleIdleMs` per run, so the
    // site takes this run's bound.
    const hostSite = createHostRunSite({
      warmHandles,
      now,
      idleMs: warmIdleMs,
      closeWarmEntry: async (entry) => {
        await entry.runtime
          .close({ handle: entry.handle, reason: "paperclip idle cleanup", discardPersistentState: false })
          .catch(() => {});
        flushChildStderr(entry.childStderrState);
      },
    });
    const hostStore = hostSite.reuse();
    // The `task.run` and `sandbox.startup` spans must not cover a local or SSH
    // run: those runs have no sandbox, so they stay out of sandbox telemetry.
    // Open a real root span only when the target is a remote sandbox and the
    // server injected a trace context; every other target forces the no-op
    // trace context, so the whole span path stays inert.
    const startupExecutionTarget = readAdapterExecutionTarget({
      executionTarget: ctx.executionTarget,
      legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
    });
    const sandboxTarget =
      startupExecutionTarget?.kind === "remote" && startupExecutionTarget.transport === "sandbox"
        ? startupExecutionTarget
        : null;
    const targetsRemoteSandbox = sandboxTarget !== null;
    const reuseEvents: import("../types.js").AdapterRuntimeEvent[] = [];
    const onReuseEvent: NonNullable<AdapterExecutionContext["onEvent"]> = async event => {
      reuseEvents.push(event);
      await ctx.onEvent?.(event);
    };
    let providerLaunchCount: number | null = null;
    let reusedProviderProcess = false;
    let providerProcessReason: StartupReuseReason = "evidence_missing";
    const tracing =
      targetsRemoteSandbox && ctx.startupTraceContext
        ? ctx.startupTraceContext
        : NOOP_STARTUP_TRACE_CONTEXT;
    // Open the one run root span at the engine first line, before any bring-up
    // work. It is the trace root for the whole run: the sandbox bring-up and the
    // agent turn parent to it. The engine forwards its parent context into the
    // startup span. `runRootSpan.end` runs exactly once, in the `finally` below,
    // on every return and on a throw.
    const runRootSpan = openRunRootSpan(tracing, now, ctx.runId);
    // Hold the current-run parent-context token for the whole run. It starts as
    // the `task.run` token, switches to the `agent.turn` token during the turn,
    // and switches back to the `task.run` token after the turn. It is never
    // `undefined` while the run is live. The holder is a run-scoped local, so two
    // concurrent runs in one host process keep separate tokens. A detached exec
    // reads it through `getRuntimeParentContext` to parent to the live span.
    let currentRunParentContext: StartupSpanContext | undefined = runRootSpan.parentContext;
    const getRuntimeParentContext = (): StartupSpanContext | undefined => currentRunParentContext;
    // Wrap each unit of bridge run-time work (one outbound ACP message, one poll
    // tick, one callback request) in its own named span, parented to the live run
    // span. The runner reads the run parent per call through
    // `getRuntimeParentContext`, so a wrapper span always parents to the current
    // run span. On a no-op trace context the runner opens no real span.
    const runRuntimeSpan = createRuntimeSpanRunner(tracing, getRuntimeParentContext);
    // Wrap the host workspace tarball build in one `pack` span. This runner
    // parents each span to the ACTIVE startup step (not the run span), so the
    // `pack` span nests under the `stage.sync` step that runs the staging seam.
    // The staging seam runs inside `stage.sync`'s measured step, so
    // `getActiveStepContext()` returns that step's child context at pack time.
    // On a no-op trace context the runner opens no real span.
    const runStageSpan = createRuntimeSpanRunner(
      tracing,
      () => getActiveStepContext()?.parentContext,
    );
    // `runFailed` marks the run root span status at end time. It stays `true`
    // until the run reaches a clean completed turn, so every failure and every
    // early exit closes the span with error status.
    let runFailed = true;
    // The run's per-session staging lease release. `buildRuntime` returns it on
    // `prepared` after it acquires the lease; the startup step captures it here so
    // the run root `finally` can release it as the final settlement act. It stays
    // null on the host lane (no staging) and on a build failure (where
    // `buildRuntime` already released its own partial lease).
    let releaseStagingLease: (() => void) | null = null;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let removeStopListener: (() => void) | undefined;
    // Unregisters the sandbox duplex bridge's loss listener (below, in
    // `stepTurnStart`). Set only on a sandbox target whose bridge exposes
    // `onLoss`; stays undefined everywhere else, so the cleanup call is a
    // no-op there.
    let removeLossListener: (() => void) | undefined;
    // Bounds the wait after a latched terminal duplex loss so a silent agent
    // cannot hold the run open on the cooperative `turn.cancel()` request
    // alone. `stepTurnStart` arms `lossDeadlineTimer` the moment a loss
    // latches; it stays undefined everywhere else, so the cleanup call below
    // is a no-op there. `stepEventRelay` races the turn against
    // `lossDeadline` and, once it fires, ends the event drain and hands
    // `turnFinalize` a host-built terminal instead of the agent's.
    let lossDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let lossDeadlineTripped = false;
    let resolveLossDeadline: (() => void) | undefined;
    const lossDeadline = new Promise<void>((resolve) => {
      resolveLossDeadline = resolve;
    });
    // Set when the stalled-tool watchdog (armed in `stepTurnStart`) ends the
    // turn: the closed ACP kind of the silent tool call and how long it went
    // without an update. The watchdog cancels the turn and arms the same
    // fail-fast deadline as a duplex loss.
    // `permissionRequested` says whether the agent's permission request for
    // that call reached the host. It records receipt only, not that the reply
    // reached the agent, so it separates a call stalled before its request
    // arrived from one stalled on the return trip or after the decision;
    // `pendingPermissionRequested` counts the pending calls whose request did.
    let stalledTool: {
      kind: string;
      silentMs: number;
      permissionRequested: boolean;
      pendingPermissionRequested: number;
      settledSameKind: number;
      settledSameKindPermissionRequested: number;
    } | null = null;
    let stalledToolTimer: ReturnType<typeof setInterval> | undefined;
    let forcedStop = false;
    let runtimeStopConfirmed = false;
    let safeInterruptedSession = false;
    let preserveInterruptedSession = false;
    const interruptionTools = new Map<string, { kind?: string; status?: string; firstSeenAt?: number; lastUpdateAt?: number }>();
    // Tool call ids whose permission request reached the host. The request can
    // arrive before the relay sees the call's `tool_call` event, so it is kept
    // apart from `interruptionTools`.
    const permissionRequestedToolCallIds = new Set<string>();
    let incompleteToolInventory = false;
    try {
      await ctx.onCancellationReady?.();
      if (ctx.signal?.aborted) return {
        exitCode: null, signal: null, timedOut: false,
        errorCode: "cancelled", errorMessage: "Stopped before provider startup",
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        resultJson: { executionCancellation: { state: "acknowledged", acknowledgedAt: new Date().toISOString(), forced: false } },
      };
      await emitStartupReuse(onReuseEvent, "environment", environmentStartupReuse(startupExecutionTarget));
      // ACPX has no separate native Runner process. Its runtime object is not
      // evidence that a provider process or a staged workspace was reused.
      await emitStartupReuse(onReuseEvent, "runner", { state: "not_applicable", reason: "not_applicable" });
      if (!startupExecutionTarget || startupExecutionTarget.kind === "local") {
        await emitStartupReuse(onReuseEvent, "workspace", { state: "not_applicable", reason: "not_applicable" });
      }
      // Evict idle staged runtimes BEFORE building the runtime, since buildRuntime
      // consults the staged cache to decide whether a compatible resume may reuse
      // an already-staged runtime — an expired entry must not be reused.
      await cleanupIdleStagedRuntimes({
        handles: stagedRuntimes,
        locks: stagingLocks,
        now,
        idleMs: warmIdleMs,
      });
      // The sum of the step wall times. The root span records it as `root.work_ms`
      // and the difference from its own wall time as `root.diff_ms` (the overlap
      // the parallel steps saved). Every step reports its wall time through
      // `onWallMs`; a skipped step adds zero.
      let stepWallSumMs = 0;
      const rootSpan = openStartupRootSpan(tracing, now, runRootSpan.parentContext, () => {
        const warmth = summarizeStartupReuse(reuseEvents).warmth;
        return {
          workMs: stepWallSumMs,
          context: {
            warmth,
            coldStart: warmth === "cold" ? true : warmth === "warm" ? false : undefined,
          // The provider key and the lease id are the only low-cardinality
          // context values this provider-agnostic layer holds. The region, the
          // image id, and the sandbox id are not threaded here, so the root span
          // omits them (fail open). The lease id rides only as a hash.
            provider: sandboxTarget?.providerKey ?? undefined,
            leaseId: sandboxTarget?.leaseId ?? undefined,
          },
        };
      });
      const spanParent: Pick<
        StartupStepMeasureOptions,
        "tracer" | "parentContext" | "contextWithSpan" | "onWallMs"
      > = {
        tracer: tracing.tracer,
        parentContext: rootSpan.parentContext,
        // Each step uses this to publish its own child context, so an inner exec
        // span parents to the step span, not to the root.
        contextWithSpan: (span) => tracing.contextWithSpan(span),
        // Accumulate each step wall time into the root work sum.
        onWallMs: (wallMs) => {
          stepWallSumMs += wallMs;
        },
      };
      // `startupFailed` drives the sandbox.startup span end status. It stays true
      // until the bring-up establishes a session handle. The one `finally` below
      // ends the span exactly once, on every return and on every throw.
      let startupFailed = true;
      // `buildRuntimeSettled` marks that buildRuntime returned. A failure before it
      // settled has nothing to settle here; a failure after it settled routes
      // through the create_runtime handler below.
      let buildRuntimeSettled = false;
      // The bring-up assigns these. The turn and teardown paths read them after
      // the sandbox.startup span closes, so they are declared here.
      let prepared!: AcpxPreparedRuntime;
      let runtime!: AcpRuntime;
      let sessionHandle!: AcpRuntimeHandle;
      let childStderrState!: ChildStderrState;
      let processIdentitySink!: AcpxProcessIdentitySink;
      let resumedSession = false;
      let clearSession = false;
      let referencedProjectStagingFailuresField:
        | { referencedProjectStagingFailures: Array<{ projectId: string; error: string }> }
        | Record<string, never> = {};
      // Set only when the settlement sync-back reports a failed workspace
      // restore. `reproduceResult` merges this into the returned result's
      // `resultJson`, so a clean run adds no new key. The run's exit code and
      // status stay exactly what the turn produced — this is a signal, not an
      // outcome change.
      let workspaceRestoreFailureField:
        | { workspaceRestoreFailure: WorkspaceRestoreFailureCode; workspaceRestoreDiagnostic?: WorkspaceRestoreDiagnostic }
        | Record<string, never> = {};
      // The one settlement step name whose error can be the same workspace-
      // restore failure the adapter teardown closure already classifies (a
      // caught error from `syncBackManagedHome`). The closure already
      // sanitizes its own `onLog` line; this is a second, independent layer,
      // so a defect in that closure (or a future call site that forgets to
      // sanitize) still cannot put a raw `Error.message` — and the host path
      // or process id it can carry — on the run log.
      const SYNC_BACK_SETTLEMENT_STEP = "settlement-sync_back";
      const recordTeardownError = async (step: string, teardownErr: unknown) => {
        const reason =
          step === SYNC_BACK_SETTLEMENT_STEP
            ? describeWorkspaceRestoreFailure(classifyWorkspaceRestoreFailure(teardownErr))
            : teardownErr instanceof Error
              ? teardownErr.message
              : String(teardownErr);
        await withAdapterExecutionPhase(ctx, "phase_reporting", () => ctx
          .onLog("stderr", `[paperclip] ACPX teardown step "${step}" failed: ${reason}\n`)
          .catch(() => {}));
      };
      // Emit one per-phase timing run-log event. It is not an OpenTelemetry
      // export and it is not a Telemetry event: it carries the phase name
      // (from the closed allowlist), the wall time, and the outcome, and
      // never a command, a path, an environment value, or an identifier. A
      // failure to emit this event never fails the run.
      const emitPhase = (phase: string, startMs: number, outcome: "ok" | "failed"): Promise<void> =>
        emitRunPhaseTiming(ctx, phase, now() - startMs, outcome);
      // Time a settlement step and emit its phase timing on every path. A step
      // error still emits `failed` before it re-throws to the Phase 3 error policy.
      const timedPhase = async (phase: AdapterExecutionPhase, run: () => Promise<void> | void): Promise<void> => {
        const start = now();
        try {
          await withAdapterExecutionPhase(ctx, phase, run);
        } catch (error) {
          await withAdapterExecutionPhase(ctx, "phase_reporting", () => emitPhase(phase, start, "failed"));
          throw error;
        }
        await withAdapterExecutionPhase(ctx, "phase_reporting", () => emitPhase(phase, start, "ok"));
      };
      // The turn the run started. It is hoisted to the run scope so the settlement
      // `endSession` step can cancel a running turn before it closes the runtime
      // (the cancel-before-close order). The turn wrapper assigns it in `turnStart`.
      let activeTurn: AcpRuntimeTurn | null = null;
      // Receives this turn's typed AIR failure, read from its prompt response `_meta`.
      let activeTurnFailureHandler: (failure: AcpxTerminalSessionFailure) => void = () => {};
      let terminalFailureClassification: AcpxTerminalFailureClassification | null = null;
      let terminalSessionFailure: AcpxTerminalSessionFailureDiagnostic | null = null;
      // How the settlement `endSession` step must release the runtime for the path
      // this run took. Each exit path that acquired the runtime records it before it
      // returns; a build or create-runtime failure never registers the runtime, so
      // the step no-ops on the empty slot and this stays null.
      let runtimeSettlement: RuntimeSettlementPlan | null = null;
      // True only when a handshake-guard rejection (a startup timeout or a
      // duplex transport loss) abandoned an `ensureSession` call. It tells the
      // settlement `endSession` step to defer the close to `handshakeFence`
      // when no late handle has arrived yet, instead of closing the synthetic
      // placeholder itself — closing both would close the same session twice.
      let handshakeAbandoned = false;
      // The one owner of an abandoned `ensureSession` promise for this run. See
      // `HandshakeAbandonmentFence` above for the state machine.
      const handshakeFence = new HandshakeAbandonmentFence();
      // A synthetic close handle from the prepared identity, for a close that has no
      // established session handle (a cold `ensureSession` throw or a missing
      // handle). `runtime.close` reads the session key and the runtime session name.
      const syntheticCloseHandle = (): AcpRuntimeHandle => ({
        sessionKey: prepared.sessionKey,
        backend: prepared.acpxAgent,
        runtimeSessionName: prepared.sessionKey,
      });
      // The run coordinator owns the one ledger for the attempt. The engine
      // creates it here, passes it into `buildRuntime` (the sandbox site registers
      // what it acquires into it), and hands it to `runAttempt` as the plan
      // ledger. The turn and settlement code still runs inline in the step
      // wrappers below; Phases 21-22 move it into its own modules.
      const runResourceLedger = createRunResourceLedger();
      // The step wrappers build the external result inline (today's behavior) and
      // record it here; the coordinator reproduces it after settlement. An empty
      // consumed set satisfies the `settle` result shape without claiming the run
      // ledger, because the inline teardown reads `prepared.*`, not the ledger, in
      // this phase.
      let capturedResult: AdapterExecutionResult | null = null;
      const emptyConsumed = createRunResourceLedger().takeForSettlement();
      // Build the `settle` startup result for a pre-turn failure. The step wrapper
      // already recorded the external result and ran the inline teardown; this
      // carries only the routing kind and the cause for the coordinator.
      const settleFor = (phase: PreTurnFailedCause["phase"], error: unknown): StartupResult => ({
        kind: "settle",
        cause: {
          kind: "pre_turn_failed",
          phase,
          error: error instanceof Error ? error : new Error(String(error)),
        },
        resources: emptyConsumed,
      });
      // The startup step: bring up the runtime, establish the session, and apply
      // the session config. It returns `ready` on success, `settle` on a pre-turn
      // failure after the ledger acquired resources, and throws on a build failure
      // or a partial-bridge failure (the coordinator owns that rollback).
      const startup = async (): Promise<StartupResult> => {
       try {
        // Publish the `sandbox.startup` context to the runtime-parent store for
        // the whole bring-up. A startup-body exec that runs outside a measured
        // step reads this token and parents its span to `sandbox.startup`, not to
        // a detached root. A measured step nests its own `activeStepContextStorage`
        // run inside this wrap and overrides the store, so an in-step exec still
        // parents to its step span. On a local or SSH target
        // `spanParent.parentContext` is a no-op token, so the wrap is inert.
        const startupCancellation = cancellableSandboxStartup(ctx);
        try {
          prepared = await runWithRuntimeParent(spanParent.parentContext, () =>
            buildRuntime({
              ctx: startupCancellation.context,
              onWorkspaceReuse: (reused, compatible) => emitStartupReuse(onReuseEvent, "workspace", {
                state: reused ? "reused" : "fresh",
                reason: reused ? "verified_reuse" : compatible ? "cache_miss" : "identity_mismatch",
              }),
              engine,
              deps,
              ledger: runResourceLedger,
              stagedIdleMs: warmIdleMs,
              spanParent,
              getRuntimeParentContext,
              runtimeSpan: runRuntimeSpan,
              stageRuntimeSpan: runStageSpan,
            }),
          );
          buildRuntimeSettled = true;
          billingFields.pricingContext = prepared.fastMode ? { serviceTier: "fast" } : undefined;
          // Capture acquired resources before the cancellation boundary so the
          // normal settlement path also releases a just-completed build.
          releaseStagingLease = prepared.sessionStagingLeaseRelease;
        } finally {
          await startupCancellation.finish();
        }
        // Per-project staging outcomes for the referenced (mentioned) projects, surfaced back to the
        // server on the run result. A referenced project that failed to stage into the sandbox is a
        // first-class, counted failure in the requested-vs-synced observability, not only a warning. The
        // list is empty on a local target, on a transport that does not stage referenced projects, or
        // when every staged referenced project succeeded, so the spread adds the field only when there
        // is a failure to report.
        const referencedProjectStagingFailures = (
          prepared.stagedRuntime?.additionalSourceFailures ?? []
        ).map((failure) => ({ projectId: failure.projectId, error: failure.error }));
        referencedProjectStagingFailuresField =
          referencedProjectStagingFailures.length > 0 ? { referencedProjectStagingFailures } : {};
        // Write one run-log line per failure, so a reader of the run log alone sees
        // each dropped referenced project and its reason. The run continues without
        // the failed project (per-project failure isolation). Goes to stderr: the
        // acpx stdout log stream carries machine-parseable JSON event payloads.
        for (const failure of referencedProjectStagingFailures) {
          await ctx.onLog(
            "stderr",
            `[paperclip] Referenced project ${failure.projectId} failed to stage; the run continues without it: ${failure.error}\n`,
          );
        }
        // State the effective wall-clock timeout and its source up front so a
        // later timeout is diagnosable from the run log alone. Goes to stderr:
        // the acpx stdout log stream carries JSON acpx.* event payloads and must
        // stay machine-parseable line by line.
        await ctx.onLog(
          "stderr",
          `[paperclip] ${formatAdapterExecutionTimeoutStartLogLine(prepared.timeoutResolution)}\n`,
        );
        await hostStore.evictIdle(now());

        const previousParams = parseObject(ctx.runtime.sessionParams);
        const canResume = isCompatibleSession(previousParams, prepared);
        const resumeSessionId = canResume ? asString(previousParams.acpSessionId, "") || undefined : undefined;
        // Borrow the warm entry without removing it, so an overlapping run of the
        // same session still sees it. The borrow clears the entry's idle timer, so
        // the reused runtime cannot expire under its own timer while this run uses
        // it (today's `clearWarmHandleTimer(cached)` after the reuse decision).
        let cached = canResume ? hostStore.borrow(prepared.sessionKey) : undefined;
        providerProcessReason = canResume ? "cache_miss" : Object.keys(previousParams).length ? "identity_mismatch" : "created";
        if (cached && (cached.observabilityCompatibilityKey !== ctx.observability?.compatibilityKey || ctx.context.refreshTools === true
          || asString(previousParams.mcpFingerprint, "") !== shortHash(prepared.mcpIdentity)
          // MCP bearer credentials are run-scoped, even for an unchanged catalog.
          || prepared.mcpServers.length > 0)) {
          providerProcessReason = cached.observabilityCompatibilityKey !== ctx.observability?.compatibilityKey
            ? "configuration_changed" : "tools_changed";
          await hostStore.discard(prepared.sessionKey);
          cached = undefined;
        }
        childStderrState = cached?.childStderrState ?? { logPath: null, pendingLiveLine: "" };
        processIdentitySink = cached?.processIdentitySink ?? {
          current: ctx.onSpawn,
          latest: null,
        };
        // ACPX runtimes can stay warm across heartbeat runs. Keep the callback
        // target mutable so a later agent respawn records identity on the current
        // heartbeat instead of the run that originally created the runtime.
        processIdentitySink.current = ctx.onSpawn;
        processIdentitySink.launchEnvironment = prepared.env;
        // The process-session bridge starts its provider inside the sandbox.
        // ACPX observes only the host relay on that lane, so neither its spawn
        // callback nor a cached relay establishes physical provider reuse.
        const observesProviderProcess = !prepared.processSessionBridge;
        providerLaunchCount = observesProviderProcess ? 0 : null;
        reusedProviderProcess = observesProviderProcess && Boolean(cached?.handle);
        processIdentitySink.onLaunch = observesProviderProcess
          ? () => { providerLaunchCount = (providerLaunchCount ?? 0) + 1; }
          : undefined;
        flushChildStderr(childStderrState);
        childStderrState.logPath = prepared.childStderrLogPath;
        const persistedRuntimeStore = createRuntimeStore({ stateDir: prepared.stateDir });
        // Resume with this run's launch environment; keep it out of the saved
        // conversation record without mutating the live runtime's options.
        const runtimeStore = createEphemeralSessionEnvironmentStore(persistedRuntimeStore, prepared.env);
        const launchSink = processIdentitySink;
        const runtimeOptions: PaperclipAcpRuntimeOptions = {
          cwd: prepared.cwd,
          // Host-only spawn cwd for the relay proxy on the remote process-session
          // lane; `undefined` elsewhere so acpx falls back to `cwd` (byte-identical).
          // The advertised `session/new` cwd (`prepared.cwd` = `remoteCwd`) and the
          // fingerprint / compat key are unaffected — this redirects ONLY the host
          // `spawn()` `chdir`, not the in-sandbox data path.
          spawnCwd: prepared.hostSpawnCwd,
          sessionStore: runtimeStore,
          agentRegistry: prepared.agentRegistry,
          permissionMode: prepared.permissionMode,
          nonInteractivePermissions: prepared.nonInteractivePermissions,
          mcpServers: prepared.mcpServers,
          timeoutMs: prepared.timeoutSec > 0 ? prepared.timeoutSec * 1000 : undefined,
          // Scope ACPX runtime verbose logs to the claude agent only. Codex
          // and custom agents already emit their own per-tool output and don't
          // benefit from doubling the log volume.
          verbose: prepared.acpxAgent === "claude",
          // The engine passes a complete, sanitized launch environment. ACPX
          // must not merge the Paperclip server's ambient environment back in
          // when it spawns the provider child, so the spawn uses exactly it.
          agentEnvironment: () => launchSink.launchEnvironment ?? {},
          // ACPX enables Grok's API-key login only when the agent would inherit
          // XAI_API_KEY; the server's own key must never qualify.
          agentProcessEnvBlock: ["XAI_API_KEY"],
          // ACP agents that support it report terminal failures as typed AIR metadata.
          clientCapabilities: typedSessionFailureClientCapabilities(),
          // Observe permission requests without deciding them: returning
          // undefined leaves the decision to ACPX's permission-mode resolver.
          onPermissionRequest: async (request) => {
            const toolCallId = request.raw?.toolCall?.toolCallId;
            if (typeof toolCallId === "string" && toolCallId) permissionRequestedToolCallIds.add(toolCallId);
            return undefined;
          },
          onAgentStderr: prepared.childStderrLogPath
            ? (chunk) => routeChildStderr(childStderrState, chunk)
            : undefined,
          onAgentSpawn: async (meta) => {
            processIdentitySink.onLaunch?.();
            processIdentitySink.latest = meta;
            processIdentitySink.localProcess = prepared.processSessionBridge ? undefined : captureLocalProcess(meta.pid);
            await processIdentitySink.current?.({
              pid: meta.pid,
              processGroupId: null,
              startedAt: meta.startedAt,
            });
          },
          getRuntimeParentContext,
        };
        // Open Q2: split the ~7s `acp.handshake` into the two in-repo-observable
        // sub-phases — the ACP runtime construction (`createRuntime`) vs the session
        // establishment envelope (`ensureSession`). The patched spawn lifecycle
        // hook records process identity, but the finer spawn/`initialize`/
        // `session/new` timing split still lives inside external `acpx`.
        // `createRuntime` runs once and only on a cold start; a warm-handle hit
        // reuses `cached.runtime`, so `createRuntimeMs` stays undefined and the
        // split reports nothing for it.
        let createRuntimeMs: number | undefined;
        // Runtime construction alone does not establish startup warmth.
        if (cached?.runtime) {
          runtime = cached.runtime;
        } else {
          const createRuntimeStart = now();
          runtime = createRuntime(runtimeOptions);
          createRuntimeMs = now() - createRuntimeStart;
          // The create_runtime phase runs only on a cold start.
          await emitRunPhaseTiming(ctx, "create_runtime", createRuntimeMs, "ok");
        }
        // Register the runtime composite in the ledger now that it exists. The
        // settlement `endSession` step closes it on every path the reuse decision
        // does not transfer. Registration here (before `ensureSession`) closes the
        // cold-handshake leak: a cold `ensureSession` throw before a handle exists
        // still leaves the runtime in the ledger for `endSession` to close. A
        // create-runtime failure throws before this line, so the runtime never
        // enters the ledger and the settlement no-ops on the empty slot. The
        // session handle fills in below; the payload carries the best-known handle
        // for the composite (`runtime.close` is the one release boundary).
        runResourceLedger.register({
          id: "acp_runtime",
          payload: {
            runtime,
            sessionHandle: cached?.handle ?? syntheticCloseHandle(),
            childProcessPid: processIdentitySink.latest?.pid ?? null,
          },
          scope: "per_run",
        });
        if (!canResume && asString(previousParams.runtimeSessionName, "")) {
          await ctx.onLog(
            "stdout",
            `[paperclip] ACPX session "${asString(previousParams.runtimeSessionName, "")}" does not match the current agent/cwd/mode/runtime identity; starting fresh in "${prepared.cwd}".\n`,
          );
        }

        let handle = cached?.handle ?? null;
        // The ensure_session phase covers the handshake (session establishment or
        // resume) up to the established handle.
        const ensureSessionPhaseStart = now();
        resumedSession = Boolean(handle ?? resumeSessionId);
        const isHandshakeTransportLost = (): boolean =>
          prepared.paperclipBridge?.readRunDisposition?.().failed ?? false;
        // The fence's own close, for a real handle that resolves after
        // `endSession` already sealed. `endSession` closed the synthetic
        // placeholder by then (or skipped closing because the channel was
        // already known lost), so this is the one close for this real handle,
        // not a second one.
        // A rejected close comes from inside the sandbox (a forged late handle
        // can make `runtime.close` reject with chosen bytes). It crosses the
        // sandbox-to-host trust boundary, so it must never reach the run log,
        // the result, or a classification: log the fixed closed code only.
        // The catch stays attached so the promise stays observed and no
        // unhandled rejection can occur.
        const closeLateHandshakeHandle = (lateHandle: AcpRuntimeHandle): void => {
          if (isHandshakeTransportLost()) return;
          void runtime
            .close({
              handle: lateHandle,
              reason: "paperclip late handshake cleanup",
              discardPersistentState: false,
            })
            .catch(() =>
              ctx
                .onLog(
                  "stderr",
                  "[paperclip] ACPX handshake late close failed: acpx_handshake_late_close_failed\n",
                )
                .catch(() => {}),
            );
        };
        // The late rejection comes from inside the sandbox. It crosses the
        // sandbox-to-host trust boundary, so it must never reach the run log,
        // the result, or a classification: log the fixed closed code only.
        const recordLateHandshakeRejection = (): void => {
          void ctx
            .onLog("stderr", "[paperclip] ACPX handshake late rejection: acpx_handshake_late_rejection\n")
            .catch(() => {});
        };

        try {
          if (!handle) {
            try {
              // Step 7 — acp.handshake: ACP session establishment (session/new or
              // resume). A throwing handshake still reports its duration before the
              // resume-retry path below runs. The createRuntime/ensureSession
              // sub-split rides the step span as fixed, closed keys (Open Q2).
              let ensureSessionMs: number | undefined;
              handle = await measureStartupStep(ctx, now, "acp.handshake", async () => {
                const ensureSessionStart = now();
                const established = await guardEnsureSession({
                  call: () =>
                    runtime.ensureSession({
                      sessionKey: prepared.sessionKey,
                      agent: prepared.acpxAgent,
                      mode: prepared.mode,
                      cwd: prepared.cwd,
                      resumeSessionId,
                      sessionOptions: { env: prepared.env },
                    }),
                  fence: handshakeFence,
                  isTransportLost: isHandshakeTransportLost,
                  onLateHandleAfterSeal: closeLateHandshakeHandle,
                  onLateRejection: recordLateHandshakeRejection,
                });
                ensureSessionMs = now() - ensureSessionStart;
                return established;
              }, {
                ...prepared.stepMetrics,
                // The two sub-times ride the span as fixed, closed keys.
                spanWallTimes: () => ({
                  createRuntime: createRuntimeMs,
                  ensureSession: ensureSessionMs,
                }),
              });
            } catch (err) {
              if (!resumeSessionId || !isResumeFailure(err)) throw err;
              clearSession = true;
              resumedSession = false;
              await ctx.onLog(
                "stdout",
                `[paperclip] ACPX resume session "${resumeSessionId}" is unavailable; retrying with a fresh session.\n`,
              );
              // Fresh-session retry: the runtime was already constructed on the
              // first attempt (never re-created), so this event reports only its
              // own `ensureSessionMs` — no `createRuntimeMs`.
              let retryEnsureSessionMs: number | undefined;
              handle = await measureStartupStep(ctx, now, "acp.handshake", async () => {
                const ensureSessionStart = now();
                const established = await guardEnsureSession({
                  call: () =>
                    runtime.ensureSession({
                      sessionKey: prepared.sessionKey,
                      agent: prepared.acpxAgent,
                      mode: prepared.mode,
                      cwd: prepared.cwd,
                      sessionOptions: { env: prepared.env },
                    }),
                  fence: handshakeFence,
                  isTransportLost: isHandshakeTransportLost,
                  onLateHandleAfterSeal: closeLateHandshakeHandle,
                  onLateRejection: recordLateHandshakeRejection,
                });
                retryEnsureSessionMs = now() - ensureSessionStart;
                return established;
              }, {
                ...prepared.stepMetrics,
                // The retry reuses the runtime from the first attempt, so it reports
                // only its own ensure-session sub-time on the span.
                spanWallTimes: () => ({ ensureSession: retryEnsureSessionMs }),
              });
            }
          } else {
            // Warm-handle hit: a compatible cached handle reuses the running ACP
            // agent, so the `acp.handshake` step does no work. Emit a step span and
            // event with `outcome = skipped` and a zero wall time, so the trace and
            // the run log show the skip as a distinct outcome, never a misleading
            // zero-work `ok` step.
            await emitSkippedStartupStep(ctx, "acp.handshake", {
              tracer: prepared.stepMetrics.tracer,
              parentContext: prepared.stepMetrics.parentContext,
            });
          }
          if (resumeSessionId && handle?.backendSessionId !== resumeSessionId) {
            resumedSession = false;
            clearSession = true;
          }
          if (handle) await emitStartupReuse(onReuseEvent, "provider_session", {
            state: resumedSession ? "reused" : "fresh",
            reason: resumedSession ? "verified_reuse" : clearSession ? "resume_failed" : providerProcessReason,
          });
          await emitStartupReuse(onReuseEvent, "provider_process", {
            state: providerLaunchCount !== null && providerLaunchCount > 0 ? "fresh" : reusedProviderProcess ? "reused" : "unknown",
            reason: providerLaunchCount !== null && providerLaunchCount > 0 ? providerProcessReason : reusedProviderProcess ? "verified_reuse" : "evidence_missing",
          }, providerLaunchCount);
          // A compatible warm handle reuses the already-running ACP agent and does
          // not emit another spawn event. Persist its known identity on this run
          // before the next prompt starts so every running heartbeat is adoptable.
          if (handle && cached && processIdentitySink.latest && ctx.onSpawn) {
            await ctx.onSpawn({
              pid: processIdentitySink.latest.pid,
              processGroupId: null,
              startedAt: processIdentitySink.latest.startedAt,
            });
          }
        } catch (err) {
          // Record how the settlement closes the runtime on a pre-turn handshake
          // failure: a direct close that drops a matching warm entry, the same as
          // the configuration-failure path. A warm-hit reuse already cleared the
          // idle timer before the handshake ran, so the failure must close and
          // remove the entry, never re-arm it. A cold `ensureSession` throw has no
          // established handle, so the settlement closes the synthetic handle — the
          // ledger now holds the runtime, so `endSession` closes it and the former
          // cold-handshake leak is gone. The settlement stops the bridges, releases
          // the staging lease, and flushes the child stderr on every exit path.
          //
          // A handshake-guard rejection is the one exception: `handle` stays
          // null, but the abandoned `ensureSession` call can still resolve
          // into a real handle later. `handshakeAbandoned` tells `endSession`
          // to defer that placeholder close to `handshakeFence` when no late
          // handle has arrived yet, instead of closing it here and possibly
          // again later.
          const guardTripped = isAcpxHandshakeTimeoutError(err) || isAcpxHandshakeTransportLostError(err);
          handshakeAbandoned = guardTripped;
          runtimeSettlement = {
            mode: "direct",
            handle: handle ?? syntheticCloseHandle(),
            reason: "paperclip handshake cleanup",
            discardPersistentState: false,
            dropWarmEntry: true,
            recordCloseError: true,
            cancelTurnReason: null,
            skipRemoteClose: false,
          };
          await emitPhase("ensure_session", ensureSessionPhaseStart, "failed");
          const { classified, message } = await emitAcpxFailure({
            ctx,
            prepared,
            err,
            phase: "ensure_session",
            // The guard's own message is already generic and host-authored, so
            // this replaces the underlying error text with the same closed
            // message `classifyError` classified — the ensure_session phase
            // never gets a chance to summarize it differently.
            ...(guardTripped && err instanceof Error ? { messageOverride: err.message } : {}),
            // A compromised child can hold ensureSession open until the guard
            // fires, then write chosen bytes to its own stderr. Suppress the
            // child stderr tail on this route only, so those sandbox-provided
            // bytes never reach the run log or the acpx.error payload.
            ...(guardTripped ? { suppressChildStderrTail: true } : {}),
          });
          capturedResult = {
            exitCode: 1,
            signal: null,
            timedOut: false,
            errorMessage: message,
            ...classified,
            ...billingFields,
            ...referencedProjectStagingFailuresField,
            model: prepared.requestedModel || null,
            clearSession,
            resultJson: {
              phase: "ensure_session",
              ...summarizeAcpProcessTerminal(prepared.processSessionBridge?.readTerminalEvidence?.()),
            },
            summary: message,
          };
          return settleFor("handshake", err);
        }

        if (!handle) {
          // ensureSession returned no session handle. The ledger holds the runtime
          // the run constructed, so record a direct close of the synthetic handle
          // for the settlement `endSession` step (the child process cannot leak).
          runtimeSettlement = {
            mode: "direct",
            handle: syntheticCloseHandle(),
            reason: "paperclip missing-handle cleanup",
            discardPersistentState: false,
            dropWarmEntry: false,
            recordCloseError: true,
            cancelTurnReason: null,
            skipRemoteClose: false,
          };
          await emitPhase("ensure_session", ensureSessionPhaseStart, "failed");
          capturedResult = {
            exitCode: 1,
            signal: null,
            timedOut: false,
            errorMessage: "ACPX did not return a runtime session handle.",
            errorCode: "acpx_runtime_error",
            ...billingFields,
            ...referencedProjectStagingFailuresField,
            model: prepared.requestedModel || null,
            resultJson: {
              phase: "ensure_session",
              ...summarizeAcpProcessTerminal(prepared.processSessionBridge?.readTerminalEvidence?.()),
            },
            summary: "ACPX did not return a runtime session handle.",
          };
          return settleFor(
            "session_handle_missing",
            new Error("ACPX did not return a runtime session handle."),
          );
        }
        sessionHandle = handle;
        startupFailed = false;
        await emitPhase("ensure_session", ensureSessionPhaseStart, "ok");
      } catch (err) {
        if (!buildRuntimeSettled) {
          // buildRuntime failed before it staged or bridged anything, so there is
          // nothing to settle here. The finally below ends the sandbox.startup
          // span; let the failure propagate.
          throw err;
        }
        // The post-build runtime-creation window failed after buildRuntime returned
        // live bridges and a held staging lease. `createRuntime` throws before the
        // ledger registers the runtime, so the settlement `endSession` step no-ops
        // on the empty slot (create_runtime never closes a runtime). The settlement
        // still stops the bridges, discards the staged runtime, releases the staging
        // lease, and flushes the child stderr.
        const { classified, message } = await emitAcpxFailure({
          ctx,
          prepared,
          err,
          phase: "create_runtime",
        });
        capturedResult = {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorMessage: message,
          ...classified,
          ...billingFields,
          ...referencedProjectStagingFailuresField,
          model: prepared.requestedModel || null,
          clearSession,
          resultJson: {
            phase: "create_runtime",
            ...summarizeAcpProcessTerminal(prepared.processSessionBridge?.readTerminalEvidence?.()),
          },
          summary: message,
        };
        return settleFor("runtime_create", err);
      } finally {
        // End the sandbox.startup span exactly once, on every return and on every
        // throw. It covers buildRuntime through acp.handshake and no further; the
        // agent turn runs after and is out of the span's scope.
        rootSpan.end(startupFailed);
      }
      const configureSessionStart = now();
      try {
        await applySessionConfigOptions({
          runtime,
          handle: sessionHandle,
          prepared,
          onLog: ctx.onLog,
        });
        await emitPhase("configure_session", configureSessionStart, "ok");
      } catch (err) {
        // Record a direct close that drops the matching warm entry for the
        // settlement `endSession` step. The settlement stops the bridges, discards
        // the staged runtime, releases the staging lease, and flushes the child
        // stderr on this exit path too.
        runtimeSettlement = {
          mode: "direct",
          handle: sessionHandle,
          reason: "paperclip config cleanup",
          discardPersistentState: false,
          dropWarmEntry: true,
          recordCloseError: true,
          cancelTurnReason: null,
          skipRemoteClose: false,
        };
        await emitPhase("configure_session", configureSessionStart, "failed");
        const { classified, message } = await emitAcpxFailure({
          ctx,
          prepared,
          err,
          phase: "configure_session",
        });
        capturedResult = {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorMessage: message,
          ...classified,
          ...billingFields,
          ...referencedProjectStagingFailuresField,
          model: prepared.requestedModel || null,
          clearSession,
          resultJson: {
            phase: "configure_session",
            agent: prepared.acpxAgent,
            requestedModel: prepared.requestedModel || null,
            requestedThinkingEffort: prepared.requestedThinkingEffort || null,
            fastMode: prepared.fastMode,
            ...summarizeAcpProcessTerminal(prepared.processSessionBridge?.readTerminalEvidence?.()),
          },
          summary: message,
        };
        return settleFor("session_configuration", err);
      }
      // Startup succeeded: seal the ledger (promotes the startup_rollback entries
      // that survived to `per_run`) and hand the ready resources to the turn. The
      // turn wrapper reads the run state through the shared closure locals in this
      // phase, so the sealed view and the context are the contract carriers only.
      return {
        kind: "ready",
        resources: runResourceLedger.seal([]),
        context: { sessionKey: prepared.sessionKey } as unknown as AcpRunContext,
      };
      };
      // The turn step: run the turn sequence and settle the runtime inline
      // (today's behavior). The sequence owns the wall-clock timer and the abort
      // controller and never rejects; it returns a `TurnCompletion`. The step
      // bodies below record the external result for the coordinator to reproduce.
      const runTurn = async (_ready: StartupReady): Promise<TurnCompletion> => {
      // Summary accumulation collects output text only (never thought stream),
      // segmented on tool starts so multi-step narration is not glued into one
      // automatic comment dump.
      const outputSegments: string[] = [];
      let currentOutputChunk: string[] = [];
      const flushOutputSegment = () => {
        if (currentOutputChunk.length === 0) return;
        outputSegments.push(currentOutputChunk.join(""));
        currentOutputChunk = [];
      };
      let eventBreakdown: AcpRuntimeUsageBreakdown | null = null;
      let eventCostUsd: number | null = null;
      // Receipt persistence is fallible; retain the provider evidence before
      // calling the sink so the failure result can still return it to the host.
      let observedUsage: Pick<AdapterExecutionResult, "usage" | "usageBasis" | "costUsd" | "usageComplete"> = { usageComplete: false };
      let lastRuntimeEventAt: number | null = null;
      let observedRuntimeEvents = 0;
      // Activity as of the moment the turn's stop (wall-clock timeout or
      // operator stop) fired. The cancel can make the agent emit closing
      // events (including updates that close the stalled tool), so the
      // finalize-time age and pending set alone cannot tell a silent stall
      // from live work.
      let turnStopRequestedAt: number | null = null;
      let lastRuntimeEventBeforeStopAt: number | null = null;
      let pendingToolsAtStop: Array<{ kind?: string; firstSeenAt?: number }> | null = null;
      // When a tool call last reached a final status (or the turn started).
      // A call queued behind slow sequential calls gets no update until they
      // finish, so the stalled-tool watchdog also needs this to be old.
      let lastToolSettledAt: number | null = null;
      let turnDispatchAttempted = false;
      // The turn-local state the sequence steps share. `promptBuild` sets the
      // prompt, `preTurnUsage` sets the pre-turn status, `turnStart` sets the
      // active turn, and `turnFinalize` reads all three. `activeTurn` is the run-
      // scoped hoisted local, so the settlement `endSession` step can cancel it.
      let runPrompt = "";
      let preTurnStatus: AcpRuntimeStatus | null = null;
      let accountingModel: string | null = prepared.requestedModel || null;
      // Phase-timing markers for the prepare_turn and turn phases. The prepare
      // phase covers the prompt build and the pre-turn usage snapshot; the turn
      // phase covers the started turn and the event relay.
      let preparePhaseStart = now();
      let turnPhaseStart = now();
      // Open the agent turn span as a child of the run root span. It wraps the
      // whole turn: the executor holds `turnSpan.parentContext` for later exec
      // parenting, and the `finally` below ends the span once on every path. The
      // span is declared before the `try` so the `finally` can reach it.
      const turnSpan = openTurnSpan(tracing, now, runRootSpan.parentContext);
      // Switch the current-run holder to the `agent.turn` token for the turn, so
      // a detached exec during the turn parents to `agent.turn`. The turn
      // `finally` resets the holder to the `task.run` token.
      currentRunParentContext = turnSpan.parentContext;
      const stepPromptBuild = async (_signal: AbortSignal): Promise<void> => {
        // Build the prompt and emit the run metadata inside the turn failure
        // boundary. A failure here returns an error result with phase
        // `prepare_turn`.
        preparePhaseStart = now();
        const { prompt, promptMetrics, commandNotes } = await buildPrompt(ctx, resumedSession, prepared.env);
        runPrompt = joinPromptSections([prepared.skillPromptInstructions, prompt]);
        await emitAcpxLog(ctx, {
          type: "acpx.session",
          agent: prepared.acpxAgent,
          sessionId: sessionHandle.backendSessionId,
          acpSessionId: sessionHandle.backendSessionId,
          agentSessionId: sessionHandle.agentSessionId,
          runtimeSessionName: sessionHandle.runtimeSessionName,
          mode: prepared.mode,
          permissionMode: prepared.permissionMode,
          model: prepared.requestedModel || null,
          thinkingEffort: prepared.requestedThinkingEffort || null,
          fastMode: prepared.fastMode,
        });
        if (ctx.onMeta) {
          await ctx.onMeta({
            adapterType: engine.adapterType,
            command: prepared.agentCommand ?? prepared.acpxAgent,
            cwd: prepared.cwd,
            commandNotes: [
              `ACPX runtime embedded in Paperclip with ${prepared.mode} session mode.`,
              `Effective ACPX permission mode: ${prepared.permissionMode}.`,
              ...(prepared.requestedModel
                ? [
                    prepared.acpxAgent === "claude"
                      ? `Requested ACPX model: ${prepared.requestedModel} (set via ANTHROPIC_MODEL env at startup).`
                      : prepared.acpxAgent === "codex"
                        ? `Requested ACPX model: ${prepared.requestedModel} (set via CODEX_CONFIG at startup).`
                      : prepared.acpxAgent === "gemini"
                        ? `Requested ACPX model: ${prepared.requestedModel} (set via GEMINI_MODEL at startup).`
                      : `Requested ACPX model: ${prepared.requestedModel}.`,
                  ]
                : []),
              ...(prepared.requestedThinkingEffort ? [`Requested ACPX thinking effort: ${prepared.requestedThinkingEffort}.`] : []),
              ...(prepared.fastMode ? ["Requested ACPX Codex fast mode."] : []),
              ...(Array.isArray(prepared.skillsIdentity.commandNotes)
                ? prepared.skillsIdentity.commandNotes.filter((note): note is string => typeof note === "string")
                : []),
              ...commandNotes,
            ],
            env: prepared.loggedEnv,
            prompt: runPrompt,
            promptMetrics,
            context: ctx.context,
          });
        }
      };
      const stepPreTurnUsage = async (): Promise<void> => {
        // Snapshot pre-turn usage so cumulative agent-reported cost can be
        // attributed to this run alone.
        preTurnStatus = await readRuntimeStatus(runtime, sessionHandle);
        accountingModel = acpxAccountingModel(prepared.requestedModel, preTurnStatus, null, { preferRequested: billingIdentity?.preferRequestedModel });
        // The prepare phase (prompt build + usage snapshot) finished; the turn
        // phase starts next.
        await emitPhase("prepare_turn", preparePhaseStart, "ok");
        turnPhaseStart = now();
      };
      const stepTurnStart = (signal: AbortSignal, startTimeoutMs: number | undefined): StartedTurn => {
        ctx.signal?.throwIfAborted();
        signal.addEventListener("abort", () => {
          if (turnStopRequestedAt !== null) return;
          turnStopRequestedAt = now();
          pendingToolsAtStop = [...interruptionTools.values()].filter(isPendingAcpTool);
        }, { once: true });
        // After entering startTurn, a thrown error cannot prove the provider
        // received no work. Only failures before this boundary are free to settle.
        turnDispatchAttempted = true;
        // Diagnostics are retained even when an adapter has no recovery
        // classifier. Redact before bounding so partial secrets cannot leak.
        activeTurnFailureHandler = (failure: AcpxTerminalSessionFailure) => {
          terminalFailureClassification = classifyToolDefinitionFailure(failure)
            ?? deps.classifyTerminalSessionFailure?.(failure, new Date(now())) ?? null;
          terminalSessionFailure = sanitizeTerminalSessionFailure(
            failure, prepared.env, ctx.authToken, parseObject(ctx.config.env),
          );
        };
        const turn = runtime.startTurn({
          handle: sessionHandle,
          text: runPrompt,
          mode: "prompt",
          requestId: ctx.runId,
          timeoutMs: startTimeoutMs,
          signal,
        });
        activeTurn = turn;
        // A latched sandbox duplex-channel loss otherwise has no way to reach
        // this turn: the bridge only exposes a pull read, and the engine
        // pulls it at the terminal-finalization boundary, which runs only
        // after the turn already returned a terminal result. A channel that
        // dies mid-turn then leaves the turn with no terminal result to
        // return, so it waits for the wall-clock adapter execution timeout
        // instead of failing fast. Cancel the turn the moment a terminal loss
        // latches — whether it latches from here on, or already latched
        // before this turn started — so the turn returns a terminal result
        // right away. `turnFinalize` reads the same latch and builds the
        // failure from the typed loss reason alone.
        // `cancel()` only asks the agent to end the turn; it does not end the
        // turn by itself. Start the fail-fast deadline the moment the host
        // cancels, so the run does not wait past this bound for an agent that
        // stopped answering.
        const armCancelDeadline = () => {
          if (!lossDeadlineTimer && !lossDeadlineTripped) {
            lossDeadlineTimer = setTimeout(() => {
              lossDeadlineTripped = true;
              resolveLossDeadline?.();
            }, duplexLossCancelDeadlineMs);
          }
        };
        const bridge = prepared.paperclipBridge;
        if (bridge?.onLoss) {
          const cancelForLoss = (reason: DuplexLossReason) => {
            void turn.cancel({ reason: `paperclip sandbox duplex channel lost (${reason})` }).catch(() => {});
            armCancelDeadline();
          };
          removeLossListener = bridge.onLoss(cancelForLoss);
          const alreadyLatched = bridge.readRunDisposition?.();
          if (alreadyLatched?.failed) cancelForLoss(alreadyLatched.lossReason ?? "other");
        }
        // A pending tool call that gets no ACP update for this long, while no
        // other tool call finishes either, is stalled: Claude's own tool
        // bounds end every healthy call sooner, and a live subagent's Task
        // call keeps receiving heartbeats. A call that stalls before it runs
        // (for example, a lost permission round trip) is outside those
        // bounds and would otherwise hold the turn until the wall-clock
        // backstop. End the turn instead, through the same cancel and
        // fail-fast deadline as a duplex loss.
        const stalledToolTimeoutMs = deps.stalledToolTimeoutMs
          ?? resolveStalledToolTimeoutMs(ctx.config, prepared.env, prepared.acpxAgent);
        if (stalledToolTimeoutMs > 0) {
          lastToolSettledAt = now();
          stalledToolTimer = setInterval(() => {
            if (stalledTool !== null || turnStopRequestedAt !== null) return;
            const checkedAt = now();
            if (lastToolSettledAt !== null && checkedAt - lastToolSettledAt < stalledToolTimeoutMs) return;
            let oldest: { toolCallId: string; kind?: string; silentMs: number } | null = null;
            let pendingPermissionRequested = 0;
            for (const [toolCallId, tool] of interruptionTools) {
              if (!isPendingAcpTool(tool)) continue;
              if (permissionRequestedToolCallIds.has(toolCallId)) pendingPermissionRequested += 1;
              if (tool.lastUpdateAt === undefined) continue;
              const silentMs = checkedAt - tool.lastUpdateAt;
              if (silentMs >= stalledToolTimeoutMs && (!oldest || silentMs > oldest.silentMs)) {
                oldest = { toolCallId, kind: tool.kind, silentMs };
              }
            }
            if (!oldest) return;
            clearInterval(stalledToolTimer);
            let settledSameKind = 0;
            let settledSameKindPermissionRequested = 0;
            for (const [toolCallId, tool] of interruptionTools) {
              if (isPendingAcpTool(tool) || tool.kind !== oldest.kind) continue;
              settledSameKind += 1;
              if (permissionRequestedToolCallIds.has(toolCallId)) settledSameKindPermissionRequested += 1;
            }
            const knownKinds: readonly string[] = ACP_TOOL_KINDS;
            stalledTool = {
              kind: oldest.kind && knownKinds.includes(oldest.kind) ? oldest.kind : "unknown",
              silentMs: oldest.silentMs,
              permissionRequested: permissionRequestedToolCallIds.has(oldest.toolCallId),
              pendingPermissionRequested,
              settledSameKind,
              settledSameKindPermissionRequested,
            };
            turnStopRequestedAt = checkedAt;
            pendingToolsAtStop = [...interruptionTools.values()].filter(isPendingAcpTool);
            void ctx.onLog(
              "stderr",
              `[paperclip] A pending tool call (kind ${stalledTool.kind}) had no update for ${Math.round(stalledTool.silentMs / 1000)}s; ending the turn. Its permission request ${stalledTool.permissionRequested ? "reached" : "did not reach"} Paperclip.\n`,
            ).catch(() => {});
            void turn.cancel({ reason: "paperclip stalled tool watchdog" }).catch(() => {});
            armCancelDeadline();
          }, stalledToolCheckIntervalMs);
          stalledToolTimer.unref?.();
        }
        // ACP can resolve the turn before its provider exits. Keep the Stop
        // deadline armed through settlement, including provider cleanup.
        const armStopDeadline = () => {
          stopTimer = setTimeout(() => {
            forcedStop = true;
            const providerPid = processIdentitySink.latest?.pid;
            if (providerPid && !prepared.processSessionBridge) {
              // Escalate the owned local process directly. A second ACP close
              // can wait behind the same hung cleanup (or open a new client).
              killCapturedLocalProcess(processIdentitySink.localProcess);
            } else {
              void runtime.close({ handle: sessionHandle, reason: "operator stop deadline", discardPersistentState: true })
                .catch(() => {});
            }
          }, Math.max(1, asNumber(ctx.config.graceSec, 15)) * 1000);
        };
        ctx.signal?.addEventListener("abort", armStopDeadline, { once: true });
        removeStopListener = () => ctx.signal?.removeEventListener("abort", armStopDeadline);
        if (ctx.signal?.aborted) armStopDeadline();
        return {
          cancel: async (reason: string) => {
            await withAdapterExecutionPhase(ctx, "cancel_turn", () => turn.cancel({ reason }));
          },
        };
      };
      // The host-built terminal `stepEventRelay` hands to `turnFinalize` once
      // the fail-fast deadline fires with no agent-supplied terminal. Its
      // `status` mirrors the shape a real cooperative cancel already
      // produces, so `turnFinalize` needs no change: it reads the latched
      // loss disposition or the stalled-tool record, not this `stopReason`,
      // to build the reported failure and its message.
      const cancelDeadlineTerminal = (): AcpRuntimeTurnResult => ({
        status: "cancelled",
        stopReason: stalledTool ? "paperclip_stalled_tool_deadline" : "paperclip_duplex_loss_deadline",
      });
      const stepEventRelay = async (): Promise<AcpRuntimeTurnResult> => {
        const turn = activeTurn as AcpRuntimeTurn;
        const toolTitles = new Map<string, string>();
        const drainEvents = (async (): Promise<void> => {
          for await (const event of turn.events) {
            lastRuntimeEventAt = now();
            if (turnStopRequestedAt === null) lastRuntimeEventBeforeStopAt = lastRuntimeEventAt;
            observedRuntimeEvents += 1;
            // ACPX currently flattens client-side filesystem/terminal receipts
            // into status text. They cannot establish complete action outcomes.
            if (event.type === "status" && /^(fs|terminal)\//.test(event.text)) incompleteToolInventory = true;
            if (event.type === "tool_call") {
              if (!event.toolCallId) incompleteToolInventory = true;
              else {
                const previous = interruptionTools.get(event.toolCallId);
                interruptionTools.set(event.toolCallId, {
                  kind: event.kind ?? previous?.kind,
                  status: event.status ?? previous?.status,
                  firstSeenAt: previous?.firstSeenAt ?? lastRuntimeEventAt,
                  lastUpdateAt: lastRuntimeEventAt,
                });
                if (event.status && !isPendingAcpTool({ status: event.status })) lastToolSettledAt = lastRuntimeEventAt;
              }
            }
            if (event.type === "text_delta" && event.stream !== "thought") {
              const notice = deps.classifyOutputSafetyNotice?.(event);
              if (notice) {
                await emitAcpxLog(ctx, { type: "acpx.safety_notice", eventType: notice.eventType, title: notice.title, summary: event.text });
                continue;
              }
              currentOutputChunk.push(event.text);
            } else if (event.type === "tool_call" && event.tag !== "tool_call_update") {
              // ACP makes tool-call status optional. The normalized event tag is
              // the reliable boundary between an initial call and its updates,
              // so a statusless initial call must still end the preceding output
              // segment while updates must not create extra boundaries.
              flushOutputSegment();
            }
            if (event.type === "status" && event.tag === "usage_update") {
              eventBreakdown = event.breakdown ?? eventBreakdown;
              eventCostUsd = usdCostAmount(event.cost) ?? eventCostUsd;
              const checkpoint = summarizeAcpxTurnUsage({ preStatus: preTurnStatus, postStatus: null, eventBreakdown, eventCostUsd });
              observedUsage = { usage: checkpoint.usage ?? undefined, costUsd: checkpoint.costUsd, usageBasis: "per_run", usageComplete: false };
              await ctx.onUsage?.({ ...billingFields, usage: checkpoint.usage ?? undefined, costUsd: checkpoint.costUsd,
                model: accountingModel, usageBasis: "per_run", complete: false });
            }
            await emitRuntimeEvent(ctx, event, toolTitles, prepared.coalescePlaceholderToolUpdates);
          }
        })();
        // A latched loss already asked the agent to cancel (above, in
        // `cancelForLoss`); that request settles neither `turn.events` nor
        // `turn.result` by itself. Race the event drain against the fail-fast
        // deadline so a silent agent cannot hold this wait open.
        const eventsEnded = await Promise.race([
          drainEvents.then(() => true as const),
          lossDeadline.then(() => false as const),
        ]);
        if (!eventsEnded) {
          // The deadline won: stop waiting on the agent. `closeStream` ends
          // the event drain locally, with no agent cooperation required. Await
          // both the close call and the drain it unblocks before this step
          // returns, so no late runtime event can still mutate shared state
          // (output segments, tool inventory) after finalization reads it.
          await turn.closeStream({ reason: stalledTool ? "paperclip stalled tool cancel deadline" : "paperclip duplex loss cancel deadline" }).catch(() => {});
          await drainEvents.catch(() => {});
          flushOutputSegment();
          return cancelDeadlineTerminal();
        }
        flushOutputSegment();
        // `turn.result` settles only when the agent's provider process
        // returns or rejects; a latched loss that armed the deadline after
        // the event drain already ended must still bound this wait.
        // The typed-failure handler belongs to this turn, including when a runtime is reused.
        const onTerminalSessionFailure = activeTurnFailureHandler;
        const result = turn.result.then((settled) => typedTerminalTurnResult(settled, onTerminalSessionFailure));
        return await Promise.race([result, lossDeadline.then(cancelDeadlineTerminal)]);
      };
      const stepTurnFinalize = async (
        input: TurnFinalizeInput<AcpRuntimeTurnResult>,
      ): Promise<TurnCompletion> => {
        // The turn has ended; tools left pending now cannot stall it.
        clearInterval(stalledToolTimer);
        // Capture runtime activity before usage reads, error logs, or cleanup
        // make an otherwise silent turn look active at its execution deadline.
        const lastEventAgeMs = lastRuntimeEventAt === null ? undefined : now() - lastRuntimeEventAt;
        const pendingTools = [...interruptionTools.values()].filter(isPendingAcpTool);
        const activityDiagnostics = {
          acpObservedEventCount: observedRuntimeEvents,
          ...(lastEventAgeMs !== undefined && Number.isSafeInteger(lastEventAgeMs) && lastEventAgeMs >= 0
            ? { acpLastEventAgeMs: lastEventAgeMs } : {}),
          acpPendingToolCount: pendingTools.length,
          acpToolInventoryComplete: !incompleteToolInventory,
          ...summarizeAcpStopActivity(turnStopRequestedAt, lastRuntimeEventBeforeStopAt, pendingToolsAtStop ?? pendingTools),
          ...summarizeAcpProcessTerminal(prepared.processSessionBridge?.readTerminalEvidence?.()),
        };
        if (input.kind === "terminal") {
        const terminal = input.terminal;
        const timedOut = input.timedOut;
        // Read the sandbox duplex control-channel disposition at the ACP
        // terminal-finalization boundary, before the bridge teardown, on every
        // terminal outcome. A control channel that died before this point
        // latches a failure with a typed loss reason; a healthy channel or a
        // normal-teardown loss reports a success. The read and the mark of the
        // host-observed orderly completion happen atomically in one broker
        // step, with no `await` between them, so a teardown loss cannot slip
        // in between. This stops a later teardown `channel_exit` from latching
        // a false loss. The mark no-ops once a loss already latched, so a real
        // mid-turn loss still fails the run — including a loss that arrived
        // through the in-flight-turn cancel this seam issues, which surfaces
        // here as a `cancelled` (not `completed`) terminal, not just through a
        // nominally completed terminal. The file bridge path never sets this
        // method, so the optional call no-ops there.
        let duplexLossReason: DuplexLossReason | null = null;
        const disposition = prepared.paperclipBridge?.settleRunDisposition?.() ?? null;
        if (disposition?.failed) {
          duplexLossReason = disposition.lossReason ?? "other";
        }
        // A terminal that reports "completed" but whose duplex control channel
        // died before the completion is not a success. The seam fails it closed.
        const channelLost = duplexLossReason !== null;
        // Build the boundary failure message only from the closed loss-reason
        // enum, so no raw provider text rides the message.
        const channelLostMessage = duplexLossReason
          ? `The sandbox duplex control channel was lost (${duplexLossReason}) before the run completed.`
          : null;
        // The stalled-tool watchdog ended the turn. A timeout or channel loss
        // explains the outcome first, and a turn that completed anyway (its
        // completion raced the cancel) keeps its success. The message carries
        // only the closed ACP tool kind and the silent time.
        const toolStalled = stalledTool !== null && !timedOut && !channelLost && terminal.status !== "completed";
        const toolStalledMessage = stalledTool
          ? `A pending tool call (kind ${stalledTool.kind}) received no update for ${Math.round(stalledTool.silentMs / 60_000)} minutes, so Paperclip ended the turn instead of waiting for the execution timeout.`
          : null;
        // A completed, non-timed-out turn whose channel stayed live is the one
        // success path. Every other outcome — a failed, cancelled, or timed-out
        // terminal, or a completed terminal with a lost channel — is a failure.
        const turnSucceeded = terminal.status === "completed" && !timedOut && !channelLost;
        // Read usage before the settlement can discard runtime state.
        const postTurnStatus = await readRuntimeStatus(runtime, sessionHandle);
        accountingModel = acpxAccountingModel(prepared.requestedModel, preTurnStatus, postTurnStatus, { preferRequested: billingIdentity?.preferRequestedModel });
        const turnUsage = summarizeAcpxTurnUsage({
          preStatus: preTurnStatus,
          postStatus: postTurnStatus,
          eventBreakdown,
          eventCostUsd,
        });
        // An interrupted stream is provisional unless the runtime supplies its
        // post-terminal receipt. An in-stream usage_update alone cannot close it.
        const usageComplete = !channelLost && (turnSucceeded || postTurnStatus?.usage != null);
        observedUsage = { usage: turnUsage.usage ?? undefined, costUsd: turnUsage.costUsd, usageBasis: "per_run", usageComplete };
        await ctx.onUsage?.({ ...billingFields, usage: turnUsage.usage ?? undefined, costUsd: turnUsage.costUsd,
          model: accountingModel, usageBasis: "per_run", complete: usageComplete });
        const failedTurn = terminal.status === "failed" || terminal.status === "cancelled" || timedOut;
        // ACPX can defer session/load until runTurn. Forget an unavailable
        // session so the next bounded turn receives the full task conversation.
        const sessionUnavailable = terminal.status === "failed" &&
          terminal.error.detailCode === "SESSION_RESUME_REQUIRED";
        if (sessionUnavailable) clearSession = true;
        // Saving a conversation is independent from certifying tool outcomes.
        // Its next turn receives history, not a replay of pending tool calls.
        preserveInterruptedSession = ctx.signal?.aborted === true && !forcedStop && !timedOut && !channelLost
          && (terminal.status === "cancelled" || terminal.status === "completed")
          && prepared.mode === "persistent" && !prepared.processSessionBridge
          && Boolean(sessionHandle.backendSessionId);
        safeInterruptedSession = preserveInterruptedSession
          && !incompleteToolInventory
          && [...interruptionTools.values()].every((tool) => tool.kind === "read" && tool.status === "completed");
        // Record how the settlement `endSession` step closes the runtime for this
        // outcome. A clean persistent host turn is save-eligible, but the
        // Amendment B credential gate fails on the host lane (the run API key is
        // never revoked), so the reuse decision discards and `endSession` closes it
        // (close-and-relaunch). The sandbox lane always closes the runtime; its
        // staged files are the reuse. A matching warm entry closes through the warm
        // store (which also flushes its stderr); otherwise the runtime closes
        // directly. The settlement then stops the bridges, saves or discards the
        // staged runtime, releases the staging lease, and flushes the child stderr.
        runtimeSettlement = {
          mode: "warm_or_close",
          handle: sessionHandle,
          reason: timedOut
            ? "paperclip timeout cleanup"
            : channelLost
              ? "paperclip duplex channel lost cleanup"
              : toolStalled
                ? "paperclip stalled tool cleanup"
                : failedTurn
                  ? `paperclip turn ${terminal.status}`
                  : "paperclip completed turn cleanup",
          discardPersistentState: sessionUnavailable || (terminal.status === "cancelled" && !preserveInterruptedSession) || timedOut || channelLost,
          dropWarmEntry: false,
          recordCloseError: false,
          cancelTurnReason: null,
          skipRemoteClose: channelLost,
        };

        const failureDiagnostic = !timedOut && !channelLost && !toolStalled && terminal.status === "failed"
          ? terminalSessionFailure
          : null;
        const errorMessage = timedOut
          ? formatAdapterExecutionTimeoutErrorMessage(prepared.timeoutResolution)
          : channelLost
            ? channelLostMessage
            : toolStalled
              ? toolStalledMessage
              : formatTerminalSessionFailure(resultErrorMessage(terminal), failureDiagnostic);
        const terminalStopReason = terminal.status === "failed" ? terminal.error.message : terminal.stopReason;
        // Adapter-specific classification wins; the engine-level transport-stall
        // fallback only labels a failure nothing else claimed.
        const classifiedFailure: AcpxTerminalFailureClassification | null =
          !timedOut && !channelLost && !toolStalled && terminal.status === "failed"
            ? terminalFailureClassification ?? classifyTransportStallFallback(terminal.error, terminalSessionFailure)
            : null;
        await emitAcpxLog(ctx, {
          type: turnSucceeded ? "acpx.result" : "acpx.error",
          summary: channelLost ? "duplex_channel_lost" : toolStalled ? "tool_stalled" : terminal.status,
          stopReason: terminalStopReason,
          message: errorMessage,
        });
        // The one clean-completion path clears the run failure flag; every other
        // path keeps it set, so the run root span closes with error status. A
        // completed terminal with a lost duplex channel keeps the flag set.
        runFailed = turnSucceeded ? false : true;
        capturedResult = {
          exitCode: turnSucceeded ? 0 : 1,
          signal: timedOut ? "SIGTERM" : null,
          timedOut,
          errorMessage,
          errorCode: timedOut
            ? "acpx_timeout"
            : channelLost
              ? DUPLEX_CHANNEL_LOST_ERROR_CODE
              : toolStalled
                ? ACPX_TOOL_STALLED_ERROR_CODE
                : terminal.status === "failed"
                  ? classifiedFailure?.errorCode ?? "acpx_turn_failed"
                  : null,
          ...(classifiedFailure?.errorFamily ? { errorFamily: classifiedFailure.errorFamily } : {}),
          ...(classifiedFailure?.retryNotBefore ? { retryNotBefore: classifiedFailure.retryNotBefore } : {}),
          sessionId: sessionHandle.backendSessionId ?? sessionHandle.runtimeSessionName,
          sessionParams: buildSessionParams({ prepared, handle: sessionHandle }),
          sessionDisplayId: sessionHandle.agentSessionId ?? sessionHandle.backendSessionId ?? sessionHandle.runtimeSessionName,
          ...billingFields,
          ...referencedProjectStagingFailuresField,
          model: accountingModel,
          ...(turnUsage.usage ? { usage: turnUsage.usage, usageBasis: "per_run" as const } : {}),
          costUsd: turnUsage.costUsd,
          usageComplete,
          resultJson: {
            status: channelLost || toolStalled ? "failed" : terminal.status,
            ...activityDiagnostics,
            ...(toolStalled && stalledTool
              ? {
                  acpStalledToolKind: stalledTool.kind,
                  acpStalledToolSilentMs: stalledTool.silentMs,
                  acpStalledToolPermissionRequested: stalledTool.permissionRequested,
                  acpPendingToolPermissionRequestedCount: stalledTool.pendingPermissionRequested,
                  acpSettledSameKindToolCount: stalledTool.settledSameKind,
                  acpSettledSameKindToolPermissionRequestedCount: stalledTool.settledSameKindPermissionRequested,
                }
              : {}),
            ...(failureDiagnostic ? { terminalSessionFailure: failureDiagnostic } : {}),
            ...(classifiedFailure?.errorFamily ? { errorFamily: classifiedFailure.errorFamily } : {}),
            ...(classifiedFailure?.retryNotBefore
              ? {
                  retryNotBefore: classifiedFailure.retryNotBefore,
                  ...(classifiedFailure.errorFamily === "provider_quota"
                    ? { providerQuotaRetryNotBefore: classifiedFailure.retryNotBefore }
                    : {}),
                }
              : {}),
            stopReason: terminalStopReason,
            permissionMode: prepared.permissionMode,
            mode: prepared.mode,
            requestedModel: prepared.requestedModel || null,
            requestedThinkingEffort: prepared.requestedThinkingEffort || null,
            fastMode: prepared.fastMode,
            ...(turnUsage.usageDetail ? { usage: turnUsage.usageDetail } : {}),
            ...(turnUsage.cumulativeCostUsd != null
              ? { cumulativeCostUsd: turnUsage.cumulativeCostUsd }
              : {}),
          },
          summary: buildAcpxRunSummary({
            outputSegments,
            fallback: terminalStopReason || terminal.status,
          }),
          clearSession,
        };
        // The turn phase finished. A completed, non-timed-out turn with a live
        // duplex channel is `ok`; every other terminal outcome is `failed`.
        await emitPhase(
          "turn",
          turnPhaseStart,
          turnSucceeded ? "ok" : "failed",
        );
        // Return the typed turn completion so the coordinator settles for the right
        // cause. The completion carries no live resources; the settlement claims the
        // ledger and owns the release. A clean completed turn carries no cause, so
        // the reuse decision can permit a save; a timed-out, failed, or cancelled
        // turn carries its cause, which forbids the save.
        if (timedOut) {
          return {
            kind: "timed_out",
            cause: { kind: "turn_timed_out", timeoutSec: prepared.timeoutSec },
            resources: emptyConsumed,
          };
        }
        // The host cancelled a stalled turn. That is a failure, not a stop
        // anyone requested, so it must not settle as a cancellation.
        if (toolStalled) {
          return {
            kind: "failed",
            cause: { kind: "turn_failed", error: new Error(toolStalledMessage ?? "A pending tool call stalled.") },
            resources: emptyConsumed,
          };
        }
        if (terminal.status === "cancelled") {
          return {
            kind: "cancelled",
            cause: { kind: "turn_cancelled", reason: terminal.stopReason ?? "cancelled" },
            resources: emptyConsumed,
          };
        }
        // A duplex control-channel loss outranks a provider-reported failure or
        // completion: the loss reason explains why the provider terminal reads
        // the way it does, not the other way round. This also covers a
        // "completed" terminal whose channel died mid-turn. The message carries
        // only the typed loss reason, so no raw provider text rides the cause,
        // even when the provider terminal itself reports `failed`.
        if (channelLost) {
          return {
            kind: "failed",
            cause: {
              kind: "turn_failed",
              error: new Error(channelLostMessage ?? "The sandbox duplex control channel was lost."),
            },
            resources: emptyConsumed,
          };
        }
        if (terminal.status === "failed") {
          return {
            kind: "failed",
            cause: {
              kind: "turn_failed",
              error: terminal.error instanceof Error ? terminal.error : new Error(String(terminal.error)),
            },
            resources: emptyConsumed,
          };
        }
        return { kind: "finalized" };
        }
        const err = input.error;
        const timedOut = input.timedOut;
        // The failure phase comes from the sequence: a failure before the turn
        // started is `prepare_turn`; a failure after it is `turn`. The teardown is
        // the same; only the reported phase differs.
        const phase: AcpxExecutionPhase = input.phase;
        // Emit the failed phase timing for the phase the sequence reported.
        if (phase === "prepare_turn") {
          await emitPhase("prepare_turn", preparePhaseStart, "failed");
        } else {
          await emitPhase("turn", turnPhaseStart, "failed");
        }
        const messageOverride = timedOut
          ? formatAdapterExecutionTimeoutErrorMessage(prepared.timeoutResolution)
          : undefined;
        const preEmitMessage =
          messageOverride ?? (err instanceof Error ? err.message : String(err));
        // Record a direct close for the settlement `endSession` step: cancel the
        // running turn first (cancel-before-close), then close the runtime and drop
        // a matching warm entry. The settlement discards the staged runtime, stops
        // the bridges, releases the staging lease, and flushes the child stderr.
        runtimeSettlement = {
          mode: "direct",
          handle: sessionHandle,
          reason: timedOut ? "paperclip timeout cleanup" : "paperclip error cleanup",
          discardPersistentState: timedOut,
          dropWarmEntry: true,
          recordCloseError: true,
          cancelTurnReason: preEmitMessage,
          skipRemoteClose: false,
        };
        // Emit the failure best-effort. `turnFinalize` must not reject, so a
        // failing emission never propagates: the settlement owns the teardown, and
        // it runs only after this returns a completion. On an emission failure the
        // run records a degraded result from the pre-emit message.
        let emitted: Awaited<ReturnType<typeof emitAcpxFailure>> | null = null;
        try {
          emitted = await emitAcpxFailure({ ctx, prepared, err, phase, messageOverride });
        } catch {
          emitted = null;
        }
        const message = emitted?.message ?? preEmitMessage;
        capturedResult = {
          exitCode: 1,
          signal: timedOut ? "SIGTERM" : null,
          timedOut,
          errorMessage: message,
          errorCode: timedOut ? "acpx_timeout" : (emitted?.classified.errorCode ?? null),
          errorMeta: emitted?.classified.errorMeta,
          ...observedUsage,
          ...(!turnDispatchAttempted ? { executionRecovery: { kind: "bootstrap" as const, providerWorkStarted: false as const } } : {}),
          ...billingFields,
          ...referencedProjectStagingFailuresField,
          model: accountingModel,
          clearSession: clearSession || timedOut,
          resultJson: { phase, ...activityDiagnostics },
          summary: message,
        };
        // Return a typed failed completion so the coordinator settles for a cause
        // that forbids the save. The reported phase lives on the recorded result.
        return {
          kind: "failed",
          cause: { kind: "turn_failed", error: err instanceof Error ? err : new Error(String(err)) },
          resources: emptyConsumed,
        };
      };
      try {
        return await runTurnSequence<AcpRuntimeTurnResult>({
          signal: ctx.signal,
          timeoutMs: prepared.timeoutSec > 0 ? prepared.timeoutSec * 1000 : undefined,
          timeoutMessage: formatAdapterExecutionTimeoutErrorMessage(prepared.timeoutResolution),
          promptBuild: stepPromptBuild,
          preTurnUsage: stepPreTurnUsage,
          turnStart: stepTurnStart,
          eventRelay: stepEventRelay,
          turnFinalize: stepTurnFinalize,
        });
      } finally {
        // End the agent turn span exactly once, on every return and on a throw.
        // `runFailed` is `false` only on a completed, non-timed-out turn, so the
        // span status is correct for success, error, and timeout.
        turnSpan.end(runFailed);
        // Reset the current-run holder to the `task.run` token after the turn.
        // The run stays live here, so the holder is never `undefined`. A detached
        // exec after the turn parents to `task.run`.
        currentRunParentContext = runRootSpan.parentContext;
      }
      };
      // A live run-scoped credential marker. The host-lane reuse candidate carries
      // it, so the Amendment B credential gate blocks the host warm save: the
      // run-minted API key is never revoked, so it stays valid and forces a
      // close-and-relaunch. It is a non-secret marker; the settlement reads only its
      // presence, and no report or reuse payload carries it.
      const LIVE_RUN_SCOPED_API_KEY = "paperclip-run-scoped-api-key";
      // Record the final per-resource disposition report where a test can observe
      // it. The engine never reads it back.
      const recordDispositionReport = (report: SettlementDispositionReport): void => {
        deps.onSettlementDisposition?.(report);
      };
      // The settlement sequence is the one live cleanup owner for every settled path
      // (Phase 22). It claims the ledger once, makes the pure reuse decision, then
      // runs the ordered steps: `endSession`, `settleReuse`, `stopTransport`,
      // `syncBack`, and `releaseStagingLease` (in a finally). Each step reads the run
      // state through the shared closure locals and no-ops on an empty ledger slot.
      // The Phase 3 error policy governs every step. The coordinator alone owns the
      // startup rollback.
      const settlementSteps: SettlementSteps = {
        // Derive the reuse candidate. Only a clean turn (no cause) can save. The
        // host lane would save the live runtime, but the Amendment B credential gate
        // fails there: the run-minted API key is never revoked, so a live run-scoped
        // credential stays valid and the decision discards (close-and-relaunch). The
        // sandbox lane saves its staged files, which carry no credential.
        reuseCandidate: (slots, cause) => {
          const clean = cause === null;
          if (prepared.processSessionBridge) {
            // Sandbox lane: the staged files are the reuse. Save only after a clean
            // turn and only when the run holds a staged runtime.
            if (!clean || !slots.has("staged_runtime")) return null;
            return { kind: "sandbox", causePermitsSave: true, liveRunScopedCredentials: [] };
          }
          // Host lane: save a clean persistent warm-eligible turn, but carry the
          // live run-scoped credential so the gate blocks the transfer.
          if (!slots.has("acp_runtime")) return null;
          const permits =
            clean &&
            prepared.mode === "persistent" &&
            warmIdleMs > 0 &&
            !prepared.codexSessionRetention;
          if (!permits) return null;
          return { kind: "host", causePermitsSave: true, liveRunScopedCredentials: [LIVE_RUN_SCOPED_API_KEY] };
        },
        // Close every runtime the decision did not transfer, and drop the warm entry
        // on close.
        endSession: (slots, decision) => timedPhase("end_session", async () => {
          // The fence is the one idempotent owner of the abandoned promise's
          // eventual handle. Seal it first, before every other decision
          // below, including the empty-slot and save early returns: a late
          // handle that already arrived must never race this step.
          const lateHandle = handshakeFence.seal();
          if (!slots.has("acp_runtime")) {
            await retainSanitizedCodexSessionsAfterClose({ prepared, onLog: ctx.onLog });
            return;
          }
          if (decision.kind === "save" && decision.savedId === "acp_runtime") {
            await quarantineCodexRunHomeWithoutClose({
              prepared,
              onLog: ctx.onLog,
              reason: "the runtime was transferred to the warm-session store",
            });
            return;
          }
          const baseSettlement: RuntimeSettlementPlan = runtimeSettlement ?? {
            mode: "direct",
            handle: syntheticCloseHandle(),
            reason: "paperclip cleanup",
            discardPersistentState: false,
            dropWarmEntry: false,
            recordCloseError: true,
            cancelTurnReason: null,
            skipRemoteClose: false,
          };
          // A late handle that arrived before this seal replaces the synthetic
          // placeholder, so the one close call below uses the real identity
          // `ensureSession` eventually returned.
          const settlement: RuntimeSettlementPlan = lateHandle
            ? { ...baseSettlement, handle: lateHandle }
            : baseSettlement;
          // Cancel a running turn before the close (the turn-error path).
          if (settlement.cancelTurnReason && activeTurn) {
            await withAdapterExecutionPhase(ctx, "cancel_turn", () => activeTurn!.cancel({ reason: settlement.cancelTurnReason! }).catch(() => {}));
          }
          const existing = warmHandles.get(prepared.sessionKey);
          // Re-read the duplex control-channel disposition here, at the
          // boundary that places the remote call. The settlement snapshot
          // above can predate a channel loss the bridge latches during the
          // awaited finalization work between the snapshot and this point, so
          // a stale `false` on the snapshot must not force a call onto a
          // channel that is dead by now. The read is non-mutating and only
          // adds a later-observed loss; it never clears the snapshot's `true`.
          const remoteChannelLost =
            settlement.skipRemoteClose || (prepared.paperclipBridge?.readRunDisposition?.().failed ?? false);
          // The control channel is already known lost, so no remote call can
          // reach the backend. Release the local bookkeeping only and place no
          // `runtime.close(...)` call — that call has no deadline of its own
          // and would block on the dead channel.
          if (remoteChannelLost) {
            if (warmHandleMatches(existing, runtime, settlement.handle) && existing) {
              clearWarmHandleTimer(existing);
              warmHandles.delete(prepared.sessionKey);
              flushChildStderr(existing.childStderrState);
            }
            await quarantineCodexRunHomeWithoutClose({
              prepared,
              onLog: ctx.onLog,
              reason: "the runtime close was skipped after duplex channel loss",
            });
            return;
          }
          // The handshake guard abandoned this `ensureSession` call and no late
          // handle has arrived yet. Do not close the synthetic placeholder now:
          // the real handle can still resolve later, and closing it too would
          // close the same session twice. `handshakeFence`'s own late-arrival
          // hook (armed at the `ensureSession` call site) closes it once,
          // whenever it shows up. A guarded call only ever runs on a cold
          // start, so there is no matching warm entry here to drop.
          if (handshakeAbandoned && !lateHandle) {
            await quarantineCodexRunHomeWithoutClose({
              prepared,
              onLog: ctx.onLog,
              reason: "the abandoned session handshake had not returned a closeable handle",
            });
            return;
          }
          if (
            settlement.mode === "warm_or_close" &&
            warmHandleMatches(existing, runtime, settlement.handle) &&
            existing
          ) {
            // A matching warm entry closes through the warm store, which also
            // clears its idle timer and flushes its child stderr.
            try {
              runtimeStopConfirmed = await withAdapterExecutionPhase(ctx, "close_session", () => closeWarmHandle({
                handles: warmHandles,
                key: prepared.sessionKey,
                entry: existing,
                reason: settlement.reason,
                discardPersistentState: settlement.discardPersistentState,
              }));
            } catch (closeErr) {
              await quarantineCodexRunHomeWithoutClose({
                prepared,
                onLog: ctx.onLog,
                reason: `warm runtime close failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
              });
              throw closeErr;
            }
            if (runtimeStopConfirmed) {
              await retainSanitizedCodexSessionsAfterClose({ prepared, onLog: ctx.onLog });
            } else {
              await quarantineCodexRunHomeWithoutClose({
                prepared,
                onLog: ctx.onLog,
                reason: "warm runtime close did not complete successfully",
              });
            }
            return;
          }
          const onCloseError = settlement.recordCloseError || ctx.signal?.aborted
            ? (closeErr: unknown) => recordTeardownError("runtime-close", closeErr)
            : () => {};
          let runtimeCloseConfirmed = false;
          await withAdapterExecutionPhase(ctx, "close_session", () => runtime
            .close({
              handle: settlement.handle,
              reason: settlement.reason,
              discardPersistentState: settlement.discardPersistentState,
            })
            .then(() => {
              runtimeCloseConfirmed = true;
              runtimeStopConfirmed = true;
            })
            .catch(onCloseError));
          if (settlement.dropWarmEntry && warmHandleMatches(existing, runtime, settlement.handle) && existing) {
            clearWarmHandleTimer(existing);
            warmHandles.delete(prepared.sessionKey);
          }
          if (runtimeCloseConfirmed) {
            await retainSanitizedCodexSessionsAfterClose({ prepared, onLog: ctx.onLog });
          } else {
            await quarantineCodexRunHomeWithoutClose({
              prepared,
              onLog: ctx.onLog,
              reason: "runtime.close did not complete successfully",
            });
          }
        }),
        // Perform the reuse decision. A save transfers the staged files to the site
        // store (which arms the idle policy); every other case discards the staged
        // runtime. The host warm save is closed in `endSession`.
        settleReuse: (slots, decision) => timedPhase("settle_reuse", async () => {
          if (!slots.has("staged_runtime")) return;
          if (decision.kind === "save" && decision.savedId === "staged_runtime") {
            saveStagedRuntimeAfterCleanTurn({ handles: stagedRuntimes, prepared, now: now(), observabilityCompatibilityKey: ctx.observability?.compatibilityKey });
            return;
          }
          await discardStagedRuntime({ handles: stagedRuntimes, prepared });
        }),
        // Stop both bridges in one allSettled.
        stopTransport: () => timedPhase("stop_transport", async () => {
          await stopRunTransport(prepared);
        }),
        // The site sync-back (the managed-home copy-back). The run-parented span
        // runner wraps the restore in a `sandbox.syncBack` span. The runner also
        // publishes the run parent into the runtime-parent store while the restore
        // runs, so the host mints a `traceparent` for the provider spans, and the
        // per-task restore spans parent to `sandbox.syncBack`.
        syncBack: () => timedPhase("sync_back", async () => {
          // A transport error or terminal narrative cannot authorize collecting
          // mutable provider files. Require the owned close or local OS handle.
          const stopped = runtimeStopConfirmed || (!prepared.processSessionBridge && capturedProcessExited(processIdentitySink?.localProcess));
          try {
            if (stopped) await withAdapterExecutionPhase(ctx, "instruction_collection", () => ctx.onProviderStopped?.());
          } catch {
            // Match ACP's fail-soft teardown policy without describing this as
            // a workspace restore failure or exposing paths from a raw error.
            await recordTeardownError("instruction-collection", new Error("Instruction collection failed after provider stop. No instruction save is claimed."));
          } finally {
            await withAdapterExecutionPhase(ctx, "workspace_restore", () => runRuntimeSpan("sandbox.syncBack", async () => {
              const restoreOutcome = await syncBackManagedHome(prepared);
              if (!restoreOutcome.ok) {
                workspaceRestoreFailureField = {
                  workspaceRestoreFailure: restoreOutcome.code,
                  ...(restoreOutcome.diagnostic ? { workspaceRestoreDiagnostic: restoreOutcome.diagnostic } : {}),
                };
              }
            }));
          }
        }),
        // The staging lease releases as the run's final act, AFTER the coordinator
        // reproduces the result, in the run root `finally` below. This step stays a
        // no-op in the live engine: a same-session second run must stay blocked on
        // the lease until this run fully returns, not merely until the settlement
        // sync-back finishes, so the release cannot move earlier into settlement.
        releaseStagingLease: () => {},
        recordError: async (step, error) => {
          await recordTeardownError(`settlement-${step}`, error);
        },
      };
      // Drive the attempt through the coordinator routing table. The startup step
      // returns `ready` or `settle` (or throws on a build or partial-bridge
      // failure); the coordinator runs the turn on the ready path, settles, then
      // reproduces the recorded result.
      const plan: RunPlan<AdapterExecutionResult> = {
        ledger: runResourceLedger,
        startup,
        runTurn,
        // The coordinator owns the startup rollback: `buildRuntime` runs its own
        // partial-bring-up rollback and throws, so no ledger resource is left to
        // release here.
        rollbackStartup: () => {},
        recordDisposition: recordDispositionReport,
        // The settlement sequence is the one live cleanup owner. It claims the
        // ledger, releases every settled resource, and returns the final
        // disposition report. The child stderr flushes after the sync-back on every
        // settled exit path (it stays null before the run reads the warm entry).
        settle: async (reason: SettlementReason) => {
          const cause: SettlementCause | null =
            reason.kind === "pre_turn"
              ? reason.cause
              : reason.completion.kind === "finalized"
                ? null
                : reason.completion.cause;
          const report = await settleAcpRun(runResourceLedger, cause, settlementSteps);
          recordDispositionReport(report);
          if (childStderrState) flushChildStderr(childStderrState);
        },
        reproduceResult: async (): Promise<AdapterExecutionResult> => {
          if (!capturedResult) {
            throw new Error("run coordinator reproduced a result before the run recorded one");
          }
          clearTimeout(stopTimer);
          let providerExited = false;
          const providerPid = processIdentitySink?.latest?.pid;
          if (ctx.signal?.aborted && providerPid && !prepared.processSessionBridge) {
            for (let attempt = 0; attempt < 40; attempt += 1) {
              providerExited = capturedProcessExited(processIdentitySink.localProcess);
              if (providerExited || !forcedStop) break;
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
          }
          // A forced process exit can reject ACP close after the OS has already
          // confirmed termination. Acknowledge Stop, but never grant replay.
          if (ctx.signal?.aborted && providerExited && (runtimeStopConfirmed || forcedStop)) {
            capturedResult = {
              ...capturedResult,
              ...(safeInterruptedSession && !forcedStop && !("workspaceRestoreFailure" in workspaceRestoreFailureField)
                ? { executionRecovery: { kind: "interrupted", providerStopped: true, sessionPreserved: true, actionOutcomes: "settled" },
                    sessionParams: { ...capturedResult.sessionParams, interruptedCheckpoint: true } }
                : {}),
              resultJson: { ...capturedResult.resultJson, executionCancellation: {
                state: "acknowledged", acknowledgedAt: new Date().toISOString(), forced: forcedStop,
              } },
            };
          }
          // Preserve the policy resolved for this execution target. The server
          // cannot reconstruct sandbox defaults from the stored agent config.
          capturedResult = {
            ...capturedResult,
            resultJson: {
              ...capturedResult.resultJson,
              adapterExecutionTimeout: { ...prepared.timeoutResolution },
            },
          };
          // The sync-back settlement step runs before this reproduces the result
          // (settlement precedes reproduction), so a failed workspace restore is
          // already recorded by the time we get here. Merge it into `resultJson`
          // only on a failure — a clean restore adds no new key.
          if (!("workspaceRestoreFailure" in workspaceRestoreFailureField)) {
            return capturedResult;
          }
          return {
            ...capturedResult,
            resultJson: {
              ...(capturedResult.resultJson ?? {}),
              ...workspaceRestoreFailureField,
            },
          };
        },
      };
      const result = await runAttempt(plan);
      const previousSession = parseObject(ctx.runtime.sessionParams);
      if (asString(previousSession.acpSessionId, "") && result.sessionParams?.configFingerprint
        && (previousSession.configFingerprint !== result.sessionParams.configFingerprint
          || previousSession.sessionKey !== result.sessionParams.sessionKey)) {
        return { ...result, resultJson: { ...result.resultJson,
          sessionReset: { code: "acpx_session_identity_changed", reason: "The agent configuration or execution identity changed." },
        } };
      }
      return result;
    } finally {
      // Record the in-memory evidence synchronously, but never let diagnostic
      // persistence hold the staging lease or delay the completed run's return.
      // The emitter catches sink failures, including a later rejection.
      void emitStartupReuse(onReuseEvent, "provider_process", {
        state: providerLaunchCount !== null && providerLaunchCount > 0 ? "fresh" : reusedProviderProcess ? "reused" : "unknown",
        reason: providerLaunchCount !== null && providerLaunchCount > 0 ? providerProcessReason : reusedProviderProcess ? "verified_reuse" : "evidence_missing",
      }, providerLaunchCount);
      clearTimeout(stopTimer);
      removeStopListener?.();
      removeLossListener?.();
      clearTimeout(lossDeadlineTimer);
      clearInterval(stalledToolTimer);
      // End the run root span exactly once, on every return and on a throw.
      runRootSpan.end(runFailed);
      // Release the per-session staging lease as the run's final act, AFTER the
      // coordinator settled every other resource and reproduced the result. It runs
      // last, in this `finally`, so a same-session second run stays blocked on the
      // lease until this run fully returns (not merely until the settlement
      // sync-back finishes) and an earlier teardown fault never strands the lease.
      // It stays null on a build failure (where `buildRuntime` released its own
      // partial lease) and on the host lane (no staging). The settlement stopped the
      // bridges and ran the sync-back before this point, so the ordering is
      // bridge-stop → sync-back → lease release.
      const leaseRelease = releaseStagingLease as (() => void) | null;
      if (leaseRelease) {
        const leaseStart = now();
        leaseRelease();
        // Fire-and-forget the phase timing: the release is the run's final act, so
        // the run must not await telemetry here. `emitRunPhaseTiming` swallows a
        // sink failure, so this never rejects.
        void emitRunPhaseTiming(ctx, "release_staging_lease", now() - leaseStart, "ok");
      }
    }
  };
}


export const execute = createAcpxEngineExecutor();

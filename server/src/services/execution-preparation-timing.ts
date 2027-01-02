import { runParent } from "../task-run-trace.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { withDatabaseOperation } from "@paperclipai/db";
import { EXECUTION_PREPARATION_SPAN_ATTRS, getActiveStepContext, runWithRuntimeParent } from "@paperclipai/adapter-utils/acpx-engine/startup-timing";
import { createHash } from "node:crypto";
import { isSpanContextValid, SpanStatusCode, trace, type Context, type Span } from "@opentelemetry/api";
import { noteRunStartupStep } from "./run-startup-stage.js";

type PreparationPhase = "environment_selection" | "execution_configuration" | "session"
  | "agent_read" | "chat_completion" | "conversation" | "runtime_state" | "issue_context"
  | "run_identity" | "trust_preset" | "task_context"
  | "chat_retry_admission" | "workspace_selection" | "dependency_readiness" | "issue_checkout"
  | "instance_settings" | "workspace_context" | "project_context" | "plan_wake_routing"
  | "routine_environment" | "responsible_user" | "execution_start"
  | "workspace" | "github_environment" | "github_launchers" | "run_output"
  | "workspace_validation" | "runtime_services" | "instructions" | "runtime_selection"
  | "configuration_mentions" | "configuration_github_identity" | "configuration_secrets"
  | "configuration_ai_runtime" | "configuration_skills" | "configuration_skills_adopted" | "configuration_connector_assignments"
  | "configuration_connector_skills" | "configuration_connector_delivery"
  | "configuration_mcp_skills" | "configuration_mcp_skill_bundles" | "configuration_mcp_app_context"
  | "configuration_connection_instructions" | "configuration_agent_identity"
  | "workspace_source_resolution" | "workspace_verification" | "workspace_plugin_prepare"
  | "workspace_provision_policy"
  | "workspace_base_validation"
  | "workspace_source_authorization"
  | "workspace_source_materialize"
  | "workspace_ownership_read"
  | "workspace_environment_acquire"
  | "workspace_environment_realize"
  | "workspace_provision"
  | "workspace_source_retention"
  | "workspace_binding"
  | "workspace_record_update"
  | "workspace_record_create"
  | "workspace_operation_binding"
  | "workspace_config_recording"
  | "workspace_repository_admission"
  | "workspace_project_repositories"
  | "workspace_recovery_root"
  | "github_access" | "wake_binding" | "backend_setup" | "connector_assignments"
  | "assigned_mcp" | "tool_authority" | "tool_selection" | "companion_selection" | "runner_binary"
  | "github_stop" | "coordinator_release" | "instruction_checkpoint"
  | "instruction_changes" | "warm_release" | "instruction_collection"
  | "attachment_staging" | "warm_restore" | "span_persistence" | "state_migration"
  | "retire_superseded_warm" | "wait_warm_settled" | "retire_ended_sandbox_warm"
  | "retire_warm_entry" | "warm_session_close" | "warm_instruction_collection"
  | "refresh_warm_projection" | "accounting_history" | "plugin_task_describe"
  | "instruction_copy_check" | "retire_released_controller" | "startup_context_fallback"
  | "usage_delivery" | "instruction_rehydrate" | "review_run" | "runner_env"
  | "plugin_task_owner" | "plugin_task_credentials" | "plugin_task_credential_handoff"
  | "plugin_task_resume_lookup" | "plugin_task_resumed_reset"
  | "warm_app_catalog" | "startup_reuse_emit";

export type ExecutionPhase =
  | "skills.rows"
  | "skills.repository.read"
  | "skills.version.materialize" | "skills.consume"
  | "workspace.transaction" | "workspace.transaction.entry" | "workspace.transaction.commit" | "workspace.transaction.rollback"
  | "workspace.identity_read" | "workspace.row_lock" | "workspace.provenance" | "workspace.notification" | "workspace.write"
  | "workspace.sources" | "workspace.sources.canonicalize" | "workspace.sources.inventory" | "workspace.sources.alias_scan"
  | "workspace.sources.repository_scan" | "workspace.sources.project_scan" | "workspace.provenance_lock"
  | "workspace.readers" | "workspace.readers.identity" | "workspace.readers.trust" | "workspace.readers.projects" | "workspace.readers.sources"
  | "workspace.access" | "workspace.access.privacy" | "workspace.access.inventory" | "workspace.access.authorization"
  | "workspace.access.execution" | "workspace.access.task_read" | "workspace.access.agent_read" | "workspace.access.run_read"
  | "workspace.access.workspace_read" | "workspace.access.source_read" | "workspace.access.projects_read"
  | "workspace.access.task_authorization" | "workspace.access.trust" | "workspace.access.trust.project_read"
  | "authorization.base" | "authorization.responsible_user" | "authorization.authorizing_user"
  | "authorization.task_privacy" | "authorization.project_privacy"
  | "workspace.repository.binding" | "workspace.repository.current_policy" | "workspace.repository.acquisition"
  | "workspace.repository.catalog" | "workspace.repository.receipts" | "workspace.repository.paths"
  | "workspace.repository.fs_prepare" | "workspace.repository.publication" | "workspace.repository.lock_wait"
  | "workspace.repository.critical_section" | "workspace.repository.lock_release" | "workspace.repository.checkout_identity"
  | "workspace.repository.state_write" | "workspace.repository.ownership_read" | "workspace.repository.ownership_verify"
  | "workspace.repository.materialize" | "workspace.repository.git_origin" | "workspace.repository.git_branch"
  | "workspace.repository.git_commit" | "workspace.repository.ownership_write" | "workspace.repository.ignore_rules"
  | "workspace.repository.db.issue" | "workspace.repository.db.workspace" | "workspace.repository.db.agent"
  | "workspace.repository.db.project" | "workspace.repository.db.run"
  | "connectors.github.catalog" | "connectors.github.connections" | "connectors.github.grants"
  | "connectors.github.grant_members" | "connectors.github.membership"
  | "connectors.github.refresh" | "connectors.github.credentials" | "connectors.github.repositories"
  | "connectors.github.grant_lock" | "connectors.github.grant_write" | "connectors.github.webhooks"
  | "connectors.github.refresh.transaction" | "connectors.github.refresh.transaction.entry"
  | "connectors.github.refresh.transaction.commit" | "connectors.github.refresh.transaction.rollback"
  | "workspace.materialize.directories" | "workspace.materialize.source_identity"
  | "workspace.checkout.lookup" | "workspace.checkout.git_auth" | "workspace.checkout.git_clone"
  | "workspace.checkout.git_ref" | "workspace.checkout.publish"
  | "workspace.checkout.cache_lookup" | "workspace.checkout.cache_publish"
  | "runtime_selection.review" | "runtime_selection.contract_read" | "runtime_selection.contract_ensure"
  | "runtime_selection.resume" | "runtime_selection.recovery_profile" | "runtime_selection.profile" | "runtime_selection.interactions"
  | "runtime_selection.provider_discovery" | "runtime_selection.codex_cli_version" | "runtime_selection.workspace_migration" | "runtime_selection.antigravity_swarm" | "runtime_selection.runtime_context" | "runtime_selection.bootstrap" | "runtime_selection.run_write" | "runtime_selection.finalization_write"
  | "runtime_selection.transaction" | "runtime_selection.transaction.entry" | "runtime_selection.transaction.commit" | "runtime_selection.transaction.rollback"
  | "runtime_selection.row_lock" | "runtime_selection.workspace_sync" | "runtime_selection.skill_assets"
  | "runtime_context.instructions" | "runtime_context.skills" | "runtime_context.mcp"
  | "runtime_context.asset_read" | "runtime_context.asset_manifest" | "runtime_context.asset_cache" | "runtime_context.asset_materialize" | "runtime_context.asset_verify"
  | "workspace_sync.snapshot_git" | "workspace_sync.snapshot_baseline" | "workspace_sync.pack" | "workspace_sync.seed_verify" | "workspace_sync.stage_workspace" | "workspace_sync.restore"
  | "workspace_sync.run_read" | "workspace_sync.descriptor_directory" | "workspace_sync.descriptor_read"
  | "workspace_sync.prepare_host_current" | "workspace_sync.prepare_durable_seed" | "workspace_sync.prepare_adopt_remote"
  | "workspace_sync.archive_hash" | "workspace_sync.warm_stamp" | "workspace_sync.durable_seed_verify"
  | "workspace_sync.manifests_persist" | "workspace_sync.descriptor_write" | "workspace_sync.reference_write"
  | "workspace_sync.source_root" | "workspace_sync.repositories" | "workspace_sync.ignore_rules"
  | "workspace_sync.seed_generation" | "workspace_sync.seed_lookup" | "workspace_sync.seed_publish"
  | "workspace_sync.seed_cache_copy" | "workspace_sync.seed_cache_sync" | "workspace_sync.seed_cache_hash"
  | "workspace_sync.seed_cache_capacity" | "workspace_sync.seed_cache_evict" | "workspace_sync.seed_cache_locked_publish"
  | "workspace_sync.seed_read_copy" | "workspace_sync.seed_read_hash" | "workspace_sync.seed_read_touch"
  | "workspace_sync.git_clone" | "workspace_sync.git_archive" | "workspace_sync.seed_replay" | "workspace_sync.seed_persist"
  | "workspace_sync.git_index_refresh"
  | "workspace_sync.overlay_copy" | "workspace_sync.overlay_archive" | "workspace_sync.deleted_manifest"
  | "workspace_sync.seed_extract" | "workspace_sync.seed_snapshot" | "workspace_sync.seed_cleanup"
  | "workspace_sync.inbound_barrier" | "workspace_sync.transfer" | "workspace_sync.progress"
  | "connectors.browser_use.resolve" | "connectors.speko.resolve" | "connectors.slack.resolve" | "connectors.microsoft_teams.resolve" | "connectors.discord.resolve" | "connectors.agentmail.resolve"
  | "connectors.browser_use.connection" | "connectors.browser_use.catalog" | "connectors.browser_use.grant"
  | "connectors.discovery.auth" | "connectors.discovery.audit"
  | "connectors.discovery.scheduled" | "connectors.discovery.queue" | "connectors.discovery.build" | "connectors.discovery.agent" | "connectors.discovery.candidates"
  | "connectors.discovery.connections" | "connectors.discovery.github" | "connectors.discovery.slack" | "connectors.discovery.microsoft_teams" | "connectors.discovery.discord" | "connectors.discovery.speko"
  | "connectors.browser_use.resolve" | "connectors.speko.resolve" | "connectors.slack.resolve" | "connectors.microsoft_teams.resolve" | "connectors.telegram.resolve" | "connectors.agentmail.resolve"
  | "connectors.browser_use.connection" | "connectors.browser_use.catalog" | "connectors.browser_use.grant"
  | "connectors.discovery.auth" | "connectors.discovery.audit"
  | "connectors.discovery.scheduled" | "connectors.discovery.queue" | "connectors.discovery.build" | "connectors.discovery.agent" | "connectors.discovery.candidates"
  | "connectors.discovery.connections" | "connectors.discovery.github" | "connectors.discovery.slack" | "connectors.discovery.microsoft_teams" | "connectors.discovery.telegram" | "connectors.discovery.speko"
  | "connectors.discovery.connections.transaction" | "connectors.discovery.connections.transaction.catalog_entries"
  | "connectors.discovery.connections.transaction.matched_connections"
  | "connectors.discovery.connections.availability" | "connectors.discovery.connections.descriptors"
  | "connectors.discovery.policy" | "connectors.discovery.on_demand_policy"
  | "assigned_mcp.list_tools" | "assigned_mcp.prepare_listing" | "assigned_mcp.resolve_catalog" | "assigned_mcp.admit_schemas"
  | "connectors.slack.candidates" | "connectors.slack.authority" | "connectors.slack.profile"
  | "connectors.slack.settings" | "connectors.slack.identity" | "connectors.slack.credentials" | "connectors.slack.revision"
  | "connectors.slack.authority.transaction" | "connectors.slack.authority.transaction.entry" | "connectors.slack.authority.transaction.commit" | "connectors.slack.authority.transaction.rollback"
  | "connectors.slack.catalog.transaction" | "connectors.slack.catalog.transaction.entry" | "connectors.slack.catalog.transaction.commit" | "connectors.slack.catalog.transaction.rollback"
  | "connectors.slack.catalog.lock" | "connectors.slack.catalog.entries" | "connectors.slack.catalog.write" | "connectors.slack.catalog.profile"
  | "connectors.microsoft_teams.candidates" | "connectors.microsoft_teams.authority" | "connectors.microsoft_teams.profile"
  | "connectors.microsoft_teams.settings" | "connectors.microsoft_teams.identity" | "connectors.microsoft_teams.credentials" | "connectors.microsoft_teams.revision"
  | "connectors.microsoft_teams.authority.transaction" | "connectors.microsoft_teams.authority.transaction.entry" | "connectors.microsoft_teams.authority.transaction.commit" | "connectors.microsoft_teams.authority.transaction.rollback"
  | "connectors.microsoft_teams.catalog.transaction" | "connectors.microsoft_teams.catalog.transaction.entry" | "connectors.microsoft_teams.catalog.transaction.commit" | "connectors.microsoft_teams.catalog.transaction.rollback"
  | "connectors.microsoft_teams.catalog.lock" | "connectors.microsoft_teams.catalog.entries" | "connectors.microsoft_teams.catalog.write" | "connectors.microsoft_teams.catalog.profile"
  | "connectors.discord.candidates" | "connectors.discord.authority" | "connectors.discord.profile"
  | "connectors.discord.settings" | "connectors.discord.identity" | "connectors.discord.credentials" | "connectors.discord.revision"
  | "connectors.discord.authority.transaction" | "connectors.discord.authority.transaction.entry" | "connectors.discord.authority.transaction.commit" | "connectors.discord.authority.transaction.rollback"
  | "connectors.discord.catalog.transaction" | "connectors.discord.catalog.transaction.entry" | "connectors.discord.catalog.transaction.commit" | "connectors.discord.catalog.transaction.rollback"
  | "connectors.discord.catalog.lock" | "connectors.discord.catalog.entries" | "connectors.discord.catalog.write" | "connectors.discord.catalog.profile"
  | "connectors.telegram.catalog.lock" | "connectors.telegram.catalog.entries"
  | "storage.snapshot.prior_attempts" | "storage.snapshot.encrypt" | "storage.snapshot.digest" | "storage.snapshot.put"
  | "storage.snapshot.verify" | "storage.snapshot.download" | "storage.snapshot.decrypt" | "storage.snapshot.verify_plaintext"
  | "storage.snapshot.publish" | "workspace.snapshot.sandbox_restore"
  | "workspace.snapshot.sandbox_upload" | "workspace.snapshot.sandbox_extract"
  | "workspace.remote.export_cleanup" | "workspace.remote.snapshot_lookup" | "workspace.remote.retired_check"
  | "workspace.remote.snapshot_download" | "workspace.remote.directory_prepare" | "workspace.remote.repositories"
  | "workspace.remote.recovery_attachments" | "workspace.remote.commit" | "workspace.remote.provision"
  | "workspace.remote.initial_save"
  | "execution.runtime" | "execution.workspace_ownership" | "execution.workspace_finalize" | "execution.workspace_restore" | "execution.workspace_commit"
  | "execution.workspace_export" | "execution.workspace_manifest_write" | "execution.workspace_copyback"
  | "execution.workspace_ownership_wait" | "execution.realtime"
  | "execution.usage" | "execution.native_finalize"
  | "execution.plugin_dispatch" | "execution.plugin_prepare" | "execution.plugin_project_auth" | "execution.plugin_submit" | "execution.plugin_connection"
  | "environment.acquire.resolve_environment" | "environment.acquire.reusable_lease_probe" | "environment.acquire.lease" | "environment.acquire.activity_log" | "environment.acquire.resolve_transport"
  | "environment.acquire.config" | "environment.acquire.resume_rpc" | "environment.acquire.create_rpc" | "environment.acquire.db_record"
  | "environment.realize.remote_target" | "environment.realize.remote_prepare" | "environment.realize.remote_persist"
  | "environment.realize.supports_tasks" | "environment.realize.lease_metadata_pre" | "environment.realize.driver_realize" | "environment.realize.provision" | "environment.realize.persist_metadata" | "environment.realize.resolve_target"
  | "execution.usage_startup" | "execution.mcp_handoff" | "execution.secret_store" | "execution.dispatch_admission" | "execution.budget_reservation" | "execution.dispatch_gate"
  | "completion.run" | "completion.output" | "completion.terminal_write" | "completion.cost" | "completion.liveness" | "completion.summary"
  | "response.transaction" | "response.transaction.entry" | "response.transaction.commit" | "response.transaction.rollback" | "response.row_lock" | "response.write"
  | "response.resolve" | "response.authorize" | "response.add_comment" | "response.activity" | "response.publish";

// recordRunId: the run whose preparation log receives nested measureRunPhase
// steps. A traced step opens its own scope, so it carries its preparation
// ancestor's target; other scopes (execution attempts) never record.
type RunScope = { runId: string; phase: string; parent?: Context; span?: Span; ended: boolean; details: Map<string, number>; recordRunId?: string };
const ownership = new AsyncLocalStorage<RunScope>();
const endpointEnabled = () => Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());

const repositoryCacheOutcomes = ["disabled", "hit", "miss", "published", "already_present", "contended", "capacity", "budget", "invalid", "error"] as const;
export type RepositoryObjectCacheOutcome = typeof repositoryCacheOutcomes[number];

export function recordRepositoryObjectCacheDetail(detail: {
  outcome?: RepositoryObjectCacheOutcome;
  referenceSupplied?: boolean;
}): void {
  const owned = ownership.getStore();
  if (!endpointEnabled() || !owned?.parent || owned.ended) return;
  try {
    const span = trace.getSpan(owned.parent);
    if (detail.outcome && repositoryCacheOutcomes.includes(detail.outcome)) {
      span?.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.repositoryCacheOutcome, detail.outcome);
    }
    if (typeof detail.referenceSupplied === "boolean") {
      span?.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.repositoryCacheReferenceSupplied, detail.referenceSupplied);
    }
  } catch {}
}

export function recordConnectionCatalogCounts(catalogEntryCount: number, connectionCount: number): void {
  const owned = ownership.getStore();
  if (!endpointEnabled() || owned?.phase !== "connectors.discovery.connections.transaction" || !owned.span || owned.ended) return;
  try {
    const span = owned.span;
    if (Number.isSafeInteger(catalogEntryCount) && catalogEntryCount >= 0) {
      span.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.catalogEntryCount, catalogEntryCount);
    }
    if (Number.isSafeInteger(connectionCount) && connectionCount >= 0) {
      span.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.connectionCount, connectionCount);
    }
  } catch {}
}

export function getRunExecutionTraceContext(runId: string): Context | undefined {
  const owned = ownership.getStore();
  return endpointEnabled() && owned?.runId === runId && !owned.ended ? owned.parent : undefined;
}

/** Inspect only the current async scope; unrelated authorization must not consume its detail budget. */
export function isRunPhaseActive(phase: ExecutionPhase): boolean {
  const owned = ownership.getStore();
  return endpointEnabled() && owned?.phase === phase && !owned.ended;
}

/**
 * Named preparation phases per run for the run log, so a slow step before
 * dispatch is visible without an OTLP endpoint. Bounded: phases under 50 ms are
 * left out, at most 200 per run, and at most 256 runs are held until drained.
 */
export type RecordedPreparationPhase = { dispatchBoundary?: "callback"; name: string; startedAtMs: number; endedAtMs: number; outcome: "ok" | "failed" };
const recordedPreparationPhases = new Map<string, RecordedPreparationPhase[]>();
const MIN_RECORDED_PHASE_MS = 50;
const MAX_RECORDED_PHASES_PER_RUN = 200;
const MAX_RECORDED_RUNS = 256;

const PRE_DISPATCH_EXECUTION_PHASES = new Set<ExecutionPhase>([
  "execution.mcp_handoff",
  "execution.secret_store",
  "execution.budget_reservation",
  "execution.dispatch_gate",
]);

function isPreparationPhaseName(name: string): boolean {
  return name.startsWith("heartbeat.prepare.");
}

export function recordPreDispatchPhase(runId: string, phase: RecordedPreparationPhase): void {
  recordPreparationPhase(runId, phase);
}

function recordPreparationPhase(runId: string, phase: RecordedPreparationPhase) {
  if (phase.endedAtMs - phase.startedAtMs < MIN_RECORDED_PHASE_MS) return;
  let phases = recordedPreparationPhases.get(runId);
  if (!phases) {
    if (recordedPreparationPhases.size >= MAX_RECORDED_RUNS) {
      const oldest = recordedPreparationPhases.keys().next().value;
      if (oldest !== undefined) recordedPreparationPhases.delete(oldest);
    }
    phases = [];
    recordedPreparationPhases.set(runId, phases);
  }
  if (phases.length < MAX_RECORDED_PHASES_PER_RUN) phases.push(phase);
}

/** Returns and forgets the recorded preparation phases of a run. */
export function drainRunPreparationPhases(runId: string): RecordedPreparationPhase[] {
  const phases = recordedPreparationPhases.get(runId) ?? [];
  recordedPreparationPhases.delete(runId);
  return phases;
}

function measure<T>(runId: string, name: string, work: () => T | Promise<T>, independent = false, counts: { fileCount?: number; bytes?: number } = {}, activeParent?: Context, recordRunId?: string): Promise<T> {
  const startedAtMs = Date.now();
  // The board's startup status follows the same timed steps (run-startup-stage).
  try { noteRunStartupStep(runId, name); } catch { /* Status display never fails the work. */ }
  const operation = measureTraced(runId, name, work, independent, counts, activeParent, recordRunId);
  // Only pre-dispatch preparation reaches the run log here; execution attempts
  // and runtime timings belong to the turn, not to the next attempt's prepare.
  if (isPreparationPhaseName(name)) operation.then(
    () => recordPreparationPhase(runId, { name, startedAtMs, endedAtMs: Date.now(), outcome: "ok" }),
    () => recordPreparationPhase(runId, { name, startedAtMs, endedAtMs: Date.now(), outcome: "failed" }),
  );
  return operation;
}

function measureTraced<T>(runId: string, name: string, work: () => T | Promise<T>, independent = false, counts: { fileCount?: number; bytes?: number } = {}, activeParent?: Context, recordRunId?: string): Promise<T> {
  let operation: Promise<T> | undefined;
  const run = (span?: Span, parent?: Context) => {
    if (operation) return operation;
    const previous = ownership.getStore();
    const owned: RunScope = { runId, phase: name, span,
      parent: parent ?? (!independent && previous?.runId === runId && !previous.ended ? previous.parent : undefined),
      ended: false,
      details: !independent && previous?.runId === runId ? previous.details : new Map<string, number>(),
      recordRunId,
    };
    operation = withDatabaseOperation(name, () => Promise.resolve().then(() =>
      ownership.run(owned, () => runWithRuntimeParent(owned.parent, work))).then(value => {
        try { span?.end(); } catch {}
        owned.ended = true;
        return value;
      }, error => {
        try { span?.setStatus({ code: SpanStatusCode.ERROR }); } catch {}
        try { span?.end(); } catch {}
        owned.ended = true;
        throw error;
      }));
    return operation;
  };
  if (!endpointEnabled()) {
    // No tracer: still scope the run so nested measureRunPhase steps reach the run log.
    const previous = ownership.getStore();
    const owned: RunScope = { runId, phase: name, parent: undefined, ended: false,
      details: !independent && previous?.runId === runId ? previous.details : new Map<string, number>(),
      recordRunId };
    return withDatabaseOperation(name, () => ownership.run(owned, async () => {
      try { return await work(); } finally { owned.ended = true; }
    }));
  }
  try {
    const local = independent ? undefined : activeParent ?? getRunExecutionTraceContext(runId);
    const parent = local ?? runParent(runId);
    const ambient = local ? undefined : trace.getActiveSpan()?.spanContext();
    const trigger = ambient && ambient.traceId !== trace.getSpanContext(parent)?.traceId ? ambient : undefined;
    const traced = trace.getTracer(name.startsWith("heartbeat.prepare.") ? "paperclip.heartbeat-preparation"
      : name.startsWith("native.controller.") ? "paperclip.native-controller" : "paperclip.execution").startActiveSpan(name, {
      attributes: { [EXECUTION_PREPARATION_SPAN_ATTRS.runId]: createHash("sha256").update(runId).digest("hex").slice(0, 12),
        ...(name === "execution.dispatch_admission" ? { "paperclip.task.run.dispatch_boundary": "wrapper" } : {}),
        ...Object.fromEntries((["fileCount", "bytes"] as const).flatMap(key =>
          typeof counts[key] === "number" && Number.isSafeInteger(counts[key]) && counts[key]! >= 0
            ? [[EXECUTION_PREPARATION_SPAN_ATTRS[key], counts[key]!]] : [])),
      },
      ...(trigger && isSpanContextValid(trigger) ? { links: [{ context: trigger }] } : {}),
    }, parent, span => {
      let childContext: Context | undefined;
      try { childContext = trace.setSpan(parent, span); } catch {}
      return run(span, childContext);
    });
    void Promise.resolve(traced).catch(() => undefined);
  } catch {}
  return operation ?? run();
}

type WorktreeState = "created" | "reused" | "none" | "recovery";
type Attempt = { root: RunScope; state?: WorktreeState | "conflict" };
const attempts = new AsyncLocalStorage<Attempt>();

export function recordRunWorktree(runId: string, state: WorktreeState) {
  const attempt = attempts.getStore();
  if (!attempt || attempt.root.runId !== runId || attempt.root.ended ||
      !["created", "reused", "none", "recovery"].includes(state)) return;
  attempt.state = attempt.state && attempt.state !== state ? "conflict" : state;
  try { attempt.root.span?.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.worktreeState, attempt.state); } catch {}
}

// A slow or failed diagnostic read must never delay execution or span completion.
export function recordRunHistory(runId: string, attempt: "original" | "retry" | "recovery" | "unknown",
  read: () => Promise<"first" | "follow_up" | "unknown">) {
  const root = attempts.getStore()?.root;
  if (!root || root.runId !== runId || root.ended) return;
  try {
    if (!root.span?.isRecording()) return;
    root.span.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.attemptClass, attempt);
  } catch { return; }
  void Promise.resolve().then(read).then(value => {
    if (!root.ended && ["first", "follow_up"].includes(value))
      root.span?.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.inputClass, value);
  }).catch(() => {});
}

export function attemptContext(runId: string): Context | undefined {
  const root = attempts.getStore()?.root;
  return endpointEnabled() && root?.runId === runId && !root.ended ? root.parent : undefined;
}

export function withRunExecutionTiming<T>(runId: string, work: () => T | Promise<T>): Promise<T> {
  return measure(runId, "task.execution_attempt", () => {
    const root = ownership.getStore()!;
    try {
      root.span?.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.attemptClass, "unknown");
      root.span?.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.inputClass, "unknown");
      root.span?.setAttribute(EXECUTION_PREPARATION_SPAN_ATTRS.worktreeState, "unknown");
    } catch {}
    return attempts.run({ root }, work);
  }, true);
}

export function withRunWorkspaceFinalizationTiming<T>(runId: string, work: () => T | Promise<T>): Promise<T> {
  return measure(runId, "task.workspace_finalization", work, true);
}

export function withRunResponsePresentationTiming<T>(runId: string, work: () => T | Promise<T>): Promise<T> {
  const owned = ownership.getStore();
  if (owned?.runId === runId && owned.phase === "task.response_presentation" && !owned.ended) {
    return withDatabaseOperation("task.response_presentation", async () => work());
  }
  return measure(runId, "task.response_presentation", work, true);
}

const workspacePhases = new AsyncLocalStorage<{ phase: ExecutionPhase }[]>();

export function withWorkspacePhaseTracking<T>(active: { phase: ExecutionPhase }[], work: () => Promise<T>): Promise<T> {
  return workspacePhases.run(active, work);
}

export function measureRunPhase<T>(phase: ExecutionPhase, work: () => T | Promise<T>, counts?: { fileCount?: number; bytes?: number }): Promise<T> {
  const active = workspacePhases.getStore();
  const entry = active && phase.startsWith("execution.workspace_") ? { phase } : undefined;
  if (entry) active?.push(entry);
  const result = withDatabaseOperation(phase, async () => {
    const owned = ownership.getStore();
    if (!owned || owned.ended) return work();
    const count = owned.details.get(phase) ?? 0;
    if (count >= 16) return work();
    owned.details.set(phase, count + 1);
    // A step inside a preparation phase reaches the run log with or without a tracer.
    const recordedRunId =
      isPreparationPhaseName(owned.phase) || PRE_DISPATCH_EXECUTION_PHASES.has(phase)
        ? owned.runId
        : owned.recordRunId ?? null;
    const startedAtMs = Date.now();
    let outcome: RecordedPreparationPhase["outcome"] = "failed";
    try {
      // A startup step can be more specific than the owning run phase. Keep that
      // causal parent while the child publishes its own context to plugin workers.
      const value = endpointEnabled()
        ? await measure(owned.runId, phase, work, false, counts, getActiveStepContext()?.parentContext as Context | undefined, recordedRunId ?? undefined)
        : await work();
      outcome = "ok";
      return value;
    } finally {
      if (recordedRunId) recordPreparationPhase(recordedRunId, { name: phase, startedAtMs, endedAtMs: Date.now(), outcome });
    }
  });
  if (!active || !entry) return result;
  return result.finally(() => { active.splice(active.indexOf(entry), 1); });
}

export function beginRunPhase(phase: ExecutionPhase): (failed?: boolean) => void {
  const owned = ownership.getStore();
  if (!endpointEnabled() || !owned?.parent || owned.ended) return () => {};
  const count = owned.details.get(phase) ?? 0;
  if (count >= 16) return () => {};
  owned.details.set(phase, count + 1);
  try {
    const span = trace.getTracer("paperclip.execution").startSpan(phase, {
      attributes: { [EXECUTION_PREPARATION_SPAN_ATTRS.runId]: createHash("sha256").update(owned.runId).digest("hex").slice(0, 12) },
    }, owned.parent);
    let ended = false;
    return failed => {
      if (ended) return;
      ended = true;
      if (failed) { try { span.setStatus({ code: SpanStatusCode.ERROR }); } catch {} }
      try { span.end(); } catch {}
    };
  } catch { return () => {}; }
}

export function measureToolDiscovery<T>(schedule: (work: () => Promise<T>) => Promise<T>, work: () => Promise<T>): Promise<T> {
  return measureRunPhase("connectors.discovery.scheduled", async () => {
    const queued = beginRunPhase("connectors.discovery.queue");
    const build = AsyncLocalStorage.bind(() => {
      queued();
      return measureRunPhase("connectors.discovery.build", work);
    });
    let failed = false;
    try { return await schedule(build); }
    catch (error) { failed = true; throw error; }
    finally { queued(failed); }
  });
}

export function withControllerOperation<T>(phase: PreparationPhase, work: () => T | Promise<T>): Promise<T> {
  return withDatabaseOperation(`native.controller.${phase}`, async () => work());
}

export function createRunPreparationTiming(runId: string, scope: "heartbeat.prepare" | "native.controller" = "heartbeat.prepare") {
  return <T>(phase: PreparationPhase, work: () => T | Promise<T>): Promise<T> => measure(runId, `${scope}.${phase}`, work);
}

const workspaceSyncDetailPhases = {
  "workspace.export": "execution.workspace_export",
  "workspace.manifest_write": "execution.workspace_manifest_write",
  "workspace.copyback": "execution.workspace_copyback",
  "workspace.source_root": "workspace_sync.source_root",
  "workspace.repositories": "workspace_sync.repositories",
  "workspace.ignore_rules": "workspace_sync.ignore_rules",
  "workspace.seed_generation": "workspace_sync.seed_generation",
  "workspace.seed_lookup": "workspace_sync.seed_lookup",
  "workspace.seed_read_copy": "workspace_sync.seed_read_copy",
  "workspace.seed_read_hash": "workspace_sync.seed_read_hash",
  "workspace.seed_read_touch": "workspace_sync.seed_read_touch",
  "workspace.seed_publish": "workspace_sync.seed_publish",
  "workspace.seed_cache_copy": "workspace_sync.seed_cache_copy",
  "workspace.seed_cache_sync": "workspace_sync.seed_cache_sync",
  "workspace.seed_cache_hash": "workspace_sync.seed_cache_hash",
  "workspace.seed_cache_capacity": "workspace_sync.seed_cache_capacity",
  "workspace.seed_cache_evict": "workspace_sync.seed_cache_evict",
  "workspace.seed_cache_locked_publish": "workspace_sync.seed_cache_locked_publish",
  "workspace.git_clone": "workspace_sync.git_clone",
  "workspace.git_archive": "workspace_sync.git_archive",
  "workspace.git_index_refresh": "workspace_sync.git_index_refresh",
  "workspace.seed_replay": "workspace_sync.seed_replay",
  "workspace.seed_persist": "workspace_sync.seed_persist",
  "workspace.overlay_copy": "workspace_sync.overlay_copy",
  "workspace.overlay_archive": "workspace_sync.overlay_archive",
  "workspace.deleted_manifest": "workspace_sync.deleted_manifest",
  "workspace.seed_extract": "workspace_sync.seed_extract",
  "workspace.seed_snapshot": "workspace_sync.seed_snapshot",
  "workspace.seed_cleanup": "workspace_sync.seed_cleanup",
  "workspace.inbound_barrier": "workspace_sync.inbound_barrier",
  "workspace.transfer": "workspace_sync.transfer",
  "workspace.progress": "workspace_sync.progress",
} as const satisfies Record<string, ExecutionPhase>;

export function isWorkspaceSyncDetailPhase(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(workspaceSyncDetailPhases, name);
}

const workspaceSyncPhases: Readonly<Record<string, ExecutionPhase>> = {
  ...workspaceSyncDetailPhases,
  "snapshot.git": "workspace_sync.snapshot_git", "snapshot.baseline": "workspace_sync.snapshot_baseline",
  pack: "workspace_sync.pack", "seed.verify": "workspace_sync.seed_verify",
  "stage.workspace": "workspace_sync.stage_workspace", "restore.workspace": "workspace_sync.restore",
  "workspace.restore": "execution.workspace_restore",
};

export function measureWorkspaceSyncPhase<T>(name: string, work: () => Promise<T>): Promise<T> {
  return Object.prototype.hasOwnProperty.call(workspaceSyncPhases, name) ? measureRunPhase(workspaceSyncPhases[name]!, work) : work();
}

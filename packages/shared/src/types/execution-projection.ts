export interface ExecutionBlocker {
  /** Null when live execution authority itself blocks continuation. */
  recoveryActionId: string | null;
  runId: string | null;
  agentId: string | null;
  cause: string;
  nextAction: string;
  runStatus?: string | null;
  runError?: string | null;
  /** Candidate only: admission must still verify termination and all gates. */
  canContinue?: boolean;
  /** Explicit Retry candidate; the server rechecks stop proof and execution gates. */
  canRetry?: boolean;
  /** Required workspace files must be recovered before another provider turn. */
  workspaceRepairRequired?: boolean;
  canRecordWorkspaceRepair?: boolean;
  canReconstructWorkspace?: boolean;
  workspaceReconstructionPending?: boolean;
  workspaceRecoveryStatusVersion?: number;
  savedMessageCount?: number;
  workspaceRecovery?: {
    status: "queued" | "recovering" | "blocked" | "recovered";
    stage: "verifying_stop" | "restoring_files" | "saving_receipts";
    canRetry: boolean;
    message: string;
  };
}

/**
 * Where a queued, never-started run waits while its agent's concurrency limit
 * is full. Position follows the order the server starts the agent's queued runs.
 */
export interface ExecutionAgentQueue {
  agentId: string;
  agentName: string;
  /** The agent's concurrency limit (runtimeConfig.heartbeat.maxConcurrentRuns, as enforced). */
  maxConcurrentRuns: number;
  concurrencyConfigurable?: boolean;
  /** The agent's runs that are running now. */
  runningCount: number;
  /** 1-based place among the agent's queued runs; 1 starts when the next slot frees. */
  position: number;
  /** All of the agent's queued runs. */
  queuedCount: number;
}

/**
 * A pending workspace selection whose binding revision moved on. Queued runs
 * stay queued until the same request confirms it via `select_workspace`
 * against `expectedBindingRevision`; surfaces must show this, not bare Queued.
 */
export interface PendingWorkspaceSelectionStale {
  code: "pending_workspace_selection_stale";
  recoverable: true;
  action: "select_workspace";
  /** Current binding revision to confirm against. */
  expectedBindingRevision: number;
  requestKey: string | null;
}

/** Presentation of existing execution records, not a second task status machine. */
export interface ExecutionProjection {
  /** Whether the board can stop this run, including an unstarted scheduled retry. */
  canStop?: boolean;
  phase:
    | "working"
    | "waiting_for_provider"
    | "reconnecting"
    | "retry_scheduled"
    | "finishing"
    | "recovery_needed"
    | "waiting_for_access"
    | "waiting_for_answer"
    | "queued"
    | "completed"
    | "failed";
  label: string;
  cause: string | null;
  lastConfirmedActivityAt: string | null;
  retryAt: string | null;
  attempt: number;
  maxAttempts: number;
  recoveryOwner: "agent" | "board" | null;
  nextAction: string | null;
  permittedActions: Array<"inspect_run" | "inspect_recovery">;
  predecessorRunId: string | null;
  successorRunId: string | null;
  /** The operator must ask the provider to collect this specific queued run or open offer. */
  manualPickup?: "claude_duet";
  manualPickupExpiresAt?: string;
  museDetectorOverdue?: true;
  /** A terminal assignment expired before this provider accepted it. No action is authorized by this fact. */
  pickupExpiredFor?: "openai_dot" | "grok_bot" | "claude_duet" | "muse";
  /** Set when phase is "queued" because the agent's concurrency limit is full (cause "agent_at_capacity"). */
  agentQueue?: ExecutionAgentQueue | null;
  /** Set when phase is "queued" behind a stale pending workspace selection. */
  pendingWorkspaceSelectionStale?: PendingWorkspaceSelectionStale | null;
}

/** These incidents require an explicit reconciliation, never a generic Retry. */
export const EXECUTION_RECONCILIATION_CAUSES = [
  "uncertain_provider_action",
  "uncertain_external_action",
  "uncertain_control_plane_action",
  "completed_action_context_missing",
  "continuation_evidence_incomplete",
  "execution_finalization_deadline_exceeded",
  "execution_recovery_budget_exhausted",
  "provider_effect_inventory_unavailable",
  "provider_failure_meaning_unverified",
  "provider_ownership_unverified",
  "native_provider_terminal_failed",
  "acpx_stalled_tool",
  "native_governed_wait_settlement_pending",
  "native_event_replay_conflict",
  "native_session_cleanup_quarantined",
  "native_session_retry_exhausted",
  "native_restart_recovery_blocked",
  "native_continuation_requires_reconciliation",
  "native_provider_side_effect_pending",
  "legacy_execution_requires_reconciliation",
] as const;
export function requiresExecutionReconciliation(
  cause: string | null | undefined,
): boolean {
  return EXECUTION_RECONCILIATION_CAUSES.some((value) => value === cause);
}

export interface ExecutionReconciliation {
  runId: string;
  providerStopped: true;
  /** Only the exact namespace-unverified Native ownership hold accepts these. */
  controllerStopped?: true;
  controllerAuthorityDigest?: string;
  actionOutcome: "completed" | "not_performed" | "mixed";
  outcomeEvidence: string;
  /** Operator evidence bound to this failed run; required after workspace restore failure. */
  workspaceRepairEvidence?: string;
  workspaceReconstruction?: {
    schema: "paperclip.workspace-reconstruction.v1";
    leaseId: string;
    resultId: string;
    descriptorSha256: string;
    missingWork: string;
    sources: Array<{ attachmentId: string; sha256: string; byteSize: number; filename: string | null }>;
    interveningExecutions?: Array<{ runId: string; recoveryActionId: string; evidenceSha256: string }>;
  };
  /**
   * The system continued from the last committed workspace save because the
   * retained source of this run could not be verified. Its unsaved files were
   * never applied; when readable they are attached to the task, unverified.
   */
  retainedSourceFallback?: {
    schema: "paperclip.retained-source-fallback.v1";
    outcome: "retained_source_unverifiable_continued_from_last_saved";
    workspaceId: string;
    abandonedEpoch: number;
    epoch: number;
    snapshotId: string | null;
    quarantine:
      | { state: "captured"; attachmentId: string; filename: string; sha256: string; byteSize: number }
      | { state: "unreadable"; reason: string };
  };
}
/** A task-level view of one interruption. Diagnostics keep the underlying runs
 * and recovery records; ordinary product surfaces render this projection. */
export interface TaskInterruptionPresentation {
  retryStoppedBeforeStart?: true;
  expiredAcceptedAssignment?: "openai_dot" | "grok_bot" | "claude_duet";
  providerFailure?: import("../provider-failure.generated.js").ProviderFailure;
  workspaceFailure?: { message: string };
  runtimeSecretFailure?: { body: string; nextAction: string };
  /**
   * The agent's run configuration (skills, instructions, connected tools, or
   * launch arguments) exceeded a deterministic runner or provider limit before
   * work started (`native_run_payload_too_large`). Plain-language copy only;
   * never raw internal IDs, file paths, or stack traces.
   */
  configurationLimitFailure?: {
    message: string;
    manageSkills?: boolean;
  };
  /**
   * A configured workspace setup command exited non-zero before the agent
   * started (`setup_failed`). Bounded and redacted: the step, the configured
   * command, its exit status and a short tail of its output.
   */
  setupFailure?: {
    step: "workspace_provision" | "workspace_seed" | "workspace_runtime_provision";
    command: string;
    exitCode: number | null;
    output: string | null;
    message: string;
  };
  /** With `userAction: "choose_model"`: the configured model id the provider rejected. */
  rejectedModel?: string;
  /** A persisted Retry admission wait, normalized to public text by the server. */
  retryWait?: { reason: string; message: string };
  intentId: string | null;
  responsibility: "system" | "user";
  state: "working" | "retry_scheduled" | "failed" | "waiting_for_user" | "resolved";
  nextRetryAt: string | null;
  recheckAfterMs?: number;
  canRetry: boolean;
  retryAction?: "move_forward";
  userAction: "approval" | "question" | "reconnect" | "provider_billing" | "assign_agent" | "choose_model" | "resume" | "budget" | "project_access"
    /** Board confirms that a previous server, which can no longer report, stopped its workspace copyback. */
    | "confirm_owner_stop"
    /** Board confirms that a run whose server restarted before it recorded the agent's process has stopped. */
    | "confirm_run_stopped" | "unblock" | null;
  /** Only the task's own project id is exposed. Other source projects stay unnamed. */
  projectAccess?: {
    agentId: string;
    projectId: string | null;
    ready: boolean;
    reason?: "low_trust_boundary" | "private_project";
  };
  sourceRunIds: string[];
  observedRunId: string | null;
  /** Run status when this interruption was projected. Run history can refresh independently. */
  observedRunStatus?: string;
  /** The saved-work recovery step that must finish before the task continues. */
  recoveryStep?: "checking_previous_run" | "saving_previous_files" | "finishing_recovery";
}

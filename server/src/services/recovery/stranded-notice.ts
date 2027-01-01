import { ENV_VAR_NAME_RE, type IssueCommentMetadata, type IssueCommentPresentation } from "@paperclipai/shared";
import type { PluginWorkspaceOperationFailureReason } from "@paperclipai/plugin-sdk";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "../environment-provider-unavailable-error.js";
import { PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE } from "../project-storage-environment-reason.js";
import { REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE } from "../remote-workspace-environment-reason.js";
import { RETAINED_WORKSPACE_ENVIRONMENT_INCOMPATIBLE } from "../retained-workspace-environment-reason.js";
import { SSH_WORKSPACE_PATH_NEXT_ACTION, SSH_WORKSPACE_PATH_UNAVAILABLE } from "../ssh-workspace-path-reason.js";
import {
  workspaceProviderFailureMessage,
  type WorkspaceProviderFailureSummary,
} from "../workspace-provider-failure.js";
import {
  agentLinkRow,
  keyValueRow,
  runLinkRow,
  systemNoticePresentation,
  type NoticeMetadataRow,
  type NoticeMetadataSection,
} from "./notice-format.js";

/** The saved version is unchanged by a failed restore; the run names the failed step. */
export const REMOTE_WORKSPACE_RESTORE_NEXT_ACTION =
  "The saved work could not be put back into the sandbox, so no agent work started. The saved version was kept. "
  + "Press Retry to start again from it.";

export const RETRY_FROM_SAVED_WORK_NEXT_ACTION =
  "This attempt could not be finished. Press Retry to start it again from the saved work.";

// Short human-readable body plus the presentation header for one recovery
// family. The escalation path merges in the metadata rows only it knows
// (recovery action, owner, source run) via buildStrandedRecoveryEscalationNotice.
export type StrandedRecoveryNoticeSeed = {
  body: string;
  title: string;
  tone: IssueCommentPresentation["tone"];
  nextAction?: string;
};

export const SAVED_WORK_HELD_SENTENCE = "Paperclip is holding this task until its saved work is settled.";

export function withoutRetryInstruction(text: string): string {
  const kept = text.split(/(?<=[.!?])\s+/).filter(sentence => !/\bretry\b/i.test(sentence));
  return [...kept, SAVED_WORK_HELD_SENTENCE].join(" ");
}

export type StrandedRecoveryEscalationNotice = {
  body: string;
  presentation: IssueCommentPresentation;
  metadata: IssueCommentMetadata;
};

export const DEFAULT_STRANDED_RECOVERY_NOTICE_BODY =
  "This attempt could not be finished automatically. Press Retry to start it again from the saved work.";

const DEFAULT_STRANDED_RECOVERY_NOTICE_TITLE = "Automatic recovery blocked";

const STRANDED_RECOVERY_NOTICE_TITLES_BY_CAUSE: Record<string, string> = {
  workspace_validation_failed: "Workspace validation failed",
  configuration_incomplete: "Configuration incomplete",
  execution_review_participant_recovery: "Review recovery stalled",
  context_window_exhausted: "Context window full — session reset",
};

// Titles keyed by the source run's classified error code. The raw failure text
// never reaches the issue thread (summarizeRunFailureForIssueComment withholds
// it), so the classified code is the only safe, specific cause the collapsed
// notice row can lead with. A mapped code outranks the seed titles because the
// seeds describe the recovery family ("No live execution path"), not the cause.
const STRANDED_RECOVERY_NOTICE_TITLES_BY_RUN_ERROR_CODE: Record<string, string> = {
  provider_quota: "Error: usage limit reached",
  claude_auth_required: "Error: not logged in to Claude",
  acpx_auth_required: "Error: agent login required",
  context_window_exhausted: "Context window full — session reset",
  project_access_denied: "Project access required",
  github_auth_required: "GitHub authorization required",
  github_repo_not_accessible: "GitHub repository not accessible",
};

const TEMPORARY_SETUP_NEXT_ACTION = "Setting up the workspace took too long, so no agent work started. "
  + "Paperclip tries again automatically.";

const AUTOMATIC_RETRY_SENTENCE = "Paperclip tries again automatically.";
const MANUAL_RETRY_SENTENCE = "Press Retry to start it again.";

const TEMPORARY_SETUP_CODES = new Set(["remote_workspace_prepare_timeout", "reusable_sandbox_resume_failed",
  "plugin_runner_task_cleanup_pending",
  "managed_project_auth_check_unavailable", "workspace_repository_busy", "workspace_repository_not_writable"]);

const WORKSPACE_SCAN_NOTICES: Record<string, { title: string; nextAction: string }> = {
  workspace_git_scan_timeout: { title: "Workspace scan timed out", nextAction: "Reading the task's files took too long, so no agent work started. Press Retry to start it again." },
  remote_workspace_prepare_timeout: { title: "Workspace setup timed out", nextAction: TEMPORARY_SETUP_NEXT_ACTION },
  workspace_repository_busy: { title: "Task files were in use", nextAction: "Paperclip could not use the task's Git repository in time, so no agent work started. "
    + "Paperclip tries again automatically." },
  workspace_repository_not_writable: { title: "Task files could not be prepared", nextAction: "The server could not write the task's Git repository, so no agent work started. "
    + "Paperclip tries again automatically." },
  managed_project_auth_check_unavailable: { title: "Environment check did not finish", nextAction: "Paperclip could not reach the environment "
    + "to check its project authentication settings, so no agent work started. Paperclip tries again automatically." },
  remote_workspace_restore_failed: { title: "Saved workspace could not be restored", nextAction: REMOTE_WORKSPACE_RESTORE_NEXT_ACTION },
  plugin_worker_unavailable: { title: "Environment plugin was not running", nextAction: "The plugin that starts this agent's sandbox was not running, so no agent work started. Press Retry once it is running again." },
  plugin_runner_task_cleanup_pending: { title: "Previous sandbox cleanup was still finishing", nextAction: "The previous sandbox for this task was still finishing cleanup, so no agent work started. Paperclip tries again automatically." },
  workspace_storage_pending: { title: "Project storage was still being prepared", nextAction: "The project's workspace storage was not ready yet, so no agent work started. Press Retry once the project's storage is ready." },
  workspace_storage_incomplete: { title: "Workspace storage operation did not finish", nextAction: "Preparing the task's workspace storage did not finish, so no agent work started. Press Retry to try the same workspace again." },
  workspace_runtime_updating: { title: "Agent computer was still updating", nextAction: "The agent computer was applying an update and did not accept new work, so no agent work started. Paperclip waited up to an hour for the update. Press Retry once the computer has finished updating." },
  workspace_runtime_capacity_unavailable: { title: "No free capacity for this task", nextAction: "The provider had no free capacity to start this task's computer, so no agent work started. Paperclip waited about four hours for capacity. Press Retry to wait again." },
  workspace_runtime_unavailable: { title: "Agent computer was not ready", nextAction: "The selected runtime was not ready yet, so no agent work started. Press Retry once it is ready." },
  environment_provider_unavailable: { title: "Environment provider was temporarily unavailable", nextAction: "Paperclip kept retrying automatically for 30 minutes, but the provider was still unavailable. No agent work started. Retry the task once the provider is available." },
  reusable_sandbox_resume_failed: { title: "Saved sandbox could not be resumed", nextAction: "The sandbox service did not start the saved sandbox in time. "
    + "The saved sandbox and its files were kept, and no agent work started. Paperclip tries again automatically." },
  workspace_git_scan_saturated: { title: "Workspace scan queue is full", nextAction: "The server was too busy to read the task's files, so no agent work started. Press Retry to start it again." },
  workspace_git_scan_output_limit: { title: "Workspace scan exceeded its limit", nextAction: "The task's files are larger than Paperclip can read at once, so no agent work started. Press Retry to start it again." },
  workspace_git_scan_failed: { title: "Workspace scan failed", nextAction: "The task's files could not be read, so no agent work started. Press Retry to start it again." },
  workspace_git_scan_cancelled: { title: "Workspace scan was cancelled", nextAction: "Preparing the task's files was stopped, so no agent work started. Press Retry to start it again." },
};

const SETUP_FAILURE_NOTICES: Record<string, StrandedRecoveryNoticeSeed> = {
  runner_revision_mismatch: {
    title: "Remote Runner is out of date",
    body: "The remote Runner does not match this Paperclip version, which is expected for a few minutes while a release updates the Runner. "
      + "Paperclip retried before the agent started, but the Runner was still not updated.",
    nextAction: "Check that the remote Runner received the update for this release, then retry the task.",
    tone: "danger",
  },
  binding_not_allowed: {
    title: "Secret not allowed by the low-trust boundary",
    body: "This task runs under a low-trust boundary, and its agent, project, routine or environment settings use a secret "
      + "that the boundary does not allow, so the agent was not started. Running it again with the same settings is refused again.",
    nextAction: "Remove that secret from the settings, allow it in the low-trust boundary, or change the trust preset, then retry the task.",
    tone: "danger",
  },
  project_access_denied: {
    title: "Project access required",
    body: "This agent does not have access to this project, so the agent did not start. Running it again without granting access will fail the same way.",
    nextAction: "Grant this agent access to the project, then press Retry.",
    tone: "danger",
  },
  github_auth_required: {
    title: "GitHub authorization required",
    body: "GitHub refused repository access while preparing the workspace, so the agent did not start. Running it again without GitHub authorization will fail the same way.",
    nextAction: "Connect or authorize GitHub access for this project's repository, then press Retry.",
    tone: "danger",
  },
  github_repo_not_accessible: {
    title: "GitHub repository not accessible",
    body: "The configured GitHub repository could not be accessed while preparing the workspace, so the agent did not start. Running it again without repository access will fail the same way.",
    nextAction: "Verify the repository exists and that your GitHub connection can access it, then press Retry.",
    tone: "danger",
  },
};

export const NO_RUNNING_EXECUTION_NOTICE_TITLE = "Task could not continue";

export type StrandedWorkspaceProviderFailureInput =
  | WorkspaceProviderFailureSummary
  | PluginWorkspaceOperationFailureReason
  | null
  | undefined;

export function buildNoRunningExecutionNoticeSeed(input: {
  status: "todo" | "in_progress";
  attempts?: number;
  workspaceProviderFailure?: StrandedWorkspaceProviderFailureInput;
}): StrandedRecoveryNoticeSeed {
  const tries = input.attempts && input.attempts > 1 ? ` after ${input.attempts} tries` : "";
  const resolvedReason = workspaceProviderFailureMessage(input.workspaceProviderFailure);
  const formattedReason = resolvedReason ? `${resolvedReason.replace(/[.!?]+$/, "")}.` : null;
  const detail = formattedReason ? ` ${formattedReason}` : "";
  return {
    body: input.status === "todo"
      ? `Paperclip tried to start this task again, but it still could not start${tries}.${detail} Press Retry to start it again.`
      : `Paperclip tried to continue this task again, but it still could not continue${tries}.${detail} `
        + "Press Retry to start it again from the saved work.",
    title: NO_RUNNING_EXECUTION_NOTICE_TITLE,
    tone: "danger",
    ...(formattedReason ? { nextAction: formattedReason } : {}),
  };
}

export function buildImmediateExecutionPathRecoveryNoticeSeed(input: {
  status: "todo" | "in_progress";
  workspaceProviderFailure?: StrandedWorkspaceProviderFailureInput;
}): StrandedRecoveryNoticeSeed {
  return buildNoRunningExecutionNoticeSeed(input);
}

export function buildNonRetryableContinuationNoticeSeed(
  workspaceProviderFailure?: StrandedWorkspaceProviderFailureInput,
): StrandedRecoveryNoticeSeed {
  const resolvedReason = workspaceProviderFailureMessage(workspaceProviderFailure);
  if (resolvedReason) {
    const formattedReason = `${resolvedReason.replace(/[.!?]+$/, "")}.`;
    return {
      body: `The workspace could not be prepared, so Paperclip did not retry it. ${formattedReason}`,
      nextAction: formattedReason,
      title: "Workspace preparation failed",
      tone: "danger",
    };
  }
  return {
    body:
      "The agent's run stopped for a reason that retrying alone would not fix, so Paperclip did not retry it. " +
      "Fix the reason shown in the details, then press Retry.",
    title: "Continuation failed",
    tone: "danger",
  };
}

export function buildWorkspaceValidationRecoveryNoticeSeed(): StrandedRecoveryNoticeSeed {
  return {
    body:
      "The task's workspace could not be used, so the agent did not start. " +
      "Press Retry to start it again.",
    title: "Workspace validation failed",
    tone: "danger",
  };
}

export const SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON = "sandbox_provider_plugin_not_ready";
const REMOTE_WORKSPACE_ENVIRONMENT_BODY =
  "The agent did not start because this task's saved workspace is kept in remote workspace storage, "
  + "and the agent's environment cannot use it. Only a Paperclip Runner agent in a sandbox environment, or a supported agent in an SSH environment, can continue this workspace.";
export const REMOTE_WORKSPACE_ENVIRONMENT_NEXT_ACTION = "Assign the task to an agent whose environment can use this saved workspace, or change this agent's environment, then press Retry.";
// Only the owning agent continues a plugin workspace; another agent in that
// environment detaches it and starts in a new workspace.
export const RETAINED_WORKSPACE_OWNER_AGENT_NEXT_ACTION = "To continue the saved work, assign the task back to the agent that keeps its saved workspace, then press Retry. "
  + "Another agent in that environment starts in a new workspace.";
export const RETAINED_WORKSPACE_ENVIRONMENT_NEXT_ACTION = "To continue the saved work, change this agent's environment back to the one that keeps its saved workspace, then press Retry.";
const PROJECT_STORAGE_ENVIRONMENT_BODY =
  "The agent did not start because the project that stores this task's files uses workspace storage that the agent's environment cannot use.";
export const PROJECT_STORAGE_ENVIRONMENT_NEXT_ACTION = "Assign the task to an agent whose environment can use this project's workspace storage, or choose a workspace from a project for this agent's environment, then press Retry.";

export function isWorkspaceEnvironmentIncompatibilityReason(reason: unknown): boolean {
  return reason === PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE || reason === REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE;
}

export function describeWorkspaceEnvironmentIncompatibility(configuration: unknown): {
  reason: typeof PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE | typeof REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE;
  message: string;
} | null {
  if (!configuration || typeof configuration !== "object") return null;
  const reason = readNonEmptyStringField(configuration as Record<string, unknown>, "reason");
  if (reason === PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE) {
    return {
      reason,
      message: `${PROJECT_STORAGE_ENVIRONMENT_BODY} ${PROJECT_STORAGE_ENVIRONMENT_NEXT_ACTION}`,
    };
  }
  if (reason === REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE) {
    return {
      reason,
      message: `${REMOTE_WORKSPACE_ENVIRONMENT_BODY} ${REMOTE_WORKSPACE_ENVIRONMENT_NEXT_ACTION}`,
    };
  }
  return null;
}

function readNonEmptyStringField(payload: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * What the operator must do to bring a sandbox provider plugin back to
 * `ready`, by the status the run observed. Enabling an `upgrade_pending`
 * plugin also approves the capabilities the upgrade added, so that case asks
 * for a review first.
 */
export function sandboxProviderPluginRemedy(pluginStatus: string): string {
  switch (pluginStatus) {
    case "upgrade_pending":
      return "review and approve the upgraded plugin's capabilities, then enable it (Plugins → Enable)";
    case "disabled":
      return "enable the plugin again (Plugins → Enable); an operator disabled it";
    default:
      return "enable the plugin (Plugins → Enable); a server restart also re-activates a bundled plugin";
  }
}

export const DOT_CONFIGURATION_INCOMPLETE_REASONS = new Set([
  "dot_subscription_expired",
  "dot_pairing_required",
  "dot_disabled",
  "dot_config_invalid",
]);

const PERSONAL_SECRET_REPAIRS = {
  value: {
    explanation: "The responsible user has not supplied an active personal secret value",
    action: "The responsible user must add or update their values under Secrets → My secrets",
  },
  responsibleUser: {
    explanation: "No responsible user is set for these personal secret settings",
    action: "Set the task's responsible user so Paperclip can resolve their personal secrets",
  },
  definition: {
    explanation: "The personal-secret definition is unavailable",
    action: "Restore or activate the personal-secret definition in Secrets",
  },
  declaration: {
    explanation: "The personal-secret binding is not declared",
    action: "Repair the personal-secret declaration in the listed settings",
  },
  unknown: {
    explanation: "Personal secrets could not be resolved",
    action: "Check the run details and repair the personal-secret setup",
  },
};

function personalSecretRepairKind(errorCode: unknown): keyof typeof PERSONAL_SECRET_REPAIRS {
  switch (errorCode) {
    case "user_secret_missing": case "secret_inactive": return "value";
    case "responsible_user_missing": return "responsibleUser";
    case "user_secret_definition_missing": case "user_secret_definition_inactive": return "definition";
    case "binding_missing": return "declaration";
    default: return "unknown";
  }
}

function describeSecretSettings(settings: Set<string>): string {
  const names = [...settings].slice(0, 5).join(", ");
  return names + (settings.size > 5 ? ` and ${settings.size - 5} more` : "");
}

export function describeUnavailableCompanySecret(configuration: unknown) {
  if (!configuration || typeof configuration !== "object" ||
      !("reason" in configuration) || configuration.reason !== "secret_binding_missing" ||
      !("missingBindings" in configuration) || !Array.isArray(configuration.missingBindings)) return null;

  const settings = new Set<string>();
  const personalSettings = new Map<keyof typeof PERSONAL_SECRET_REPAIRS, Set<string>>();
  let hasAdapterSetting = false;
  let hasOtherMissingBindings = false;
  for (const binding of configuration.missingBindings) {
    if (!["secret_ref", "user_secret_ref"].includes(binding?.bindingType) ||
        typeof binding.envKey !== "string" || binding.envKey.length > 128 || !ENV_VAR_NAME_RE.test(binding.envKey)) {
      hasOtherMissingBindings = true;
      continue;
    }
    const scope = binding.consumerType;
    if (!["agent", "project", "environment", "routine"].includes(scope)) {
      hasOtherMissingBindings = true;
      continue;
    }
    const adapterSetting = scope === "agent" && binding.configPath === binding.envKey;
    const setting = `${binding.envKey} (${adapterSetting ? "agent adapter configuration" : `${scope} environment variables`})`;
    if (binding.bindingType === "user_secret_ref") {
      const kind = personalSecretRepairKind(binding.errorCode);
      const group = personalSettings.get(kind) ?? new Set<string>();
      group.add(setting);
      personalSettings.set(kind, group);
      continue;
    }
    hasAdapterSetting ||= adapterSetting;
    settings.add(setting);
  }
  if (!settings.size && !personalSettings.size) return null;
  const explanations: string[] = [];
  const actions: string[] = [];
  if (settings.size) {
    const names = describeSecretSettings(settings);
    const setting = hasAdapterSetting ? "setting" : "environment variable";
    explanations.push(`These settings reference an unavailable secret: ${names}.`);
    actions.push(`Remove the affected ${setting} or replace its secret in the listed settings for ${names}.`);
  }
  for (const [kind, group] of personalSettings) {
    const names = describeSecretSettings(group), repair = PERSONAL_SECRET_REPAIRS[kind];
    explanations.push(`${repair.explanation}: ${names}.`);
    actions.push(`${repair.action} for ${names}.`);
  }
  const otherMissing = hasOtherMissingBindings ? " The run also reported other missing secret bindings." : "";
  const otherRepairs = hasOtherMissingBindings ? " Fix the other missing bindings shown in the run details." : "";
  return {
    body: `The agent could not start. ${explanations.join(" ")}${otherMissing}`,
    nextAction: `${actions.join(" ")}${otherRepairs} Then press Retry.`,
  };
}

export function buildConfigurationIncompleteRecoveryNoticeSeed(
  configurationIncomplete?: Record<string, unknown> | null,
): StrandedRecoveryNoticeSeed & { nextAction: string } {
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "skill_unavailable" ||
      readNonEmptyStringField(configurationIncomplete, "reason") === "skill_access_changed") {
    const slug = readNonEmptyStringField(configurationIncomplete, "skillKey")?.split("/").at(-1);
    const skill = slug && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(slug) ? `the /${slug} skill` : "a required skill";
    return {
      title: "Skill unavailable",
      body: `Paperclip could not prepare ${skill}, so the agent did not start.`,
      nextAction: "Check the skill in Skills. Restore its saved version or update the task's skill reference, then press Retry. The run details contain the preparation error.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "project_git_authorization_required") {
    return { title: "Choose GitHub access", tone: "danger",
      body: "Paperclip needs permission to prepare this project's private repositories. Choose a connection in the GitHub authorization card on this task.",
      nextAction: "Authorize your GitHub connection in the task. Paperclip will prepare the repositories and resume automatically." };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "workspace_base_ref_unresolved") {
    return {
      title: "Workspace base ref unavailable",
      body: "The agent did not start because the starting branch set for this task's workspace was not found in the repository.",
      nextAction: "Set a starting branch that exists in the repository, then press Retry.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "shared_realization_unsupported") {
    if (configurationIncomplete?.holderStale === true) {
      return {
        title: "Shared workspace still held",
        body: "Paperclip stopped before the agent started because another run still holds this task's shared workspace but has produced no output for more than an hour, and this execution environment cannot place concurrent agents in one physical shared folder.",
        nextAction: "Stop the other run on this task, or choose a separate workspace for this task, then press Retry.",
        tone: "danger",
      };
    }
    return {
      title: "Shared workspace unavailable",
      body: "Paperclip stopped before the agent started because this task allows concurrent agents in a shared workspace that another live run is using, and this execution environment cannot place concurrent agents in one physical shared folder.",
      nextAction: "Select an isolated task workspace, use a local or SSH environment, or change shared workspace concurrency from `allow` so the task waits for the other run.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "workspace_source_restricted") {
    return {
      title: "Task couldn’t start",
      body: "The task couldn’t start.",
      nextAction: "Retry the task.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "ai_connection_required") {
    if (readNonEmptyStringField(configurationIncomplete, "homeMode") === "preconfigured") {
      return {
        title: "Isolated Runner home required",
        body: "Paperclip stopped before the agent started because this agent runs in a plugin-provided environment, which requires a managed AI connection. A preconfigured Runner home does not use the agent's AI connection. The task is blocked until the agent uses an isolated Runner home.",
        nextAction: "Switch this agent to an isolated Runner home in Configuration, then retry the task.",
        tone: "danger",
      };
    }
    return {
      title: "AI connection required",
      body: "Paperclip stopped before the agent started because this agent runs in a plugin-provided environment, which requires a managed AI connection. The task is blocked until the agent has one.",
      nextAction: "Choose an AI connection for this agent in Configuration, then retry the task.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "ai_connection_unavailable") {
    return {
      title: "AI connection needs attention",
      body: "This task paused because its selected AI account is unavailable. Reconnect the account or choose an available connection to continue.",
      nextAction: "Reconnect the selected AI account or choose an available connection, then continue the task.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "ai_connection_incompatible") {
    return {
      title: "AI connection conflicts with project settings",
      body: "Paperclip stopped before the agent started because this agent's managed AI connection conflicts with authentication settings "
        + "in the project or the agent's arguments, such as an API key, token or apiKeyHelper. The task is blocked until the conflict is removed.",
      nextAction: "Remove the API key, token or apiKeyHelper from the project's Claude or Codex settings or the agent's arguments, "
        + "or choose a different AI connection for this agent, then retry the task.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE) {
    return {
      title: "Workspace storage unavailable",
      body: PROJECT_STORAGE_ENVIRONMENT_BODY,
      nextAction: PROJECT_STORAGE_ENVIRONMENT_NEXT_ACTION,
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE) {
    return {
      title: "Saved workspace needs a compatible environment",
      body: REMOTE_WORKSPACE_ENVIRONMENT_BODY,
      nextAction: REMOTE_WORKSPACE_ENVIRONMENT_NEXT_ACTION,
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === RETAINED_WORKSPACE_ENVIRONMENT_INCOMPATIBLE) {
    return {
      title: "Saved workspace is in another environment",
      body: "The agent did not start because this task's saved workspace is kept in another environment, "
        + "and the agent's environment cannot use it. The saved workspace was not changed.",
      nextAction: configurationIncomplete?.retainedByAnotherAgent === false
        ? RETAINED_WORKSPACE_ENVIRONMENT_NEXT_ACTION
        : RETAINED_WORKSPACE_OWNER_AGENT_NEXT_ACTION,
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === SSH_WORKSPACE_PATH_UNAVAILABLE) {
    return {
      title: "SSH workspace folder unavailable",
      body: "The agent did not start because the SSH user cannot create or open the remote workspace path set for this agent's SSH environment.",
      nextAction: SSH_WORKSPACE_PATH_NEXT_ACTION,
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "dot_subscription_expired") {
    return {
      title: "Dot event subscription expired",
      body: "Paperclip stopped before starting the run because this Dot's event subscription expired. Event subscriptions last up to 24 hours; the existing pairing is still valid.",
      nextAction: "Ask the Dot to subscribe to paperclip.dot.mailbox_updated again (no new pairing is needed), then press Retry.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "dot_pairing_required") {
    return {
      title: "Dot connection needs pairing",
      body: "Paperclip stopped before starting the run because this Dot is not paired with a verified event subscription and completed event test. Automatic retries cannot repair a missing connection.",
      nextAction: "Pair the Dot and complete the event test in the agent's connection settings, then press Retry.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "dot_disabled") {
    return {
      title: "OpenAI Dot is disabled",
      body: "Paperclip stopped before starting the run because OpenAI Dot is disabled in experimental settings. Automatic retries cannot enable it.",
      nextAction: "Enable OpenAI Dot in Instance settings → Experimental, then press Retry.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === "dot_config_invalid") {
    return {
      title: "Dot configuration needs attention",
      body: "Paperclip stopped before starting the run because this Dot agent's configuration is invalid (it requires per-turn lifecycle, externally billed provider acknowledgement, no custom model, and a paired binding).",
      nextAction: "Update this Dot agent's configuration in its settings, then press Retry.",
      tone: "danger",
    };
  }
  if (readNonEmptyStringField(configurationIncomplete, "reason") === SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON) {
    const pluginKey = readNonEmptyStringField(configurationIncomplete, "pluginKey") ?? "the sandbox provider plugin";
    const pluginStatus = readNonEmptyStringField(configurationIncomplete, "pluginStatus") ?? "not ready";
    return {
      body:
        `Paperclip stopped before dispatching the adapter because the sandbox provider plugin \`${pluginKey}\` ` +
        `is in status \`${pluginStatus}\` and cannot lease a sandbox. Runs will keep failing the same way until the ` +
        `plugin is \`ready\` again. Moving it to \`blocked\` so an operator can ${sandboxProviderPluginRemedy(pluginStatus)} ` +
        "before resuming.",
      title: "Configuration incomplete",
      nextAction: `The plugin that starts this agent's sandbox is not running. To fix it, ${sandboxProviderPluginRemedy(pluginStatus)}, then press Retry.`,
      tone: "danger",
    };
  }
  const unavailableSecret = describeUnavailableCompanySecret(configurationIncomplete);
  if (unavailableSecret) {
    return { ...unavailableSecret, title: "Configuration incomplete", tone: "danger" };
  }
  return {
    body: "The agent did not start because its configuration is incomplete.",
    nextAction: "Check the run details and correct the reported settings, then press Retry.",
    title: "Configuration incomplete",
    tone: "danger",
  };
}

export function buildExecutionReviewParticipantRecoveryNoticeSeed(): StrandedRecoveryNoticeSeed {
  return {
    body:
      "The reviewer for this task did not finish the review, even after Paperclip asked again. " +
      "Choose a reviewer, or press Retry to ask the same reviewer again.",
    title: "Review recovery stalled",
    tone: "danger",
  };
}

export function buildExecutionReviewParticipantUnavailableNoticeSeed(): StrandedRecoveryNoticeSeed {
  return {
    body:
      "The reviewer for this task cannot take work right now, so the review could not continue. " +
      "Choose another reviewer, or press Retry once the reviewer is available.",
    title: "Review recovery stalled",
    tone: "danger",
  };
}

// Escalation dedupe matches the `Recovery action` key_value row via
// noticeMetadataReferencesRecoveryAction, so this builder must always emit
// that row with the raw action id.
export function buildStrandedRecoveryEscalationNotice(input: {
  seed?: StrandedRecoveryNoticeSeed | null;
  fallbackBody?: string | null;
  recoveryCause?: string | null;
  recoveryActionId: string;
  continuesAutomatically?: boolean;
  retryOffered?: boolean;
  recoveryOwner: { id: string; name: string | null } | null | undefined;
  sourceRun: {
    id: string;
    agentId?: string | null;
    status: string;
    errorCode?: string | null;
    errorSummary?: string | null;
  } | null | undefined;
}): StrandedRecoveryEscalationNotice {
  const scanNotice = WORKSPACE_SCAN_NOTICES[input.sourceRun?.errorCode ?? ""];
  const retriesItself = TEMPORARY_SETUP_CODES.has(input.sourceRun?.errorCode ?? "") && input.continuesAutomatically === true;
  const workspaceScan = scanNotice && TEMPORARY_SETUP_CODES.has(input.sourceRun?.errorCode ?? "") && !retriesItself
    ? { ...scanNotice, nextAction: scanNotice.nextAction.replace(AUTOMATIC_RETRY_SENTENCE, MANUAL_RETRY_SENTENCE) }
    : scanNotice;
  const seed = workspaceScan ? {
    ...workspaceScan,
    body: retriesItself
      ? `Paperclip could not prepare the workspace before the agent started. ${workspaceScan.nextAction}`
      : `Paperclip could not prepare the workspace before the agent started. Automatic recovery could not continue. ${workspaceScan.nextAction}`,
    tone: "danger" as const,
  } : SETUP_FAILURE_NOTICES[input.sourceRun?.errorCode ?? ""] ?? input.seed;
  const fallbackBody = input.fallbackBody?.trim();
  const honest = (text: string) => input.retryOffered === false ? withoutRetryInstruction(text) : text;
  const body = honest(seed?.body ?? (fallbackBody || DEFAULT_STRANDED_RECOVERY_NOTICE_BODY));
  const title =
    STRANDED_RECOVERY_NOTICE_TITLES_BY_RUN_ERROR_CODE[input.sourceRun?.errorCode?.trim() ?? ""] ??
    seed?.title ??
    STRANDED_RECOVERY_NOTICE_TITLES_BY_CAUSE[input.recoveryCause ?? ""] ??
    DEFAULT_STRANDED_RECOVERY_NOTICE_TITLE;

  const recoveryRows: NoticeMetadataRow[] = [
    keyValueRow("Recovery action", input.recoveryActionId),
    input.recoveryOwner
      ? agentLinkRow("Recovery owner", input.recoveryOwner)
      : keyValueRow(
          "Recovery owner",
          // A pre-dispatch provider outage needs no board decision, only Retry.
          input.recoveryCause === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE ? "Retry when ready" : "Waiting for you",
        ),
    keyValueRow(
      "Next action",
      honest(seed?.nextAction ?? (input.recoveryOwner
        ? "The assigned agent continues the task from the saved work"
        : RETRY_FROM_SAVED_WORK_NEXT_ACTION)),
    ),
  ];

  const runRows: NoticeMetadataRow[] = [];
  if (input.sourceRun) {
    runRows.push(runLinkRow("Source run", input.sourceRun));
    const failureCode = input.sourceRun.errorCode?.trim();
    if (failureCode) runRows.push(keyValueRow("Failure code", failureCode));
    const failureSummary = input.sourceRun.errorSummary?.trim();
    if (failureSummary) runRows.push(keyValueRow("Failure summary", failureSummary));
  }

  const sections: NoticeMetadataSection[] = [
    { title: "Recovery", rows: recoveryRows },
    ...(runRows.length > 0 ? [{ title: "Run evidence", rows: runRows }] : []),
  ];

  return {
    body,
    presentation: systemNoticePresentation({ tone: seed?.tone ?? "danger", title }),
    metadata: {
      version: 1,
      recoveryResponsibility: input.recoveryCause === "configuration_incomplete" ||
        ["provider_quota", "claude_auth_required", "acpx_auth_required", "binding_not_allowed", "project_access_denied", "workspace_provider_failed", "github_auth_required", "github_repo_not_accessible"].includes(input.sourceRun?.errorCode ?? "")
        ? "user" : "system",
      sourceRunId: input.sourceRun?.id ?? null,
      sections,
    },
  };
}

import type {
  EnvBinding,
  EnvSecretRefBinding,
  IssueAssigneeAdapterOverrides,
  RoutineEnvConfig,
  RoutineRevision,
  RoutineRevisionSnapshotTriggerV1,
  RoutineVariable,
  SecretVersionSelector,
} from "@paperclipai/shared";
import type { DiffRow } from "@/lib/line-diff";
import type { TaskChatDiffLine } from "@/components/task-chat/task-chat-model";

export type RoutineFieldChangeKind =
  | "schedule"
  | "status"
  | "assignee"
  | "project"
  | "priority"
  | "triggers"
  | "variables"
  | "secrets"
  | "title";

export interface RoutineFieldChange {
  key: string;
  label: string;
  kind: RoutineFieldChangeKind;
  before?: string | null;
  after?: string | null;
  mono?: boolean;
  detail?: string;
}

export interface RoutineHistoryFieldChange {
  field: string;
  oldValue: string | null;
  newValue: string | null;
}

export type NameLookup =
  | ReadonlyMap<string, { name: string }>
  | Readonly<Record<string, string>>;

export interface RoutineDiffLookups {
  agents?: NameLookup;
  projects?: NameLookup;
  secrets?: NameLookup;
}

export type EnvDiffCounts = {
  added: number;
  removed: number;
  changed: number;
  total: number;
};

function readLookup(id: string | null | undefined, lookup: NameLookup | undefined): string | null {
  if (!id || !lookup) return null;
  if (lookup instanceof Map) {
    return lookup.get(id)?.name ?? null;
  }
  const value = (lookup as Readonly<Record<string, string>>)[id];
  return typeof value === "string" && value.length > 0 ? value : null;
}

const KNOWN_ADAPTER_CONFIG_OVERRIDE_KEYS = new Set([
  "model",
  "modelReasoningEffort",
  "reasoningEffort",
  "effort",
  "thinking",
  "variant",
  "fastMode",
]);

function canonicalizeOverrideValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeOverrideValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalizeOverrideValue(entry);
    }
    return out;
  }
  return value;
}

function areAdapterOverridesEqual(
  a: IssueAssigneeAdapterOverrides | null | undefined,
  b: IssueAssigneeAdapterOverrides | null | undefined,
): boolean {
  return JSON.stringify(canonicalizeOverrideValue(a ?? null)) === JSON.stringify(canonicalizeOverrideValue(b ?? null));
}

export function formatAdapterOverridesSummary(overrides: IssueAssigneeAdapterOverrides | null | undefined): string {
  if (!overrides || typeof overrides !== "object") return "Agent default";
  const parts: string[] = [];
  const cfg = overrides.adapterConfig;
  if (cfg && typeof cfg === "object") {
    if (typeof cfg.model === "string" && cfg.model.trim()) parts.push(cfg.model.trim());
    const effort = cfg.modelReasoningEffort ?? cfg.reasoningEffort ?? cfg.effort ?? cfg.thinking ?? cfg.variant;
    if (typeof effort === "string" && effort.trim()) parts.push(`effort: ${effort.trim()}`);
    if (cfg.fastMode === true) parts.push("fast");
    const extraKeys = Object.keys(cfg).filter((key) => !KNOWN_ADAPTER_CONFIG_OVERRIDE_KEYS.has(key) && cfg[key] !== undefined);
    if (extraKeys.length > 0) {
      parts.push(`+${extraKeys.length} ${extraKeys.length === 1 ? "custom setting" : "custom settings"}`);
    }
  }
  if (typeof overrides.useProjectWorkspace === "boolean") {
    parts.push(overrides.useProjectWorkspace ? "project workspace" : "no project workspace");
  }
  return parts.length > 0 ? parts.join(" · ") : "Agent default";
}

export function resolveAgentName(agentId: string | null, lookup?: NameLookup): string {
  if (!agentId) return "Unassigned";
  return readLookup(agentId, lookup) ?? "Unknown agent";
}

export function resolveProjectName(projectId: string | null, lookup?: NameLookup): string {
  if (!projectId) return "No project";
  return readLookup(projectId, lookup) ?? "Unknown project";
}

export function formatRoutineStatusLabel(status: string): string {
  if (!status) return status;
  return status.charAt(0).toUpperCase() + status.slice(1).replaceAll("_", " ");
}

function formatHourMinute(hour: number, minute: number): string {
  const period = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 === 0 ? 12 : hour % 12;
  const paddedMinute = String(minute).padStart(2, "0");
  return `${displayHour}:${paddedMinute} ${period}`;
}

export function formatCronCadence(cronExpression: string | null | undefined, timezone?: string | null): string | null {
  if (!cronExpression) return null;
  const parts = cronExpression.trim().split(/\s+/);
  if (parts.length !== 5) return cronExpression.trim();
  const [min, hour, dom, mon, dow] = parts;
  const tzSuffix = timezone && timezone !== "UTC" ? ` ${timezone.split("/").pop()?.replaceAll("_", " ") ?? timezone}` : timezone === "UTC" ? " UTC" : "";

  if (dom === "*" && mon === "*" && dow === "*") {
    if (min === "*" && hour === "*") return "Every minute";
    const everyMin = /^\*\/(\d+)$/.exec(min);
    if (everyMin && hour === "*") return `Every ${everyMin[1]} minutes`;
    if (min === "0" && hour === "*") return "Every hour";
    const everyHour = /^\*\/(\d+)$/.exec(hour);
    if (min === "0" && everyHour) return `Every ${everyHour[1]} hours`;
    if (/^\d+$/.test(min) && /^\d+$/.test(hour)) {
      return `Daily at ${formatHourMinute(Number(hour), Number(min))}${tzSuffix}`;
    }
  }
  if (dom === "*" && mon === "*" && dow === "1-5" && /^\d+$/.test(min) && /^\d+$/.test(hour)) {
    return `Weekdays at ${formatHourMinute(Number(hour), Number(min))}${tzSuffix}`;
  }
  return [cronExpression.trim(), timezone].filter(Boolean).join(" · ");
}

export function summarizeRoutineCadence(triggers: readonly RoutineRevisionSnapshotTriggerV1[]): string | null {
  const scheduleTrigger = triggers.find((t) => t.kind === "schedule" && t.enabled) ?? triggers.find((t) => t.kind === "schedule");
  if (!scheduleTrigger) return null;
  return formatCronCadence(scheduleTrigger.cronExpression, scheduleTrigger.timezone);
}

export function summarizeTriggerSnapshot(trigger: RoutineRevisionSnapshotTriggerV1): string {
  if (trigger.kind === "schedule") {
    return [trigger.cronExpression, trigger.timezone].filter(Boolean).join(" · ");
  }
  if (trigger.kind === "webhook") {
    const replay = trigger.replayWindowSec != null ? `replay ${trigger.replayWindowSec}s` : "";
    return [trigger.signingMode, replay].filter(Boolean).join(" · ");
  }
  if (trigger.kind === "heartbeat") return "Standing check on each wake-up";
  return "API";
}

export function formatVariableDefault(variable: RoutineVariable): string {
  if (variable.defaultValue == null) return "—";
  return String(variable.defaultValue);
}

export function summarizeVariables(variables: readonly RoutineVariable[]): string {
  if (variables.length === 0) return "(none)";
  return variables
    .map((variable) => `${variable.name}=${formatVariableDefault(variable)}`)
    .join(", ");
}

export function normalizeEnv(env: RoutineEnvConfig | null): Record<string, EnvBinding> {
  if (!env) return {};
  return env;
}

export function envBindingKind(binding: EnvBinding): "plain" | "secret_ref" {
  if (typeof binding === "string") return "plain";
  if (binding && typeof binding === "object" && "type" in binding && binding.type === "secret_ref") {
    return "secret_ref";
  }
  return "plain";
}

export function asSecretRef(binding: EnvBinding): EnvSecretRefBinding | null {
  if (typeof binding === "string") return null;
  if (binding && typeof binding === "object" && "type" in binding && binding.type === "secret_ref") {
    return binding;
  }
  return null;
}

function formatVersionSelector(version: SecretVersionSelector | undefined): string {
  if (version == null || version === "latest") return "latest";
  return `v${version}`;
}

export function describeSecretRef(ref: EnvSecretRefBinding, secrets?: NameLookup): string {
  const name = readLookup(ref.secretId, secrets) ?? "<missing-secret>";
  return `${name} ${formatVersionSelector(ref.version)}`;
}

export function describeEnvBinding(binding: EnvBinding | undefined, secrets?: NameLookup): string {
  if (binding === undefined) return "—";
  const ref = asSecretRef(binding);
  if (ref) return `secret_ref → ${describeSecretRef(ref, secrets)}`;
  return "plain (set)";
}

export function summarizeEnv(env: RoutineEnvConfig | null): string {
  const entries = Object.entries(normalizeEnv(env));
  if (entries.length === 0) return "";
  const secretCount = entries.filter(([, binding]) => envBindingKind(binding) === "secret_ref").length;
  const keyLabel = entries.length === 1 ? "key" : "keys";
  if (secretCount === 0) return `${entries.length} ${keyLabel}`;
  return `${entries.length} ${keyLabel} (${secretCount} secret ${secretCount === 1 ? "ref" : "refs"})`;
}

export function summarizeEnvDiffCounts(
  current: RoutineEnvConfig | null,
  target: RoutineEnvConfig | null,
): EnvDiffCounts {
  const currentRec = normalizeEnv(current);
  const targetRec = normalizeEnv(target);
  let added = 0;
  let removed = 0;
  let changed = 0;
  const keys = new Set<string>([...Object.keys(currentRec), ...Object.keys(targetRec)]);
  for (const key of keys) {
    const inCurrent = key in currentRec;
    const inTarget = key in targetRec;
    if (inTarget && !inCurrent) {
      added += 1;
      continue;
    }
    if (!inTarget && inCurrent) {
      removed += 1;
      continue;
    }
    if (JSON.stringify(currentRec[key]) !== JSON.stringify(targetRec[key])) {
      changed += 1;
    }
  }
  return { added, removed, changed, total: added + removed + changed };
}

export function formatEnvDiffCounts(counts: EnvDiffCounts): string {
  const parts: string[] = [];
  if (counts.added > 0) parts.push(`${counts.added} ${counts.added === 1 ? "key" : "keys"} added`);
  if (counts.removed > 0) parts.push(`${counts.removed} ${counts.removed === 1 ? "key" : "keys"} removed`);
  if (counts.changed > 0) parts.push(`${counts.changed} ${counts.changed === 1 ? "key" : "keys"} changed`);
  return parts.join(", ");
}

export function collectWebhookTriggerDifferences(
  target: RoutineRevision,
  current: RoutineRevision,
): string[] {
  const currentIds = new Set(current.snapshot.triggers.map((t) => t.id));
  return target.snapshot.triggers
    .filter((trigger) => trigger.kind === "webhook" && !currentIds.has(trigger.id))
    .map((trigger) => trigger.label ?? "webhook");
}

export function collectRoutineRestoreWarnings(
  target: RoutineRevision | null,
  current: RoutineRevision,
): string[] {
  if (!target) return [];
  const warnings: string[] = [];
  const recreatedWebhooks = collectWebhookTriggerDifferences(target, current);
  for (const label of recreatedWebhooks) {
    warnings.push(
      `Webhook trigger "${label}" will be recreated with a new URL and signing secret.`,
    );
  }
  const envCounts = summarizeEnvDiffCounts(
    current.snapshot.routine.env ?? null,
    target.snapshot.routine.env ?? null,
  );
  if (envCounts.total > 0) {
    warnings.push(`Routine environment bindings will revert (${formatEnvDiffCounts(envCounts)}).`);
  }
  return warnings;
}

function describeSnapshotField(value: unknown): string {
  if (value == null) return "—";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export function computeRoutineFieldChanges(
  left: RoutineRevision,
  right: RoutineRevision,
  lookups: RoutineDiffLookups = {},
): RoutineFieldChange[] {
  const oldRoutine = left.snapshot.routine;
  const newRoutine = right.snapshot.routine;
  const changes: RoutineFieldChange[] = [];

  if (oldRoutine.title !== newRoutine.title) {
    changes.push({
      key: "title",
      label: "Title",
      kind: "title",
      before: oldRoutine.title,
      after: newRoutine.title,
    });
  }
  if (oldRoutine.status !== newRoutine.status) {
    changes.push({
      key: "status",
      label: "Status",
      kind: "status",
      before: formatRoutineStatusLabel(oldRoutine.status),
      after: formatRoutineStatusLabel(newRoutine.status),
    });
  }
  if (oldRoutine.priority !== newRoutine.priority) {
    changes.push({
      key: "priority",
      label: "Priority",
      kind: "priority",
      before: formatRoutineStatusLabel(oldRoutine.priority),
      after: formatRoutineStatusLabel(newRoutine.priority),
    });
  }
  if (oldRoutine.assigneeAgentId !== newRoutine.assigneeAgentId) {
    changes.push({
      key: "assigneeAgentId",
      label: "Assignee",
      kind: "assignee",
      before: resolveAgentName(oldRoutine.assigneeAgentId, lookups.agents),
      after: resolveAgentName(newRoutine.assigneeAgentId, lookups.agents),
    });
  }
  if (!areAdapterOverridesEqual(oldRoutine.assigneeAdapterOverrides, newRoutine.assigneeAdapterOverrides)) {
    const oldOverridesSummary = formatAdapterOverridesSummary(oldRoutine.assigneeAdapterOverrides);
    const newOverridesSummary = formatAdapterOverridesSummary(newRoutine.assigneeAdapterOverrides);
    changes.push({
      key: "assigneeAdapterOverrides",
      label: "Model & effort",
      kind: "assignee",
      before: oldOverridesSummary,
      after: newOverridesSummary === oldOverridesSummary ? `${newOverridesSummary} (updated)` : newOverridesSummary,
    });
  }
  if (oldRoutine.projectId !== newRoutine.projectId) {
    changes.push({
      key: "projectId",
      label: "Project",
      kind: "project",
      before: resolveProjectName(oldRoutine.projectId, lookups.projects),
      after: resolveProjectName(newRoutine.projectId, lookups.projects),
    });
  }
  if (oldRoutine.concurrencyPolicy !== newRoutine.concurrencyPolicy) {
    changes.push({
      key: "concurrencyPolicy",
      label: "Concurrency",
      kind: "status",
      before: oldRoutine.concurrencyPolicy.replaceAll("_", " "),
      after: newRoutine.concurrencyPolicy.replaceAll("_", " "),
    });
  }
  if (oldRoutine.catchUpPolicy !== newRoutine.catchUpPolicy) {
    changes.push({
      key: "catchUpPolicy",
      label: "Catch-up",
      kind: "status",
      before: oldRoutine.catchUpPolicy.replaceAll("_", " "),
      after: newRoutine.catchUpPolicy.replaceAll("_", " "),
    });
  }
  const oldActivityGatePolicy = oldRoutine.activityGatePolicy ?? "always";
  const newActivityGatePolicy = newRoutine.activityGatePolicy ?? "always";
  if (oldActivityGatePolicy !== newActivityGatePolicy) {
    changes.push({
      key: "activityGatePolicy",
      label: "Activity gate",
      kind: "status",
      before: oldActivityGatePolicy.replaceAll("_", " "),
      after: newActivityGatePolicy.replaceAll("_", " "),
    });
  }
  const oldActivityGateScope = oldRoutine.activityGateScope ?? "company";
  const newActivityGateScope = newRoutine.activityGateScope ?? "company";
  if (oldActivityGateScope !== newActivityGateScope) {
    changes.push({
      key: "activityGateScope",
      label: "Activity gate scope",
      kind: "status",
      before: oldActivityGateScope.replaceAll("_", " "),
      after: newActivityGateScope.replaceAll("_", " "),
    });
  }
  if (oldRoutine.goalId !== newRoutine.goalId) {
    changes.push({
      key: "goalId",
      label: "Goal",
      kind: "project",
      before: oldRoutine.goalId ?? "None",
      after: newRoutine.goalId ?? "None",
      mono: Boolean(oldRoutine.goalId || newRoutine.goalId),
    });
  }
  if (oldRoutine.parentIssueId !== newRoutine.parentIssueId) {
    changes.push({
      key: "parentIssueId",
      label: "Parent issue",
      kind: "project",
      before: oldRoutine.parentIssueId ?? "None",
      after: newRoutine.parentIssueId ?? "None",
      mono: Boolean(oldRoutine.parentIssueId || newRoutine.parentIssueId),
    });
  }
  if (oldRoutine.responsibleUserId !== newRoutine.responsibleUserId) {
    changes.push({
      key: "responsibleUserId",
      label: "Responsible person",
      kind: "assignee",
      before: oldRoutine.responsibleUserId ?? "None",
      after: newRoutine.responsibleUserId ?? "None",
    });
  }
  if (JSON.stringify(oldRoutine.variables) !== JSON.stringify(newRoutine.variables)) {
    changes.push({
      key: "variables",
      label: "Variables",
      kind: "variables",
      before: summarizeVariables(oldRoutine.variables),
      after: summarizeVariables(newRoutine.variables),
      mono: true,
    });
  }

  // Env & secret bindings (never expose raw secret values)
  const oldRec = normalizeEnv(oldRoutine.env ?? null);
  const newRec = normalizeEnv(newRoutine.env ?? null);
  const envKeys = [...new Set([...Object.keys(oldRec), ...Object.keys(newRec)])].sort();
  for (const key of envKeys) {
    const oldBinding = oldRec[key];
    const newBinding = newRec[key];
    const inOld = key in oldRec;
    const inNew = key in newRec;
    if (inNew && !inOld) {
      changes.push({
        key: `env:${key}`,
        label: `Env (${key})`,
        kind: "secrets",
        before: null,
        after: `Added · ${describeEnvBinding(newBinding, lookups.secrets)}`,
        mono: true,
      });
      continue;
    }
    if (!inNew && inOld) {
      changes.push({
        key: `env:${key}`,
        label: `Env (${key})`,
        kind: "secrets",
        before: describeEnvBinding(oldBinding, lookups.secrets),
        after: "Removed",
        mono: true,
      });
      continue;
    }
    if (JSON.stringify(oldBinding) === JSON.stringify(newBinding)) continue;
    const oldKind = envBindingKind(oldBinding);
    const newKind = envBindingKind(newBinding);
    if (oldKind === "plain" && newKind === "plain") {
      changes.push({
        key: `env:${key}`,
        label: `Env (${key})`,
        kind: "secrets",
        before: "plain (set)",
        after: "plain (changed)",
        mono: true,
      });
      continue;
    }
    changes.push({
      key: `env:${key}`,
      label: `Env (${key})`,
      kind: "secrets",
      before: describeEnvBinding(oldBinding, lookups.secrets),
      after: describeEnvBinding(newBinding, lookups.secrets),
      mono: true,
    });
  }

  // Triggers (schedule triggers get friendly cadence + cron detail)
  const byId = new Map<string, { old?: RoutineRevisionSnapshotTriggerV1; next?: RoutineRevisionSnapshotTriggerV1 }>();
  for (const trigger of left.snapshot.triggers) byId.set(trigger.id, { old: trigger });
  for (const trigger of right.snapshot.triggers) {
    const existing = byId.get(trigger.id) ?? {};
    byId.set(trigger.id, { ...existing, next: trigger });
  }
  for (const [id, pair] of byId) {
    if (pair.old && !pair.next) {
      const isSchedule = pair.old.kind === "schedule";
      changes.push({
        key: `trigger:${id}`,
        label: isSchedule ? "Schedule" : `Trigger`,
        kind: isSchedule ? "schedule" : "triggers",
        before: isSchedule
          ? formatCronCadence(pair.old.cronExpression, pair.old.timezone) ?? summarizeTriggerSnapshot(pair.old)
          : `${pair.old.label ?? pair.old.kind} (${summarizeTriggerSnapshot(pair.old)})`,
        after: "Removed",
      });
    } else if (!pair.old && pair.next) {
      const isSchedule = pair.next.kind === "schedule";
      changes.push({
        key: `trigger:${id}`,
        label: isSchedule ? "Schedule" : "Trigger",
        kind: isSchedule ? "schedule" : "triggers",
        before: null,
        after: isSchedule
          ? formatCronCadence(pair.next.cronExpression, pair.next.timezone) ?? summarizeTriggerSnapshot(pair.next)
          : `Added ${pair.next.label ?? pair.next.kind} (${summarizeTriggerSnapshot(pair.next)})`,
        ...(isSchedule && pair.next.cronExpression ? { detail: pair.next.cronExpression } : {}),
      });
    } else if (pair.old && pair.next) {
      const oldSummary = summarizeTriggerSnapshot(pair.old);
      const newSummary = summarizeTriggerSnapshot(pair.next);
      if (oldSummary !== newSummary || pair.old.enabled !== pair.next.enabled) {
        const isSchedule = pair.next.kind === "schedule";
        const oldText = isSchedule
          ? formatCronCadence(pair.old.cronExpression, pair.old.timezone) ?? oldSummary
          : oldSummary;
        const newText = isSchedule
          ? formatCronCadence(pair.next.cronExpression, pair.next.timezone) ?? newSummary
          : newSummary;
        const statusChanged = pair.old.enabled !== pair.next.enabled;
        changes.push({
          key: `trigger:${id}`,
          label: isSchedule ? "Schedule" : `Trigger (${pair.next.label ?? pair.next.kind})`,
          kind: isSchedule ? "schedule" : "triggers",
          before: statusChanged ? `${oldText} (${pair.old.enabled ? "enabled" : "disabled"})` : oldText,
          after: statusChanged ? `${newText} (${pair.next.enabled ? "enabled" : "disabled"})` : newText,
          ...(isSchedule && pair.next.cronExpression ? { detail: pair.next.cronExpression } : {}),
        });
      }
    }
  }

  return changes;
}

export function computeRoutineHistoryFieldChanges(
  left: RoutineRevision,
  right: RoutineRevision,
  lookups: RoutineDiffLookups = {},
): RoutineHistoryFieldChange[] {
  const oldRoutine = left.snapshot.routine;
  const newRoutine = right.snapshot.routine;
  const changes: RoutineHistoryFieldChange[] = [];
  const compareScalar = (
    label: string,
    oldVal: unknown,
    newVal: unknown,
    transform: (value: unknown) => string = describeSnapshotField,
  ) => {
    if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
      changes.push({ field: label, oldValue: transform(oldVal), newValue: transform(newVal) });
    }
  };
  compareScalar("Title", oldRoutine.title, newRoutine.title);
  compareScalar("Priority", oldRoutine.priority, newRoutine.priority);
  compareScalar(
    "Default agent",
    resolveAgentName(oldRoutine.assigneeAgentId, lookups.agents),
    resolveAgentName(newRoutine.assigneeAgentId, lookups.agents),
  );
  if (!areAdapterOverridesEqual(oldRoutine.assigneeAdapterOverrides, newRoutine.assigneeAdapterOverrides)) {
    const oldSummary = formatAdapterOverridesSummary(oldRoutine.assigneeAdapterOverrides);
    const newSummary = formatAdapterOverridesSummary(newRoutine.assigneeAdapterOverrides);
    changes.push({
      field: "Model & effort",
      oldValue: oldSummary,
      newValue: newSummary === oldSummary ? `${newSummary} (updated)` : newSummary,
    });
  }
  compareScalar(
    "Project",
    resolveProjectName(oldRoutine.projectId, lookups.projects),
    resolveProjectName(newRoutine.projectId, lookups.projects),
  );
  compareScalar("Concurrency", oldRoutine.concurrencyPolicy, newRoutine.concurrencyPolicy);
  compareScalar("Catch-up", oldRoutine.catchUpPolicy, newRoutine.catchUpPolicy);
  compareScalar("Status", oldRoutine.status, newRoutine.status);
  if (JSON.stringify(oldRoutine.variables) !== JSON.stringify(newRoutine.variables)) {
    changes.push({
      field: "Variables",
      oldValue: summarizeVariables(oldRoutine.variables),
      newValue: summarizeVariables(newRoutine.variables),
    });
  }

  const oldRec = normalizeEnv(oldRoutine.env ?? null);
  const newRec = normalizeEnv(newRoutine.env ?? null);
  const sortedKeys = [...new Set([...Object.keys(oldRec), ...Object.keys(newRec)])].sort();
  for (const key of sortedKeys) {
    const oldBinding = oldRec[key];
    const newBinding = newRec[key];
    const inOld = key in oldRec;
    const inNew = key in newRec;
    if (inNew && !inOld) {
      changes.push({ field: `Env added (${key})`, oldValue: "—", newValue: describeEnvBinding(newBinding, lookups.secrets) });
      continue;
    }
    if (!inNew && inOld) {
      changes.push({ field: `Env removed (${key})`, oldValue: describeEnvBinding(oldBinding, lookups.secrets), newValue: "—" });
      continue;
    }
    if (JSON.stringify(oldBinding) === JSON.stringify(newBinding)) continue;
    const oldKind = envBindingKind(oldBinding);
    const newKind = envBindingKind(newBinding);
    if (oldKind !== newKind) {
      changes.push({
        field: `Env ${key} binding kind`,
        oldValue: describeEnvBinding(oldBinding, lookups.secrets),
        newValue: describeEnvBinding(newBinding, lookups.secrets),
      });
      continue;
    }
    if (newKind === "secret_ref") {
      const oldRef = asSecretRef(oldBinding)!;
      const newRef = asSecretRef(newBinding)!;
      if (oldRef.secretId !== newRef.secretId) {
        changes.push({
          field: `Env ${key} secret`,
          oldValue: describeEnvBinding(oldBinding, lookups.secrets),
          newValue: describeEnvBinding(newBinding, lookups.secrets),
        });
        continue;
      }
      changes.push({
        field: `Env ${key} version`,
        oldValue: describeSecretRef(oldRef, lookups.secrets),
        newValue: describeSecretRef(newRef, lookups.secrets),
      });
      continue;
    }
    changes.push({ field: `Env ${key} value`, oldValue: "plain (set)", newValue: "plain (changed)" });
  }

  const byId = new Map<string, { old?: RoutineRevisionSnapshotTriggerV1; next?: RoutineRevisionSnapshotTriggerV1 }>();
  for (const trigger of left.snapshot.triggers) byId.set(trigger.id, { old: trigger });
  for (const trigger of right.snapshot.triggers) {
    const existing = byId.get(trigger.id) ?? {};
    byId.set(trigger.id, { ...existing, next: trigger });
  }
  for (const [, pair] of byId) {
    if (pair.old && !pair.next) {
      changes.push({
        field: `Trigger removed (${pair.old.label ?? pair.old.kind})`,
        oldValue: summarizeTriggerSnapshot(pair.old),
        newValue: null,
      });
    } else if (!pair.old && pair.next) {
      changes.push({
        field: `Trigger added (${pair.next.label ?? pair.next.kind})`,
        oldValue: null,
        newValue: summarizeTriggerSnapshot(pair.next),
      });
    } else if (pair.old && pair.next) {
      const oldSummary = summarizeTriggerSnapshot(pair.old);
      const newSummary = summarizeTriggerSnapshot(pair.next);
      if (oldSummary !== newSummary || pair.old.enabled !== pair.next.enabled) {
        changes.push({
          field: `Trigger ${pair.next.label ?? pair.next.kind}`,
          oldValue: `${oldSummary} (${pair.old.enabled ? "enabled" : "disabled"})`,
          newValue: `${newSummary} (${pair.next.enabled ? "enabled" : "disabled"})`,
        });
      }
    }
  }
  return changes;
}

export function toUnifiedDiffLines(
  rows: readonly DiffRow[],
  options: { collapseUnchanged: boolean; contextRadius?: number },
): { lines: TaskChatDiffLine[]; added: number; removed: number; hasCollapsedContext: boolean } {
  const contextRadius = options.contextRadius ?? 2;
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "added") added += 1;
    if (row.kind === "removed") removed += 1;
  }

  if (!options.collapseUnchanged) {
    const allLines: TaskChatDiffLine[] = rows.map((row) => ({
      kind: row.kind === "added" ? "add" : row.kind === "removed" ? "remove" : "context",
      text: row.text,
    }));
    return { lines: allLines, added, removed, hasCollapsedContext: false };
  }

  const changedIndices: number[] = [];
  rows.forEach((row, index) => {
    if (row.kind !== "context") changedIndices.push(index);
  });

  if (changedIndices.length === 0) {
    return { lines: [], added: 0, removed: 0, hasCollapsedContext: false };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextRadius);
    const end = Math.min(rows.length - 1, idx + contextRadius);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const lines: TaskChatDiffLine[] = [];
  let hasCollapsedContext = ranges[0].start > 0 || ranges[ranges.length - 1].end < rows.length - 1;
  if (ranges.length > 1) hasCollapsedContext = true;

  for (const range of ranges) {
    const firstRow = rows[range.start];
    const lineNum = firstRow.newLineNumber ?? firstRow.oldLineNumber ?? 1;
    if (hasCollapsedContext) {
      lines.push({
        kind: "hunk",
        text: `@@ -${firstRow.oldLineNumber ?? lineNum},1 +${lineNum},1 @@`,
      });
    }
    for (let i = range.start; i <= range.end; i += 1) {
      const row = rows[i];
      lines.push({
        kind: row.kind === "added" ? "add" : row.kind === "removed" ? "remove" : "context",
        text: row.text,
      });
    }
  }

  return { lines, added, removed, hasCollapsedContext };
}

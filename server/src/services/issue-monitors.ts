import { issueExecutionMonitorPolicySchema, PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import { agentWakeupRequests, issues, type Db } from "@paperclipai/db";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { forbidden, unprocessable } from "../errors.js";
import type { accessService } from "./access.js";
import { authorizationDeniedDetails, type AuthorizationActor } from "./authorization.js";
import { applyIssueMonitorPolicyTransition, normalizeIssueExecutionPolicy, parseIssueExecutionState, redactIssueMonitorExternalRef, setIssueExecutionPolicyMonitorScheduledBy } from "./issue-execution-policy.js";

type NormalizedExecutionPolicy = ReturnType<typeof normalizeIssueExecutionPolicy>;

export function monitorPoliciesEqual(
  left: NormalizedExecutionPolicy | null,
  right: NormalizedExecutionPolicy | null,
) {
  return (
    JSON.stringify(left?.monitor ?? null) ===
    JSON.stringify(right?.monitor ?? null)
  );
}

export function applyActorMonitorScheduledBy(
  policy: NormalizedExecutionPolicy | null,
  actorType: "agent" | "user",
) {
  return setIssueExecutionPolicyMonitorScheduledBy(
    policy,
    actorType === "user" ? "board" : "assignee",
  );
}

type SelfWakeMonitor = { recoveryPolicy?: string | null; serviceName?: string | null; scheduledBy?: string | null };

function isSelfWakeMonitor(monitor: SelfWakeMonitor | null) {
  return !monitor || ((monitor.recoveryPolicy ?? "wake_owner") === "wake_owner"
    && monitor.serviceName !== PROVIDER_QUOTA_MONITOR_SERVICE_NAME
    && (monitor.scheduledBy ?? "assignee") === "assignee");
}

export async function assertCanManageIssueMonitor(
  accessSvc: Pick<ReturnType<typeof accessService>, "decide">,
  req: { actor: AuthorizationActor },
  companyId: string,
  assigneeAgentId: string | null,
  monitorChanged: boolean,
  ownTask?: { monitor: SelfWakeMonitor | null; existing: SelfWakeMonitor | null },
) {
  if (!monitorChanged) return;
  if (req.actor.type === "board") return;
  const isAssignee =
    req.actor.type === "agent" &&
    !!req.actor.agentId &&
    req.actor.agentId === assigneeAgentId;
  const runtimeDecision = await accessSvc.decide({
    actor: req.actor,
    action: "runtime:manage",
    resource: { type: "company", companyId },
  });
  const ownTaskSelfWake =
    ownTask &&
    isAssignee &&
    runtimeDecision.reason === "deny_low_trust_boundary" &&
    isSelfWakeMonitor(ownTask.monitor) &&
    isSelfWakeMonitor(ownTask.existing);
  if (!runtimeDecision.allowed && !ownTaskSelfWake) {
    throw forbidden(
      runtimeDecision.explanation,
      authorizationDeniedDetails(runtimeDecision),
    );
  }
  if (isAssignee) return;
  throw forbidden(
    "Only the assignee agent or a board user can manage issue monitors",
  );
}

export function summarizeIssueMonitor(
  issue: {
    monitorNextCheckAt?: Date | null;
    monitorLastTriggeredAt?: Date | null;
    monitorAttemptCount?: number | null;
    monitorNotes?: string | null;
    monitorScheduledBy?: string | null;
    executionState?: unknown;
  },
  policy: NormalizedExecutionPolicy | null,
) {
  const state = parseIssueExecutionState(issue.executionState);
  return {
    nextCheckAt:
      issue.monitorNextCheckAt?.toISOString() ??
      policy?.monitor?.nextCheckAt ??
      null,
    lastTriggeredAt:
      issue.monitorLastTriggeredAt?.toISOString() ??
      state?.monitor?.lastTriggeredAt ??
      null,
    attemptCount:
      issue.monitorAttemptCount ?? state?.monitor?.attemptCount ?? 0,
    notes:
      policy?.monitor?.notes ??
      issue.monitorNotes ??
      state?.monitor?.notes ??
      null,
    scheduledBy:
      issue.monitorScheduledBy ??
      policy?.monitor?.scheduledBy ??
      state?.monitor?.scheduledBy ??
      null,
    kind: policy?.monitor?.kind ?? state?.monitor?.kind ?? null,
    serviceName:
      policy?.monitor?.serviceName ?? state?.monitor?.serviceName ?? null,
    externalRef: redactIssueMonitorExternalRef(
      policy?.monitor?.externalRef ?? state?.monitor?.externalRef ?? null,
    ),
    timeoutAt: policy?.monitor?.timeoutAt ?? state?.monitor?.timeoutAt ?? null,
    maxAttempts:
      policy?.monitor?.maxAttempts ?? state?.monitor?.maxAttempts ?? null,
    recoveryPolicy:
      policy?.monitor?.recoveryPolicy ?? state?.monitor?.recoveryPolicy ?? null,
    status: state?.monitor?.status ?? (policy?.monitor ? "scheduled" : null),
    clearReason: state?.monitor?.clearReason ?? null,
  };
}

export const setTaskMonitorSchema = z.object({
  taskId: z.string().uuid().optional(),
  idempotencyKey: z.string().trim().min(1).max(240),
  monitor: issueExecutionMonitorPolicySchema.omit({ scheduledBy: true }).extend({
    notes: z.string().trim().min(1).max(500),
  }).strict().refine(monitor => monitor.serviceName !== PROVIDER_QUOTA_MONITOR_SERVICE_NAME, {
    message: "This serviceName is reserved for server-owned quota recovery; use a different service name for an ordinary task check",
    path: ["serviceName"],
  }).nullable(),
}).strict();

/** Caller holds the issue lock; merge only monitor state, never review policy. */
export function prepareIssueMonitorUpdate(
  issue: typeof issues.$inferSelect,
  monitor: z.infer<typeof setTaskMonitorSchema>["monitor"],
  actor: AuthorizationActor,
  now = new Date(),
) {
  if (monitor && Date.parse(monitor.nextCheckAt) <= now.getTime()) {
    throw unprocessable("Monitor nextCheckAt must be in the future");
  }
  if (monitor?.timeoutAt && Date.parse(monitor.timeoutAt) <= Date.parse(monitor.nextCheckAt)) {
    throw unprocessable("Monitor timeoutAt must be later than nextCheckAt");
  }
  const previousPolicy = normalizeIssueExecutionPolicy(issue.executionPolicy);
  const policy = applyActorMonitorScheduledBy(normalizeIssueExecutionPolicy({
    ...previousPolicy, monitor,
  }), actor.type === "board" ? "user" : "agent");
  const transition = applyIssueMonitorPolicyTransition({
    issue, policy, previousPolicy, requestedAssigneePatch: {},
    actor: { agentId: actor.agentId ?? null, userId: actor.userId ?? null },
    monitorExplicitlyUpdated: true,
  });
  // Normalization supplies monitor defaults, but must not rewrite unrelated
  // review/authorization settings (including forward-compatible policy fields).
  const storedPolicy = { ...(issue.executionPolicy ?? {}) };
  if (policy?.monitor) storedPolicy.monitor = policy.monitor;
  else delete storedPolicy.monitor;
  return { ...transition.patch, executionPolicy: Object.keys(storedPolicy).length ? storedPolicy : null } as Partial<typeof issues.$inferInsert>;
}

/** A saved result can settle into this schedule even if its limits elapsed
 * during workspace recovery. The scheduler owns applying those limits next. */
export function scheduledIssueMonitorWait(
  issue: Pick<typeof issues.$inferSelect, "assigneeAgentId" | "assigneeUserId" | "status" | "monitorNextCheckAt" | "executionPolicy">,
  agentId: string,
): string | null {
  if (issue.assigneeAgentId !== agentId || issue.assigneeUserId ||
      !["in_progress", "in_review"].includes(issue.status) || !issue.monitorNextCheckAt) return null;
  const monitor = normalizeIssueExecutionPolicy(issue.executionPolicy)?.monitor;
  if (!monitor || monitor.serviceName === PROVIDER_QUOTA_MONITOR_SERVICE_NAME ||
      Date.parse(monitor.nextCheckAt) !== issue.monitorNextCheckAt.getTime()) return null;
  return issue.monitorNextCheckAt.toISOString();
}

/** New provider results still need an unexpired, unexhausted monitor. */
export function eligibleIssueMonitorWait(
  issue: typeof issues.$inferSelect,
  agentId: string,
  now = new Date(),
): string | null {
  const nextCheckAt = scheduledIssueMonitorWait(issue, agentId);
  if (!nextCheckAt) return null;
  const monitor = normalizeIssueExecutionPolicy(issue.executionPolicy)!.monitor!;
  if ((monitor.timeoutAt && Date.parse(monitor.timeoutAt) <= now.getTime()) ||
      (monitor.maxAttempts != null && issue.monitorAttemptCount >= monitor.maxAttempts)) return null;
  return nextCheckAt;
}

export async function verifyIssueMonitorWake(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    issueId: string;
    agentId: string;
    contextSnapshot: Record<string, unknown> | null | undefined;
    wakeupRequestId?: string | null;
    issue?: Pick<
      typeof issues.$inferSelect,
      "assigneeAgentId" | "assigneeUserId" | "status" | "monitorNextCheckAt" | "monitorWakeRequestedAt"
    > & { executionPolicy?: typeof issues.$inferSelect["executionPolicy"] } | null;
  },
): Promise<boolean> {
  const context = input.contextSnapshot;
  if (!context || context.source !== "issue.monitor") return false;
  const nextCheckAt = typeof context.nextCheckAt === "string" && context.nextCheckAt.length > 0 ? context.nextCheckAt : null;
  if (!nextCheckAt) return false;
  const serverRetry = typeof context.retryOfRunId === "string" && context.retryOfRunId.length > 0;
  if (context.wakeReason !== "issue_monitor_due" && !serverRetry) return false;
  if (input.issue) {
    if (!input.issue.monitorWakeRequestedAt || !input.issue.monitorNextCheckAt) return false;
    const executionPolicy =
      input.issue.executionPolicy !== undefined
        ? input.issue.executionPolicy
        : (await db
            .select({ executionPolicy: issues.executionPolicy })
            .from(issues)
            .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
            .limit(1))[0]?.executionPolicy ?? null;
    return scheduledIssueMonitorWait({ ...input.issue, executionPolicy }, input.agentId) === nextCheckAt;
  }
  const [wake] = await db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .innerJoin(issues, and(
      eq(issues.id, input.issueId),
      eq(issues.companyId, input.companyId),
      eq(issues.assigneeAgentId, input.agentId),
      isNull(issues.assigneeUserId),
      inArray(issues.status, ["in_progress", "in_review"]),
    ))
    .where(and(
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.agentId, input.agentId),
      eq(agentWakeupRequests.reason, "issue_monitor_due"),
      notInArray(agentWakeupRequests.status, ["skipped", "cancelled"]),
      eq(agentWakeupRequests.idempotencyKey, `issue-monitor:${input.issueId}:${nextCheckAt}`),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${input.issueId}`,
      sql`${agentWakeupRequests.payload}->>'nextCheckAt' = ${nextCheckAt}`,
      !serverRetry && input.wakeupRequestId ? eq(agentWakeupRequests.id, input.wakeupRequestId) : undefined,
    ))
    .limit(1);
  return Boolean(wake);
}

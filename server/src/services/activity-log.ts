import { isDashboardActivity } from "./responsibility-privacy.js";
import { notifyActiveRunSilence } from "./live-run-recovery-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { beginRunPhase } from "./execution-preparation-timing.js";
import { isTransientLockContention } from "./transient-lock-contention.js";
import type { ActivityPublication } from "../types/activity-publication.js";
export type { ActivityPublication } from "../types/activity-publication.js";
import { randomUUID } from "node:crypto";
import { and, eq, is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";

/** Activity persistence needs query/transaction capability, not a pool client. */
type ActivityDb = Pick<Db, "select" | "insert" | "update" | "transaction">;
import { activityLog, agentApiKeys, agents, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { isUuidLike, PLUGIN_EVENT_TYPES, type PluginEventType } from "@paperclipai/shared";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { publishLiveEvent } from "./live-events.js";
import { redactCurrentUserValue } from "../log-redaction.js";
import { sanitizeRecord } from "../redaction.js";
import { logger } from "../middleware/logger.js";
import type { PluginEventBus } from "./plugin-event-bus.js";
import { instanceSettingsService } from "./instance-settings.js";
import { currentRequestApiKeyId } from "./request-actor-context.js";

const PLUGIN_EVENT_SET: ReadonlySet<string> = new Set(PLUGIN_EVENT_TYPES);
const ACTIVITY_ACTION_TO_PLUGIN_EVENT: Readonly<Record<string, PluginEventType>> = {
  // Child creation routes (POST /issues/:id/children, accepted-plan
  // decompositions) log only `issue.child_created`. Bridge it so plugins
  // subscribed to `issue.created` observe every new issue, not just top-level
  // creations. The activity row carries entityType "issue" and the new child
  // issue id, so the bridged payload matches a top-level creation.
  issue_child_created: "issue.created",
  issue_comment_added: "issue.comment.created",
  issue_comment_created: "issue.comment.created",
  issue_document_created: "issue.document.created",
  issue_document_updated: "issue.document.updated",
  issue_document_deleted: "issue.document.deleted",
  issue_blockers_updated: "issue.relations.updated",
  approval_approved: "approval.decided",
  approval_rejected: "approval.decided",
  approval_revision_requested: "approval.decided",
  budget_soft_threshold_crossed: "budget.incident.opened",
  budget_hard_threshold_crossed: "budget.incident.opened",
  budget_incident_resolved: "budget.incident.resolved",
};

let _pluginEventBus: PluginEventBus | null = null;

/** Wire the plugin event bus so domain events are forwarded to plugins. */
export function setPluginEventBus(bus: PluginEventBus): void {
  if (_pluginEventBus) {
    logger.warn("setPluginEventBus called more than once, replacing existing bus");
  }
  _pluginEventBus = bus;
}

function eventTypeForActivityAction(action: string): PluginEventType | null {
  if (PLUGIN_EVENT_SET.has(action)) return action as PluginEventType;
  return ACTIVITY_ACTION_TO_PLUGIN_EVENT[action.replaceAll(".", "_")] ?? null;
}

export function publishPluginDomainEvent(event: PluginEvent): void {
  if (!_pluginEventBus) return;
  void _pluginEventBus.emit(event).then(({ errors }) => {
    for (const { pluginId, error } of errors) {
      logger.warn({ pluginId, eventType: event.eventType, err: error }, "plugin event handler failed");
    }
  }).catch(() => {});
}

export interface LogActivityInput {
  companyId: string;
  actorType: "agent" | "user" | "system" | "plugin";
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  agentId?: string | null;
  runId?: string | null;
  apiKeyId?: string | null;
  agentApiKeyId?: string | null;
  issueId?: string | null;
  details?: Record<string, unknown> | null;
  responsibleUserIdOverride?: string | null;
  authorization?: { action: string; operation: string; reason: string };
}


export type ActivityDetailsRedactor = (
  details: Record<string, unknown> | null,
) => Record<string, unknown> | null;

export interface PersistActivityOptions {
  redactor?: ActivityDetailsRedactor;
  /**
   * Key used for rows that carry no `apiKeyId` of their own. Defaults to the
   * current request's key. Writes that coalesce several requests pass `null`
   * and put each caller's key on its own input.
   */
  requestApiKeyId?: string | null;
}

export async function createActivityDetailsRedactor(db: ActivityDb): Promise<ActivityDetailsRedactor> {
  const currentUserRedactionOptions = {
    enabled: (await instanceSettingsService(db).getGeneral()).censorUsernameInLogs,
  };
  return (details: Record<string, unknown> | null) => (
    details ? redactCurrentUserValue(sanitizeRecord(details), currentUserRedactionOptions) : null
  );
}

export async function redactActivityDetails(db: ActivityDb, details: Record<string, unknown> | null) {
  if (!details) return null;
  return (await createActivityDetailsRedactor(db))(details);
}

function readNonEmptyString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export async function resolveResponsibleUserIdForActivity(db: ActivityDb, input: LogActivityInput) {
  if (input.responsibleUserIdOverride !== undefined) {
    return readNonEmptyString(input.responsibleUserIdOverride);
  }
  if (input.actorType === "user") return readNonEmptyString(input.actorId);

  const runId = readNonEmptyString(input.runId);
  if (runId && isUuidLike(runId)) {
    const run = await db
      .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, runId)))
      .then((rows) => rows[0] ?? null);
    const runResponsibleUserId = readNonEmptyString(run?.responsibleUserId);
    if (runResponsibleUserId) return runResponsibleUserId;
  }

  const issueIdCandidate = readNonEmptyString(input.issueId)
    ?? (input.entityType === "issue" ? readNonEmptyString(input.entityId) : null);
  const issueId = isUuidLike(issueIdCandidate) ? issueIdCandidate : null;
  if (issueId) {
    const issue = await db
      .select({
        responsibleUserId: issues.responsibleUserId,
        createdByUserId: issues.createdByUserId,
      })
      .from(issues)
      .where(and(eq(issues.companyId, input.companyId), eq(issues.id, issueId)))
      .then((rows) => rows[0] ?? null);
    const issueResponsibleUserId = readNonEmptyString(issue?.responsibleUserId)
      ?? readNonEmptyString(issue?.createdByUserId);
    if (issueResponsibleUserId) return issueResponsibleUserId;
  }

  const agentApiKeyId = readNonEmptyString(input.agentApiKeyId);
  const agentId = readNonEmptyString(input.agentId);
  if (agentApiKeyId && isUuidLike(agentApiKeyId)) {
    const apiKey = await db
      .select({ responsibleUserId: agentApiKeys.responsibleUserId })
      .from(agentApiKeys)
      .where(and(
        eq(agentApiKeys.companyId, input.companyId),
        eq(agentApiKeys.id, agentApiKeyId),
        ...(agentId && isUuidLike(agentId) ? [eq(agentApiKeys.agentId, agentId)] : []),
      ))
      .then((rows) => rows[0] ?? null);
    const apiKeyResponsibleUserId = readNonEmptyString(apiKey?.responsibleUserId);
    if (apiKeyResponsibleUserId) return apiKeyResponsibleUserId;
  }

  const company = await db
    .select({ defaultResponsibleUserId: companies.defaultResponsibleUserId })
    .from(companies)
    .where(eq(companies.id, input.companyId))
    .then((rows) => rows[0] ?? null);
  return readNonEmptyString(company?.defaultResponsibleUserId);
}

export function publishActivity(publication: ActivityPublication) {
  const finish = beginRunPhase("execution.realtime");
  try {
    if (isDashboardActivity(publication.payload.entityType)) {
      // The company bus carries only an invalidation. Each viewer fetches their own data.
      publishLiveEvent({
        companyId: publication.companyId,
        type: "activity.logged",
        payload: { action: "responsibility.dashboard_changed", entityType: "responsibility" },
      });
      return;
    }
    publishLiveEvent({
      companyId: publication.companyId,
      type: "activity.logged",
      payload: publication.payload,
    });
    if (publication.pluginEvent) publishPluginDomainEvent(publication.pluginEvent);
  } finally { finish(); }
}

function resolveActivityApiKeyId(input: LogActivityInput, requestApiKeyId: string | null) {
  const candidate = readNonEmptyString(input.apiKeyId)
    ?? readNonEmptyString(input.agentApiKeyId)
    ?? (input.actorType === "system" ? null : requestApiKeyId);
  return candidate && isUuidLike(candidate) ? candidate : null;
}

function buildRawActivityDetails(input: LogActivityInput): Record<string, unknown> | null {
  return input.authorization
    ? {
        ...input.details,
        permissionDecision: input.authorization,
        ...(input.agentApiKeyId ? { agentApiKeyId: input.agentApiKeyId } : {}),
      }
    : (input.details ?? null);
}

async function prepareActivityRows(
  db: ActivityDb,
  inputs: readonly LogActivityInput[],
  options?: PersistActivityOptions,
) {
  if (inputs.length === 0) return [];
  const requestApiKeyId = options?.requestApiKeyId === undefined
    ? currentRequestApiKeyId()
    : options.requestApiKeyId;
  const rawDetailsList = inputs.map(buildRawActivityDetails);
  const needsRedactor = rawDetailsList.some((raw) => raw !== null);
  const [redactor, responsibleUserIds] = await Promise.all([
    needsRedactor
      ? (options?.redactor
          ? Promise.resolve(options.redactor)
          : createActivityDetailsRedactor(db))
      : Promise.resolve<ActivityDetailsRedactor | null>(null),
    Promise.all(inputs.map((input) => resolveResponsibleUserIdForActivity(db, input))),
  ]);
  return inputs.map((input, index) => {
    const rawDetails = rawDetailsList[index]!;
    if (rawDetails !== null && !redactor) {
      throw new Error("Activity details redactor is required for non-null activity details");
    }
    return {
      input,
      apiKeyId: resolveActivityApiKeyId(input, requestApiKeyId),
      redactedDetails: rawDetails === null ? null : redactor!(rawDetails),
      responsibleUserId: responsibleUserIds[index]!,
    };
  });
}

async function prepareActivityRow(
  db: ActivityDb,
  input: LogActivityInput,
  options?: PersistActivityOptions,
) {
  const [prepared] = await prepareActivityRows(db, [input], options);
  return prepared!;
}

async function notifyIssueActivitySideEffects(runner: Db, input: LogActivityInput) {
  if (input.entityType !== "issue") return;
  await notifyDeliveryWork(runner, DELIVERY_QUEUES.mcpEvents, `task:${input.entityId}`);
  if (
    input.runId &&
    input.action === "issue.updated" &&
    ["done", "cancelled"].includes(String(input.details?.status))
  ) {
    await notifyActiveRunSilence(runner, {
      companyId: input.companyId,
      runId: input.runId,
    });
  }
}

function buildActivityPublication(
  input: LogActivityInput,
  apiKeyId: string | null,
  redactedDetails: Record<string, unknown> | null,
  responsibleUserId: string | null,
): ActivityPublication {
  const payload = {
    issueId: input.issueId ?? (input.entityType === "issue" ? input.entityId : null),
    actorType: input.actorType,
    actorId: input.actorId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    agentId: input.agentId ?? null,
    runId: input.runId ?? null,
    apiKeyId,
    responsibleUserId,
    details: redactedDetails,
  };
  const pluginEventType = eventTypeForActivityAction(input.action);
  const pluginEvent: PluginEvent | null = pluginEventType
    ? {
        eventId: randomUUID(),
        eventType: pluginEventType,
        occurredAt: new Date().toISOString(),
        actorId: input.actorId,
        actorType: input.actorType,
        entityId: input.entityId,
        entityType: input.entityType,
        companyId: input.companyId,
        payload: {
          ...redactedDetails,
          agentId: input.agentId ?? null,
          runId: input.runId ?? null,
          apiKeyId,
          responsibleUserId,
        },
      }
    : null;
  return {
    companyId: input.companyId,
    payload,
    pluginEvent,
  };
}

function buildActivityLogRow(
  prepared: Awaited<ReturnType<typeof prepareActivityRow>>,
  receipt?: { id: string },
) {
  const { input, apiKeyId, redactedDetails, responsibleUserId } = prepared;
  return {
    ...(receipt ? { id: receipt.id } : {}),
    companyId: input.companyId,
    actorType: input.actorType,
    actorId: input.actorId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    agentId: input.agentId ?? null,
    runId: input.runId ?? null,
    apiKeyId,
    responsibleUserId,
    details: redactedDetails,
  };
}

// An activity insert takes foreign-key share locks on the referenced company,
// agent and run rows, in that order. A concurrent writer that holds one of
// those rows FOR UPDATE and then asks for another that this insert already
// share-locked makes Postgres abort one side with a deadlock (40P01). Runner
// authorization does exactly that: it locks the run row and then the actor
// agent row FOR UPDATE before every runner API mutation, so a burst of
// parallel mutations from one run can re-form the cycle on each plain retry.
//
// When this module owns the write, the rollback leaves nothing behind, so the
// write can run again. The first attempt stays a single statement. A retry
// first waits for one parent row while holding no lock, and then takes the
// other parent locks with NOWAIT. A transaction that waits while holding no
// row lock cannot be part of a lock cycle, and a NOWAIT lock never waits, so
// the retried write never becomes a deadlock victim. When a NOWAIT lock is
// busy, the next attempt waits for that row first. A caller-owned transaction
// is aborted as a whole, so only its owner can retry.
type ActivityParent = { kind: "run" | "agent" | "company"; id: string };

const PARENT_LOCKED_ACTIVITY_ATTEMPTS = 8;

function activityParents(rows: ReadonlyArray<Pick<LogActivityInput, "companyId" | "agentId" | "runId">>): ActivityParent[] {
  const ids = (values: Array<string | null | undefined>) =>
    [...new Set(values.filter((value): value is string => Boolean(value)))].sort();
  return [
    ...ids(rows.map(row => row.runId)).map(id => ({ kind: "run" as const, id })),
    ...ids(rows.map(row => row.agentId)).map(id => ({ kind: "agent" as const, id })),
    ...ids(rows.map(row => row.companyId)).map(id => ({ kind: "company" as const, id })),
  ];
}

async function lockActivityParent(tx: Db, parent: ActivityParent, noWait: boolean) {
  const options = noWait ? { noWait: true as const } : undefined;
  if (parent.kind === "run") {
    await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, parent.id)).for("key share", options);
  } else if (parent.kind === "agent") {
    await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, parent.id)).for("key share", options);
  } else {
    await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, parent.id)).for("key share", options);
  }
}

async function writeActivityWithParentLocks<T>(
  db: ActivityDb,
  parents: readonly ActivityParent[],
  write: (runner: Db) => Promise<T>,
  firstError: unknown,
): Promise<T> {
  let lastError = firstError;
  let waitFirst = 0;
  for (let attempt = 1; attempt <= PARENT_LOCKED_ACTIVITY_ATTEMPTS; attempt += 1) {
    // The index of the parent being locked when the attempt failed, or -1.
    const progress = { locking: -1 };
    try {
      return await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const order = [waitFirst, ...parents.keys()].filter((index, position, all) =>
          index < parents.length && all.indexOf(index) === position);
        for (const [position, index] of order.entries()) {
          progress.locking = index;
          await lockActivityParent(tx, parents[index]!, position > 0);
        }
        progress.locking = -1;
        return write(tx);
      });
    } catch (error) {
      if (!isTransientLockContention(error)) throw error;
      lastError = error;
      if (progress.locking >= 0) {
        waitFirst = progress.locking;
      } else {
        await new Promise(resolve => setTimeout(resolve, 25 * attempt + Math.floor(Math.random() * 25)));
      }
    }
  }
  throw lastError;
}

async function writeOwnedActivity<T>(
  db: ActivityDb,
  needsTransaction: boolean,
  parents: readonly ActivityParent[],
  write: (runner: Db) => Promise<T>,
): Promise<T> {
  if (is(db, PgTransaction)) return write(db as unknown as Db);
  try {
    return needsTransaction
      ? await db.transaction(async (tx) => write(tx as unknown as Db))
      : await write(db as unknown as Db);
  } catch (error) {
    if (!isTransientLockContention(error)) throw error;
    return writeActivityWithParentLocks(db, parents, write, error);
  }
}

export async function persistActivity(
  db: ActivityDb,
  input: LogActivityInput,
  receipt?: { id: string },
  options?: PersistActivityOptions,
) {
  const prepared = await prepareActivityRow(db, input, options);
  const insert = (runner: Pick<Db, "insert">) =>
    runner
      .insert(activityLog)
      .values(buildActivityLogRow(prepared, receipt))
      .returning({ id: activityLog.id });
  const insertIssueActivity = async (runner: Db) => {
    await notifyIssueActivitySideEffects(runner, input);
    return insert(runner);
  };
  const [activity] =
    input.entityType === "issue"
      ? await writeOwnedActivity(db, true, activityParents([input]), insertIssueActivity)
      : await writeOwnedActivity(db, false, activityParents([input]), insert);

  return {
    activity,
    publication: buildActivityPublication(
      input,
      prepared.apiKeyId,
      prepared.redactedDetails,
      prepared.responsibleUserId,
    ),
  };
}

export async function logActivity(
  db: ActivityDb,
  input: LogActivityInput,
  postCommitPublications?: ActivityPublication[],
  options?: PersistActivityOptions,
) {
  const { activity, publication } = await persistActivity(db, input, undefined, options);
  if (postCommitPublications) {
    postCommitPublications.push(publication);
  } else {
    publishActivity(publication);
  }
  return activity;
}

export async function logActivitiesBatch(
  db: Db,
  inputs: LogActivityInput[],
  postCommitPublications?: ActivityPublication[],
  options?: PersistActivityOptions,
) {
  if (inputs.length === 0) return [];
  if (inputs.length === 1) {
    const single = await logActivity(db, inputs[0]!, postCommitPublications, options);
    return single ? [single] : [];
  }

  const preparedRows = await prepareActivityRows(db, inputs, options);

  const insertBatch = async (runner: Db) => {
    for (const { input } of preparedRows) {
      await notifyIssueActivitySideEffects(runner, input);
    }
    return runner
      .insert(activityLog)
      .values(preparedRows.map((prepared) => buildActivityLogRow(prepared)))
      .returning({ id: activityLog.id });
  };

  const hasIssueEntity = preparedRows.some(({ input }) => input.entityType === "issue");
  const insertedActivities = await writeOwnedActivity(
    db,
    hasIssueEntity,
    activityParents(preparedRows.map(({ input }) => input)),
    insertBatch,
  );

  for (const { input, apiKeyId, redactedDetails, responsibleUserId } of preparedRows) {
    const publication = buildActivityPublication(
      input,
      apiKeyId,
      redactedDetails,
      responsibleUserId,
    );
    if (postCommitPublications) {
      postCommitPublications.push(publication);
    } else {
      publishActivity(publication);
    }
  }

  return insertedActivities;
}

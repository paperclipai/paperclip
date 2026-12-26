import { and, eq, isNotNull, sql } from "drizzle-orm";
import { heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { buildHeartbeatRunStatusLiveEventPayload } from "./heartbeat-run-status-payload.js";
import { publishLiveEvent } from "./live-events.js";
import { logger } from "../middleware/logger.js";
import { createRunSecretRedactionRegistry } from "./run-secret-redaction.js";

/**
 * Holds outbox delivery while in-process retry evaluation is settling on a
 * terminal write, bounded to 60s so a crashed server still delivers the saved
 * failure notification once the grace window elapses.
 */
export function pendingAutoRetryDecisionCondition() {
  return sql<boolean>`(
    coalesce(${heartbeatRuns.resultJson} ->> 'autoRetryDecisionPending', 'false') = 'true'
    and ${heartbeatRuns.updatedAt} > clock_timestamp() - interval '60 seconds'
  )`;
}

/** Status delivery is at-least-once; clients invalidate by run id. It grants no execution authority. */
export async function deliverExecutionStatuses(
  db: Db,
  options: {
    publish?: typeof publishLiveEvent;
    failpoint?: (phase: "published") => void;
  } = {},
) {
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      issueId: issues.id,
      status: heartbeatRuns.status,
      invocationSource: heartbeatRuns.invocationSource,
      triggerDetail: heartbeatRuns.triggerDetail,
      error: heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      resultJson: heartbeatRuns.resultJson,
      contextSnapshot: heartbeatRuns.contextSnapshot,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      executionStatusDeliveryId: heartbeatRuns.executionStatusDeliveryId,
      autoRetryScheduled: sql<boolean>`(
        ${heartbeatRuns.status} in ('failed', 'timed_out') and (
          ${heartbeatRuns.nativePhase} = 'retryable_failure'
          or (coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ->> 'autoRetryScheduled') = 'true'
          or (coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ? 'freshContinuationSupersededAt')
          or (coalesce(${nativeRunFinalizations.failureDetail}, '{}'::jsonb) ? 'successorRunId')
        )
      )`,
    })
    .from(heartbeatRuns)
    .leftJoin(
      issues,
      and(
        eq(issues.companyId, heartbeatRuns.companyId),
        eq(issues.id, sql`coalesce(
          ${heartbeatRuns.nativeIssueId},
          ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)}
        )`),
      ),
    )
    .leftJoin(
      nativeRunFinalizations,
      and(
        eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId),
        eq(nativeRunFinalizations.runId, heartbeatRuns.id),
      ),
    )
    .where(
      and(
        isNotNull(heartbeatRuns.executionStatusDeliveryId),
        sql`(${pendingAutoRetryDecisionCondition()}) is not true`,
      ),
    )
    .limit(100);
  const runsByCompany = new Map<string, typeof rows>();
  for (const run of rows) {
    const peers = runsByCompany.get(run.companyId) ?? [];
    peers.push(run);
    runsByCompany.set(run.companyId, peers);
  }
  const redactedRunById = new Map<string, (typeof rows)[number]>();
  const redactions = createRunSecretRedactionRegistry(db);
  for (const [companyId, peers] of runsByCompany) {
    try {
      const redact = await redactions.prepareRedactorForRuns(companyId, peers.map((run) => run.id), null, {
        preloadedRegistries: new Map(peers.map((run) => [run.id, { contextSnapshot: run.contextSnapshot }])),
      });
      for (const redacted of redact(peers)) redactedRunById.set(redacted.id, redacted);
    } catch (error) {
      if (options.failpoint) throw error;
      logger.warn(
        { companyId, err: error },
        "Execution status redaction preparation failed; those deliveries stay pending",
      );
    }
  }
  let delivered = 0;
  for (const run of rows) {
    const redacted = redactedRunById.get(run.id);
    if (!redacted) {
      logger.warn(
        { runId: run.id },
        "Execution status delivery remains pending",
      );
      continue;
    }
    try {
      (options.publish ?? publishLiveEvent)({
        companyId: run.companyId,
        type: "heartbeat.run.status",
        payload: {
          ...buildHeartbeatRunStatusLiveEventPayload(redacted),
          issueId: run.issueId,
          deliveryId: run.executionStatusDeliveryId,
          ...(run.autoRetryScheduled ? { autoRetryScheduled: true } : {}),
        },
      });
      options.failpoint?.("published");
      await db
        .update(heartbeatRuns)
        .set({ executionStatusDeliveryId: null })
        .where(
          and(
            eq(heartbeatRuns.companyId, run.companyId),
            eq(heartbeatRuns.id, run.id),
            eq(
              heartbeatRuns.executionStatusDeliveryId,
              run.executionStatusDeliveryId!,
            ),
          ),
        );
      delivered += 1;
    } catch (error) {
      if (options.failpoint) throw error;
      logger.warn(
        { runId: run.id },
        "Execution status delivery remains pending",
      );
    }
  }
  return { scanned: rows.length, delivered };
}

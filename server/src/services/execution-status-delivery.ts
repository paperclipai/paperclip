import { and, eq, isNotNull, sql } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { buildHeartbeatRunStatusLiveEventPayload } from "./heartbeat-run-status-payload.js";
import { publishLiveEvent } from "./live-events.js";
import { logger } from "../middleware/logger.js";
import { createRunSecretRedactionRegistry } from "./run-secret-redaction.js";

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
    .where(isNotNull(heartbeatRuns.executionStatusDeliveryId))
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

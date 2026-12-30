import {
  agentWakeupRequests,
  chatActions,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import { sql } from "drizzle-orm";
import {
  CHAT_CONTROL_RECOVERY_ADMISSION_KEY,
  chatControlRecoveryAdmission,
  readChatControlRecoveryAdmission,
} from "../chat-control-recovery-stop.js";

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * Single-statement fast path for `withChatControlRecoveryGate` at `stage === "dispatch"`
 * when `onClear` performs no transactional work (`async () => run`).
 *
 * Preserves the exact lock order (`issues` -> `agent_wakeup_requests` -> `heartbeat_runs`)
 * using `FOR UPDATE SKIP LOCKED` so any row-lock contention immediately falls back to
 * the retrying transactional gate without waiting or taking a pre-wait snapshot.
 *
 * Only succeeds for non-system user/Board wakes with no `chat_actions` (`inbound_wakeup` /
 * `failed_run_retry`) row and valid `chatControlRecoveryAdmission` metadata (`readChatControlRecoveryStop`
 * depth-0 `{ kind: "clear" }`). Any contention, system continuation wake, chat action,
 * or terminal/invalid state mutates `0` rows (`false`) so `withChatControlRecoveryGate`
 * runs its full transactional verification and stop/failure handling.
 */
export async function tryFastClearChatControlRecoveryDispatchGate(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
  issueId: string,
): Promise<boolean> {
  if (
    !("session" in (db as object)) ||
    typeof (db as { execute?: unknown }).execute !== "function" ||
    !isUuid(issueId) ||
    !isUuid(run.id) ||
    !isUuid(run.companyId) ||
    !isUuid(run.agentId) ||
    !isUuid(run.wakeupRequestId)
  ) {
    return false;
  }

  const expectedAdmission = readChatControlRecoveryAdmission(run);
  if (expectedAdmission === "invalid") {
    return false;
  }

  const expectedRequiredJson = JSON.stringify(
    chatControlRecoveryAdmission(run, "required"),
  );
  const expectedAdmittedObj = chatControlRecoveryAdmission(run, "admitted");
  const expectedAdmittedJson = JSON.stringify(expectedAdmittedObj);
  const admittedPatchJson = JSON.stringify({
    [CHAT_CONTROL_RECOVERY_ADMISSION_KEY]: expectedAdmittedObj,
  });
  const allowHistoricalUnmarked = expectedAdmission === "historical";

  const rawRows = await db.execute<{ cleared: boolean }>(sql`
    WITH issue_lock AS MATERIALIZED (
      SELECT i.id
      FROM ${issues} i
      WHERE i.id = ${issueId}::uuid
        AND i.company_id = ${run.companyId}::uuid
      FOR UPDATE SKIP LOCKED
    ),
    wake_lock AS MATERIALIZED (
      SELECT w.id, w.requested_by_actor_type
      FROM ${agentWakeupRequests} w
      WHERE EXISTS (SELECT 1 FROM issue_lock)
        AND w.id = ${run.wakeupRequestId}::uuid
        AND w.company_id = ${run.companyId}::uuid
        AND w.agent_id = ${run.agentId}::uuid
      FOR UPDATE SKIP LOCKED
    ),
    run_lock AS MATERIALIZED (
      SELECT
        hr.id,
        hr.status,
        hr.wakeup_request_id,
        hr.native_issue_id,
        hr.context_snapshot,
        hr.runner_profile_json
      FROM ${heartbeatRuns} hr
      WHERE EXISTS (SELECT 1 FROM wake_lock)
        AND hr.id = ${run.id}::uuid
        AND hr.company_id = ${run.companyId}::uuid
        AND hr.agent_id = ${run.agentId}::uuid
      FOR UPDATE SKIP LOCKED
    ),
    clear_eligible AS MATERIALIZED (
      SELECT
        r.id,
        (
          coalesce(r.runner_profile_json, '{}'::jsonb) ? ${CHAT_CONTROL_RECOVERY_ADMISSION_KEY}
          AND (r.runner_profile_json -> ${CHAT_CONTROL_RECOVERY_ADMISSION_KEY}) = ${expectedRequiredJson}::jsonb
        ) AS needs_profile_patch
      FROM run_lock r
      CROSS JOIN wake_lock w
      WHERE r.status = 'running'
        AND r.wakeup_request_id = ${run.wakeupRequestId}::uuid
        AND (r.native_issue_id IS NULL OR r.native_issue_id = ${issueId}::uuid)
        AND COALESCE(r.context_snapshot->>'issueId', r.context_snapshot->>'taskId') = ${issueId}
        AND w.requested_by_actor_type IS DISTINCT FROM 'system'
        AND NOT EXISTS (
          SELECT 1
          FROM ${chatActions} ca
          WHERE ca.company_id = ${run.companyId}::uuid
            AND ca.id = ${run.wakeupRequestId}::uuid
            AND ca.kind IN ('inbound_wakeup', 'failed_run_retry')
        )
        AND (
          (
            coalesce(r.runner_profile_json, '{}'::jsonb) ? ${CHAT_CONTROL_RECOVERY_ADMISSION_KEY}
            AND (
              (r.runner_profile_json -> ${CHAT_CONTROL_RECOVERY_ADMISSION_KEY}) = ${expectedRequiredJson}::jsonb
              OR (r.runner_profile_json -> ${CHAT_CONTROL_RECOVERY_ADMISSION_KEY}) = ${expectedAdmittedJson}::jsonb
            )
          )
          OR (
            ${allowHistoricalUnmarked}
            AND NOT (coalesce(r.runner_profile_json, '{}'::jsonb) ? ${CHAT_CONTROL_RECOVERY_ADMISSION_KEY})
          )
        )
    ),
    updated_run AS (
      UPDATE ${heartbeatRuns} hr
      SET
        runner_profile_json = coalesce(hr.runner_profile_json, '{}'::jsonb) || ${admittedPatchJson}::jsonb,
        updated_at = clock_timestamp()
      FROM clear_eligible ce
      WHERE hr.id = ce.id
        AND ce.needs_profile_patch
      RETURNING hr.id
    )
    SELECT (
      EXISTS (SELECT 1 FROM clear_eligible WHERE NOT needs_profile_patch)
      OR EXISTS (SELECT 1 FROM updated_run)
    ) AS cleared
  `);

  const row = Array.isArray(rawRows)
    ? rawRows[0]
    : (rawRows as { rows?: Array<{ cleared: boolean }> }).rows?.[0];
  return Boolean(row?.cleared);
}

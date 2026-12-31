import { sql, type SQL } from "drizzle-orm";
import { inUuidArray } from "../../database-id-filter.js";
import type { IdleMcpWakeProof } from "../../services/public-mcp/idle-wake-proof.js";
import { idleExternalAgentHistoryChecks } from "./idle-history-proof.js";

export function idleExternalAgentIncomingWorkQuery(reason: string, proof?: IdleMcpWakeProof): SQL | undefined {
  if (!proof) return;
  const check = idleExternalAgentHistoryChecks.find(check => check.reason === reason);
  if (!check) return;
  const grok = proof.grokBindings ?? [];
  if (reason === "grok_bot_routines" && grok.length) {
    return sql`SELECT 1 FROM grok_bot_routines r WHERE (
      ${inUuidArray(sql`r.binding_id`, grok.map(row => row.bindingId))}
      AND EXISTS (SELECT 1 FROM company_secrets s JOIN company_secret_versions v ON v.secret_id = s.id
        WHERE s.id = r.secret_id AND s.company_id = r.company_id AND s.deleted_at IS NULL AND s.status = 'active'
          AND s.provider = 'local_encrypted' AND s.latest_version = r.secret_version
          AND v.version = r.secret_version AND v.status = 'current' AND v.revoked_at IS NULL)
      AND EXISTS (SELECT 1 FROM grok_bot_dispatches d
        WHERE d.binding_id = r.binding_id AND d.binding_generation = r.binding_generation
          AND d.routine_id = r.id AND d.routine_revision = r.revision AND d.kind = 'verify'
          AND d.status = 'acknowledged' AND d.acknowledged_at <= r.verified_at)
      AND NOT EXISTS (SELECT 1 FROM heartbeat_runs h WHERE h.company_id = r.company_id AND h.agent_id = r.agent_id
        AND h.driver_kind = 'grok_bot_mcp' AND h.status IN ('cancelled', 'failed', 'timed_out', 'interrupted', 'succeeded')
        AND h.result_json->'workspaceRestoreRecovery'->>'schema' = 'paperclip.workspace-restore-recovery.v1')
      ) IS NOT TRUE`;
  }
  if (reason === "dot_agent_bindings") {
    const covered = [...proof.dotBindingIds, ...grok.map(binding => binding.bindingId)];
    if (covered.length) return sql`${sql.raw(check.query)} AND NOT ${inUuidArray(sql`b.id`, covered)}`;
  }
  if (reason === "dot_mailbox_items" && proof.dotBindingIds.length) {
    return sql`${sql.raw(check.query)} AND NOT (${inUuidArray(sql`m.binding_id`, proof.dotBindingIds)} AND m.assignment_id IS NULL
      AND m.kind = 'readiness_challenge' AND EXISTS (SELECT 1 FROM dot_agent_bindings binding
        WHERE binding.id = m.binding_id AND binding.company_id = m.company_id
          AND m.binding_generation > 0 AND m.binding_generation <= binding.generation
          AND binding.challenge_hash IS NULL AND binding.pairing_code_hash IS NULL))`;
  }
}

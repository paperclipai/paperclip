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
    return sql`${sql.raw(check.query)} WHERE NOT ${inUuidArray(sql`r.binding_id`, grok.map(row => row.bindingId))}`;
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

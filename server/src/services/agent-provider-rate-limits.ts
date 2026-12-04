import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentRuntimeState, agents } from "@paperclipai/db";
import {
  PROVIDER_LIMIT_ADMISSION_PROBE_KEY,
  PROVIDER_LIMIT_EVIDENCE_AFTER_KEY,
  PROVIDER_RATE_LIMITS_STATE_KEY,
  mergeProviderRateLimitSnapshots,
  providerRateLimitSnapshotFromNotice,
  readProviderLimitEvidenceAfter,
  readProviderRateLimits,
  type ProviderLimitAdmissionProbe,
} from "@paperclipai/shared";
import { publishLiveEvent } from "./live-events.js";

/**
 * Keep the latest provider rate-limit snapshot an agent's harness reported.
 * The snapshot is account data the harness observed while running this agent;
 * it lives in the agent's company-scoped runtime state and never drives
 * execution (the provider-limit wait reads typed run failures instead).
 *
 * Safe to repeat: replaying the same notice merges to the same snapshot.
 * Returns true when the stored snapshot changed.
 */
export async function recordAgentProviderRateLimits(
  db: Db,
  binding: { companyId: string; agentId: string },
  event: { eventType: string; payload: Record<string, unknown> },
): Promise<boolean> {
  const next = providerRateLimitSnapshotFromNotice(event.eventType, event.payload);
  if (!next) return false;
  const changed = await db.transaction(async (tx) => {
    const agent = await tx
      .select({ adapterType: agents.adapterType })
      .from(agents)
      .where(and(eq(agents.id, binding.agentId), eq(agents.companyId, binding.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!agent) return false;
    await tx
      .insert(agentRuntimeState)
      .values({ agentId: binding.agentId, companyId: binding.companyId, adapterType: agent.adapterType, stateJson: {} })
      .onConflictDoNothing({ target: agentRuntimeState.agentId });
    // Lock the row so concurrent runs merge in order instead of overwriting.
    const existing = await tx
      .select({ stateJson: agentRuntimeState.stateJson })
      .from(agentRuntimeState)
      .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!existing) return false;
    const stored = readProviderRateLimits(existing.stateJson);
    const merged = mergeProviderRateLimitSnapshots(stored, next);
    if (stored && JSON.stringify(stored) === JSON.stringify(merged)) return false;
    const patch = JSON.stringify({ [PROVIDER_RATE_LIMITS_STATE_KEY]: merged });
    await tx
      .update(agentRuntimeState)
      .set({ stateJson: sql`coalesce(${agentRuntimeState.stateJson}, '{}'::jsonb) || ${patch}::jsonb` })
      .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)));
    return true;
  });
  if (changed) {
    publishLiveEvent({
      companyId: binding.companyId,
      type: "agent.runtime_state.updated",
      payload: { agentId: binding.agentId },
    });
  }
  return changed;
}

/** Runtime state keys that describe the provider account, not the session. */
export function preservedAccountRuntimeState(stateJson: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const preserved: Record<string, unknown> = {};
  const snapshot = stateJson?.[PROVIDER_RATE_LIMITS_STATE_KEY];
  if (snapshot !== undefined) preserved[PROVIDER_RATE_LIMITS_STATE_KEY] = snapshot;
  const evidenceAfter = readProviderLimitEvidenceAfter(stateJson);
  if (evidenceAfter) preserved[PROVIDER_LIMIT_EVIDENCE_AFTER_KEY] = evidenceAfter;
  const probe = stateJson?.[PROVIDER_LIMIT_ADMISSION_PROBE_KEY];
  if (probe !== undefined) preserved[PROVIDER_LIMIT_ADMISSION_PROBE_KEY] = probe;
  return preserved;
}

/** State after a harness or visible account change: new cutoff, no stale rate-limit display. */
export function providerLimitAccountChangeState(observedAt: Date): Record<string, unknown> {
  return { [PROVIDER_LIMIT_EVIDENCE_AFTER_KEY]: observedAt.toISOString() };
}

/**
 * Records that provider-limit evidence before `observedAt` no longer applies and
 * drops the harness-reported rate-limit snapshot for this agent.
 */
async function ensureAgentRuntimeStateRow(
  db: Db,
  binding: { companyId: string; agentId: string; adapterType: string },
): Promise<void> {
  await db
    .insert(agentRuntimeState)
    .values({
      agentId: binding.agentId,
      companyId: binding.companyId,
      adapterType: binding.adapterType,
      stateJson: {},
    })
    .onConflictDoNothing({ target: agentRuntimeState.agentId });
}

export async function markAgentProviderLimitAccountChange(
  db: Db,
  binding: { companyId: string; agentId: string },
  observedAt: Date,
): Promise<void> {
  const agent = await db
    .select({ adapterType: agents.adapterType })
    .from(agents)
    .where(and(eq(agents.id, binding.agentId), eq(agents.companyId, binding.companyId)))
    .then((rows) => rows[0] ?? null);
  if (!agent) return;
  await ensureAgentRuntimeStateRow(db, { ...binding, adapterType: agent.adapterType });
  const patch = JSON.stringify(providerLimitAccountChangeState(observedAt));
  await db
    .update(agentRuntimeState)
    .set({
      stateJson: sql`(coalesce(${agentRuntimeState.stateJson}, '{}'::jsonb) - ${PROVIDER_RATE_LIMITS_STATE_KEY} - ${PROVIDER_LIMIT_ADMISSION_PROBE_KEY}) || ${patch}::jsonb`,
      updatedAt: observedAt,
    })
    .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)));
}

export async function readAgentProviderLimitEvidenceAfter(
  db: Db,
  binding: { companyId: string; agentId: string },
): Promise<{ at: Date; iso: string; stateJson: Record<string, unknown> | null } | null> {
  const [row] = await db
    .select({ stateJson: agentRuntimeState.stateJson })
    .from(agentRuntimeState)
    .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)))
    .limit(1);
  const iso = readProviderLimitEvidenceAfter(row?.stateJson);
  if (!iso) return null;
  return { at: new Date(iso), iso, stateJson: row?.stateJson ?? null };
}

/** Remembers a one-time live quota probe for the current provider-limit evidence epoch. */
export async function recordProviderLimitAdmissionProbe(
  db: Db,
  binding: { companyId: string; agentId: string },
  probe: ProviderLimitAdmissionProbe,
): Promise<void> {
  const agent = await db
    .select({ adapterType: agents.adapterType })
    .from(agents)
    .where(and(eq(agents.id, binding.agentId), eq(agents.companyId, binding.companyId)))
    .then((rows) => rows[0] ?? null);
  if (!agent) return;
  await ensureAgentRuntimeStateRow(db, { ...binding, adapterType: agent.adapterType });
  const patch = JSON.stringify({ [PROVIDER_LIMIT_ADMISSION_PROBE_KEY]: probe });
  await db
    .update(agentRuntimeState)
    .set({
      stateJson: sql`coalesce(${agentRuntimeState.stateJson}, '{}'::jsonb) || ${patch}::jsonb`,
      updatedAt: new Date(probe.checkedAt),
    })
    .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)));
}

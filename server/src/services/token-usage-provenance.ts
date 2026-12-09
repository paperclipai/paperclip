import { sql } from "drizzle-orm";
import { costEvents } from "@paperclipai/db";

const PER_RUN_MARKER = { version: "per-run/v1", completeness: "complete" } as const;

export function tokenAccountingProvenance(usage: unknown): typeof PER_RUN_MARKER | undefined {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const row = usage as Record<string, unknown>;
  return row.accountingVersion === "per-run/v1" && row.usageSource === "per_run"
    && row.usageCompleteness === "complete" && row.accountingReceiptReady === true
    ? PER_RUN_MARKER : undefined;
}

export function hasCompleteTokenAccounting(provenance: unknown): boolean {
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) return false;
  const marker = (provenance as Record<string, unknown>).tokenAccounting;
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
  const m = marker as Record<string, unknown>;
  return m.version === PER_RUN_MARKER.version && m.completeness === PER_RUN_MARKER.completeness;
}

export function preserveTokenAccounting(pricing: Record<string, unknown>, existing: unknown): Record<string, unknown> {
  return hasCompleteTokenAccounting(existing) ? { ...pricing, tokenAccounting: PER_RUN_MARKER } : { ...pricing };
}

export const completeTokenUsageEvent = sql<boolean>`coalesce(${costEvents.pricingProvenance}->'tokenAccounting'->>'version' = 'per-run/v1'
  and ${costEvents.pricingProvenance}->'tokenAccounting'->>'completeness' = 'complete', false)`;

export const usageKnown = sql<boolean>`coalesce(bool_and(${completeTokenUsageEvent}) filter (where ${costEvents.id} is not null), true)`;

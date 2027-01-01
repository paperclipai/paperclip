import { agentWakeupRequests as wakes } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { isCanonicalUuid } from "../../database-id-filter.js";

type WorkBinding = { companyId: string; agentId: string };

export function workRequestIdentity(id: string) {
  const lower = id.toLowerCase();
  return isCanonicalUuid(lower) ? lower : id;
}

export function externalWorkReceiptCondition(binding: WorkBinding, key: string) {
  const parts = key.split(":");
  return and(
    eq(wakes.companyId, binding.companyId),
    eq(wakes.agentId, binding.agentId),
    parts.length === 4 && isCanonicalUuid(parts[3]!.toLowerCase())
      ? and(
          sql`(${wakes.idempotencyKey} like 'muse-work:%' or ${wakes.idempotencyKey} like 'dot-work:%')`,
          sql`lower(${wakes.idempotencyKey}) = ${key.toLowerCase()}`,
        )
      : eq(wakes.idempotencyKey, key),
  );
}

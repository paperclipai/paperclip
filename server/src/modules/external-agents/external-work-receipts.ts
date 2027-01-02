import { agentWakeupRequests as wakes } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { isCanonicalUuid } from "../../database-id-filter.js";

type WorkBinding = Pick<typeof wakes.$inferSelect, "companyId" | "agentId">;

export function workRequestIdentity(id: string) {
  const lower = id.toLowerCase();
  return isCanonicalUuid(lower) ? lower : id;
}

export function externalWorkReceiptCondition(binding: WorkBinding, key: string) {
  const company = eq(wakes.companyId, binding.companyId);
  const parts = key.split(":");
  if (parts.length !== 4 || !isCanonicalUuid(parts[3]!.toLowerCase())) {
    return and(company, eq(wakes.agentId, binding.agentId), eq(wakes.idempotencyKey, key));
  }

  const agentFilterAfterWorkKeyLookup = sql`${wakes.agentId} is not distinct from ${binding.agentId}::uuid`;
  return and(
    company,
    agentFilterAfterWorkKeyLookup,
    sql`(${wakes.idempotencyKey} like 'muse-work:%' or ${wakes.idempotencyKey} like 'dot-work:%')`,
    sql`lower(${wakes.idempotencyKey}) = ${key.toLowerCase()}`,
  );
}

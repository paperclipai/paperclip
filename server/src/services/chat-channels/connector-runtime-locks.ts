import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import { agents } from "@paperclipai/db";
import type { DbOrTransaction } from "./runtime-types.js";

/**
 * Acquire the same ordered company-agent row locks that the
 * `paperclip_connector_runtime_*` AFTER trigger takes on `chat_endpoints`,
 * `chat_identity_links`, and `company_memberships` mutations. Calling this
 * before taking per-identity advisory locks (`chat-identity:...`) or
 * `company_memberships` locks keeps one acyclic lock order across activation,
 * link confirmation/revocation, membership updates, and agent-run authorization:
 * `agents (ORDER BY company_id, id) -> chat_endpoints -> advisory('chat-identity:...') -> chat_identity_links -> company_memberships`.
 */
export async function lockCompanyAgentsForConnectorMutation(
  tx: DbOrTransaction,
  companyId: string,
): Promise<void> {
  await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.companyId, companyId),
        notInArray(agents.status, ["pending_approval", "terminated"]),
      ),
    )
    .orderBy(asc(agents.id))
    .for("no key update");
}

export async function lockCompaniesAgentsForConnectorMutation(
  tx: DbOrTransaction,
  companyIds: Iterable<string>,
): Promise<void> {
  const uniqueIds = [...new Set(companyIds)].sort();
  if (uniqueIds.length === 0) return;
  await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        inArray(agents.companyId, uniqueIds),
        notInArray(agents.status, ["pending_approval", "terminated"]),
      ),
    )
    .orderBy(asc(agents.companyId), asc(agents.id))
    .for("no key update");
}

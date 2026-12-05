import { and, asc, eq, notInArray } from "drizzle-orm";
import { agents } from "@paperclipai/db";
import type { DbOrTransaction } from "./runtime-types.js";

/**
 * Acquire the same ordered company-agent row locks that the
 * `paperclip_connector_runtime_*` AFTER trigger takes on `chat_endpoints` and
 * `chat_identity_links` mutations. Calling this before taking per-identity
 * advisory locks (`chat-identity:...`) keeps one acyclic lock order across
 * activation, link confirmation, link revocation, and agent-run authorization:
 * `agents (ORDER BY id) -> chat_endpoints -> advisory('chat-identity:...') -> chat_identity_links -> company_memberships`.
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

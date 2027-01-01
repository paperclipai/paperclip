import { mcpEventSubscriptions } from "@paperclipai/db";
import { sql, type SQLWrapper } from "drizzle-orm";

export const DOT_SUBSCRIPTION_EXPIRED = "dot_subscription_expired";

export function dotSubscriptionScope(
  companyId: string | SQLWrapper,
  bindingId: string | SQLWrapper,
  grantId: string | SQLWrapper | null,
) {
  return sql`${mcpEventSubscriptions.companyId} = ${companyId}
    and ${mcpEventSubscriptions.bindingId} = ${bindingId}
    and ${mcpEventSubscriptions.grantId} = ${grantId}
    and ${mcpEventSubscriptions.name} = 'paperclip.dot.mailbox_updated'
    and ${mcpEventSubscriptions.stoppedAt} is null`;
}

export function dotSubscriptionExpiredConfiguration(companyId: string, agentId: string) {
  return { reason: DOT_SUBSCRIPTION_EXPIRED, companyId, agentId,
    actionUrl: `/agents/${agentId}/runtime`, fingerprint: `${DOT_SUBSCRIPTION_EXPIRED}:${agentId}` };
}

export function isDotSubscriptionExpiredConfiguration(
  value: unknown,
): value is Record<string, unknown> & { reason: typeof DOT_SUBSCRIPTION_EXPIRED } {
  return typeof value === "object" && value !== null && "reason" in value &&
    value.reason === DOT_SUBSCRIPTION_EXPIRED;
}

import { mcpEventSubscriptions } from "@paperclipai/db";
import { sql, type SQLWrapper } from "drizzle-orm";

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

import { agents, companies, dotAgentBindings, mcpEventSubscriptions } from "@paperclipai/db";
import { sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

const binding = alias(dotAgentBindings, "direct_dot_binding");

/** Dot wakes are verified by the subscription and a successful challenge on this binding. */
export function dotDirectReadySql(bindingId: string | SQLWrapper, grantId: string | SQLWrapper, generation?: number) {
  return sql`exists (
    select 1 from ${dotAgentBindings} as ${binding}
    join ${companies} on ${companies.id} = ${binding.companyId}
    join ${agents} on ${agents.id} = ${binding.agentId} and ${agents.companyId} = ${binding.companyId}
    join ${mcpEventSubscriptions} on ${mcpEventSubscriptions.companyId} = ${binding.companyId}
      and ${mcpEventSubscriptions.bindingId} = ${binding.id} and ${mcpEventSubscriptions.grantId} = ${binding.grantId}
    where ${binding.id} = ${bindingId} and ${binding.grantId} = ${grantId}
      ${generation === undefined ? sql.empty() : sql`and ${binding.generation} = ${generation}`}
      and ${binding.providerKind} = 'openai_dot' and ${binding.status} = 'ready'
      and ${binding.readyAt} is not null and ${binding.revokedAt} is null
      and ${companies.status} = 'active' and ${agents.lifecycleState} = 'ready'
      and ${agents.status} not in ('paused', 'terminated', 'pending_approval')
      and ${agents.adapterType} = 'paperclip_runner'
      and ${agents.adapterConfig}->>'provider' = 'openai_dot'
      and ${agents.adapterConfig}->>'dotBindingId' = ${binding.id}::text
      and ${mcpEventSubscriptions.name} = 'paperclip.dot.mailbox_updated'
      and ${mcpEventSubscriptions.stoppedAt} is null and ${mcpEventSubscriptions.expiresAt} > statement_timestamp()
  )`;
}

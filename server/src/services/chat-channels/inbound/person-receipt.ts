import { agentWakeupRequests, chatActions, chatDeliveries } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { githubAutomaticEvent } from "../github/automatic-event.js";

/** Whether a person wrote the inbound chat message behind an `agent_wakeup_requests` row; null when
 * the row is not an inbound message under a user or system actor. The actor alone cannot tell: a
 * guest's message is saved as system, and an automatic event as the linked member or sponsor. */
export const wakeupFromChatPerson = sql<boolean | null>`(
  select not coalesce(${githubAutomaticEvent}, false)
  from ${chatActions}
  left join ${chatDeliveries} on ${chatDeliveries.id} = ${chatActions.deliveryId}
    and ${chatDeliveries.companyId} = ${chatActions.companyId}
  where ${chatActions.id} = ${agentWakeupRequests.id}
    and ${chatActions.companyId} = ${agentWakeupRequests.companyId}
    and ${chatActions.kind} = 'inbound_wakeup'
    and ${agentWakeupRequests.requestedByActorType} in ('user', 'system')
)`;

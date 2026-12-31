import { and, asc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { issueComments, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { chatSessionSourceCondition } from "./current-chat-message.js";

/** Supply current card identities even when they were created outside the provider session. */
export async function getConversationConfirmationContext(input: {
  db: Db; companyId: string; issueId: string; agentId: string;
}) {
  const { db, companyId, issueId, agentId } = input;
  const limit = 12;
  const rows = await db.execute<{
    hasIssue: boolean;
    boundaryValid: boolean;
    id: string | null;
    kind: string | null;
    status: string | null;
    title: string | null;
    payload: unknown;
    effectiveResolverPolicy: string | null;
    addresseeAgentId: string | null;
    addresseeUserId: string | null;
  }>(sql`
    with matched_issue as materialized (
      select i.id, i.conversation_boundary_comment_id as boundary_id, i.conversation_session_generation,
        case
          when i.conversation_boundary_comment_id is null then true
          else exists (
            select 1 from ${issueComments} bc
            where bc.id = i.conversation_boundary_comment_id
              and bc.company_id = ${companyId}::uuid
              and bc.issue_id = ${issueId}::uuid
          )
        end as boundary_valid,
        (
          select bc.created_at from ${issueComments} bc
          where i.conversation_boundary_comment_id is not null
            and bc.id = i.conversation_boundary_comment_id
            and bc.company_id = ${companyId}::uuid
            and bc.issue_id = ${issueId}::uuid
        ) as boundary_created_at
      from ${issues} i
      where i.id = ${issueId}::uuid
        and i.company_id = ${companyId}::uuid
        and i.conversation_agent_id = ${agentId}::uuid
        and i.assignee_agent_id = ${agentId}::uuid
        and i.conversation_user_id is not null
    ),
    cards as (
      select
        iti.id,
        iti.kind,
        iti.status,
        iti.title,
        iti.payload,
        iti.effective_resolver_policy as "effectiveResolverPolicy",
        iti.addressee_agent_id as "addresseeAgentId",
        iti.addressee_user_id as "addresseeUserId"
      from matched_issue mi
      inner join ${issueThreadInteractions} iti
        on iti.company_id = ${companyId}::uuid
       and iti.issue_id = ${issueId}::uuid
       and iti.status = 'pending'
       and iti.kind in ('request_confirmation', 'request_checkbox_confirmation')
       and not (iti.payload ?| array['toolAction', 'secretProposal', 'connectionAuthorization'])
       and (mi.boundary_created_at is null or (iti.created_at > mi.boundary_created_at
         and ${chatSessionSourceCondition({
           companyId, issueId, agentId, generation: sql<number>`mi.conversation_session_generation`,
           boundaryAt: sql`mi.boundary_created_at`, runId: sql`iti.source_run_id`,
         })}))
      where mi.boundary_valid
      order by iti.created_at asc, iti.id asc
      limit ${limit + 1}
    )
    select
      true as "hasIssue",
      mi.boundary_valid as "boundaryValid",
      c.id,
      c.kind,
      c.status,
      c.title,
      c.payload,
      c."effectiveResolverPolicy",
      c."addresseeAgentId",
      c."addresseeUserId"
    from matched_issue mi
    left join cards c on true
  `);
  const list = Array.isArray(rows) ? rows : ((rows as { rows?: typeof rows }).rows ?? []);
  if (list.length === 0 || !list[0]?.hasIssue || !list[0]?.boundaryValid) return null;
  const cardRows = list.filter((row): row is typeof row & { id: string; kind: string; status: string } => row.id !== null);
  return {
    truncated: cardRows.length > limit,
    cards: cardRows.slice(0, limit).map(card => {
      const payload = (card.payload ?? {}) as Record<string, unknown>;
      const options = Array.isArray(payload.options) ? payload.options as Array<{ id: string; label: string }> : [];
      const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
      return {
        id: card.id,
        kind: card.kind as typeof issueThreadInteractions.$inferSelect["kind"],
        status: card.status as typeof issueThreadInteractions.$inferSelect["status"],
        title: card.title?.slice(0, 256) ?? null,
        prompt: prompt.slice(0, 2000), promptTruncated: prompt.length > 2000,
        resolverPolicy: card.effectiveResolverPolicy as typeof issueThreadInteractions.$inferSelect["effectiveResolverPolicy"],
        addresseeAgentId: card.addresseeAgentId, addresseeUserId: card.addresseeUserId,
        options: options.slice(0, 20).map(option => ({ id: option.id, label: option.label.slice(0, 256) })),
        optionsTruncated: options.length > 20,
      };
    }),
  };
}

export type ConversationConfirmationContext = Awaited<ReturnType<typeof getConversationConfirmationContext>>;

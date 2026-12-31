import { issueComments, issues } from "@paperclipai/db";
import { sql } from "drizzle-orm";

export const JS_TRIM_WHITESPACE_CHARS =
  " \t\n\r\f\v\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

export function currentChatMessageCondition(generation: number | typeof issues.conversationSessionGeneration) {
  return sql<boolean>`(
    btrim(${issueComments.body}, ${JS_TRIM_WHITESPACE_CHARS}) <> '/new'
    and exists (
      select 1 from ${issues} chat
      left join ${issueComments} boundary on boundary.id = chat.conversation_boundary_comment_id
        and boundary.company_id = chat.company_id and boundary.issue_id = chat.id
      where chat.company_id = ${issueComments.companyId} and chat.id = ${issueComments.issueId}
        and chat.conversation_session_generation = ${generation}
        and (${issueComments.conversationSessionGeneration} is null
          or ${issueComments.conversationSessionGeneration} = chat.conversation_session_generation)
        and (
          (chat.conversation_boundary_comment_id is null
            and (chat.conversation_session_generation = 0 or ${issueComments.conversationSessionGeneration} is not null))
          or (
            chat.conversation_session_generation > 0
            and boundary.conversation_session_generation = chat.conversation_session_generation
            and boundary.author_user_id = chat.conversation_user_id
            and coalesce(boundary.author_type, 'user') = 'user' and boundary.author_agent_id is null
            and boundary.created_by_run_id is null and boundary.derived_created_by_run_id is null
            and boundary.derived_author_agent_id is null and boundary.on_behalf_of_user_id is null
            and boundary.origin = 'comment' and boundary.deleted_at is null
            and coalesce(boundary.metadata->>'sourceChannel', '') = ''
            and btrim(boundary.body, ${JS_TRIM_WHITESPACE_CHARS}) = '/new'
            and (${issueComments.createdAt}, ${issueComments.id}) > (boundary.created_at, boundary.id)
          )
        )
    )
  )`;
}

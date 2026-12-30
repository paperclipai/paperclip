import { finishedIdleWake } from "../../idle-work-proof.js";

function jsonTextAsUuid(expr: string): string {
  return `(CASE WHEN octet_length(${expr}) = 36 AND ((${expr}) COLLATE "C") LIKE '________-____-____-____-____________' AND translate(lower(${expr}), '0123456789abcdef', '') = '----' THEN lower(${expr})::uuid ELSE NULL END)`;
}

function completedDiscordConnectorAction(a: string, issue: string): string {
  const principal = `EXISTS (SELECT 1 FROM chat_external_principals principal WHERE principal.id = ${a}.principal_id
    AND principal.company_id = ${a}.company_id AND principal.provider = 'discord')`;
  return `(${a}.kind = 'discord_private_source' AND ${a}.status = 'processed' AND ${a}.result IS NULL
      AND ${issue} AND ${principal} AND length(${a}.payload->>'channelId') > 0
      AND length(${a}.payload->>'requesterId') > 0
      AND ${a}.provider_action_id = 'discord-private:' || (${a}.payload->>'issueId') || ':'
        || (${a}.payload->>'channelId') || ':' || (${a}.payload->>'requesterId'))
    OR (${a}.kind = 'discord_tool_write'
      AND ${a}.status IN ('processed', 'failed')
      AND coalesce(${a}.result->>'retryable', 'false') <> 'true'
      AND jsonb_typeof(${a}.result) = 'object'
      AND ${a}.payload->>'name' IN (
        'discord_open_dm', 'discord_post_message', 'discord_update_message',
        'discord_upload_file', 'discord_add_reaction', 'discord_remove_reaction',
        'discord_pin_message', 'discord_delete_message', 'discord_unpin_message'
      )
      AND ${a}.payload->>'hash' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${a}.payload->'args') = 'object'
      AND length(${a}.payload->>'userId') > 0 AND length(${a}.payload->>'revision') > 0
      AND ${a}.provider_action_id = 'discord-tool:' || (${a}.payload->'binding'->>'issueId') || ':' || (${a}.payload->'args'->>'idempotencyKey')
      AND EXISTS (SELECT 1 FROM tool_invocations invocation JOIN heartbeat_runs run ON run.id = invocation.run_id
        AND run.company_id = invocation.company_id AND run.agent_id = invocation.agent_id
        WHERE invocation.id = ${jsonTextAsUuid(`${a}.payload->>'invocationId'`)} AND invocation.company_id = ${a}.company_id
          AND invocation.run_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'runId'`)}
          AND invocation.agent_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'agentId'`)}
          AND invocation.issue_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'issueId'`)}
          AND ${jsonTextAsUuid(`${a}.payload->'binding'->>'companyId'`)} = ${a}.company_id))`;
}

/** Command acceptance, board mirroring, and completed Discord connector receipts
 * are final history; a staged control publication or wakeup remains an
 * independent obligation and must settle before its receipt is quiet. */
export function completedDiscordAction(a: string): string {
  const issue = `EXISTS (SELECT 1 FROM issues issue WHERE issue.id = ${jsonTextAsUuid(`${a}.payload->>'issueId'`)}
    AND issue.company_id = ${a}.company_id AND (${a}.conversation_id IS NULL OR EXISTS (
      SELECT 1 FROM chat_conversations conversation WHERE conversation.id = ${a}.conversation_id
        AND conversation.company_id = issue.company_id AND conversation.issue_id = issue.id
        AND conversation.endpoint_id = ${a}.endpoint_id)))`;
  return `(${a}.kind = 'discord_connect' AND ${a}.status = 'processed'
    AND ${a}.conversation_id IS NULL
    AND ${a}.payload->>'version' = '1'
    AND ${a}.payload->'invocation'->>'schema' = 'paperclip.discord.native-command.v1'
    AND ${a}.payload->'invocation'->>'command' = 'connect'
    AND ${a}.payload->'invocation'->>'digest' ~ '^[a-f0-9]{64}$'
    AND ${a}.provider_action_id = 'discord-connect:' || (${a}.payload->'invocation'->>'interactionId')
    AND ${a}.result->>'kind' = 'discord_connect_recorded'
    AND EXISTS (SELECT 1 FROM chat_external_principals principal WHERE principal.id = ${a}.principal_id
      AND principal.company_id = ${a}.company_id AND principal.provider = 'discord'
      AND principal.external_id = ${a}.payload->'invocation'->>'actorExternalId'))
    OR (${a}.kind = 'discord_native_command' AND ${a}.status = 'processed'
    AND ${a}.payload->>'version' = '1' AND ${a}.payload->'invocation'->>'schema' = 'paperclip.discord.native-command.v1'
    AND ${a}.payload->'invocation'->>'command' IN ('status', 'new', 'close', 'stop')
    AND ${a}.payload->'invocation'->>'digest' ~ '^[a-f0-9]{64}$'
    AND ${a}.provider_action_id = 'discord-native-command:' || (${a}.payload->'invocation'->>'interactionId')
    AND ${a}.result->>'kind' = 'discord_native_command_recorded' AND length(${a}.result->>'content') > 0
    AND EXISTS (SELECT 1 FROM chat_external_principals principal WHERE principal.id = ${a}.principal_id
      AND principal.company_id = ${a}.company_id AND principal.provider = 'discord'
      AND principal.external_id = ${a}.payload->'invocation'->>'actorExternalId')
    AND ((${a}.conversation_id IS NULL AND ${a}.payload->'target' = 'null'::jsonb)
      OR EXISTS (SELECT 1 FROM chat_conversations conversation WHERE conversation.id = ${a}.conversation_id
        AND conversation.company_id = ${a}.company_id AND conversation.endpoint_id = ${a}.endpoint_id
        AND conversation.id::text = ${a}.payload->'target'->>'conversationId'
        AND conversation.issue_id::text = ${a}.payload->'target'->>'issueId'
        AND conversation.session_generation::text = ${a}.payload->'target'->>'sessionGeneration'))
    AND (${a}.result->'publicationId' = 'null'::jsonb OR EXISTS (
      SELECT 1 FROM chat_publications publication WHERE publication.id::text = ${a}.result->>'publicationId'
        AND publication.company_id = ${a}.company_id AND publication.endpoint_id = ${a}.endpoint_id
        AND publication.conversation_id = ${a}.conversation_id
        AND ((publication.state = 'published' AND publication.published_at IS NOT NULL)
          OR (publication.state IN ('failed', 'cancelled') AND publication.next_attempt_at IS NULL)))))
    OR (${completedDiscordConnectorAction(a, issue)})
    OR (${a}.kind = 'discord_board_message' AND ${issue} AND EXISTS (
      SELECT 1 FROM issue_comments comment JOIN chat_publications publication
        ON publication.comment_id = comment.id AND publication.company_id = comment.company_id
      WHERE comment.id = ${jsonTextAsUuid(`${a}.payload->>'commentId'`)} AND comment.company_id = ${a}.company_id
        AND comment.issue_id = ${jsonTextAsUuid(`${a}.payload->>'issueId'`)} AND comment.author_user_id = ${a}.payload->>'userId'
        AND publication.endpoint_id = ${a}.endpoint_id AND publication.conversation_id = ${a}.conversation_id
        AND ((publication.state = 'published' AND publication.published_at IS NOT NULL)
          OR (publication.state IN ('failed', 'cancelled') AND publication.next_attempt_at IS NULL)))
      AND ((${a}.status = 'cancelled' AND ${a}.result->>'code' = 'discord_board_work_not_authorized')
        OR (${a}.status = 'processed' AND (${a}.result IS NULL OR (${a}.result->>'resumeApplied' = 'true'
          AND EXISTS (SELECT 1 FROM agent_wakeup_requests wake WHERE wake.company_id = ${a}.company_id
            AND wake.idempotency_key = 'discord-board-comment:' || ${a}.id::text
            AND ${finishedIdleWake("wake")}))))))`;
}

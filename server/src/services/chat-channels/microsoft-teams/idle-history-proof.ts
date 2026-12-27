import { finishedIdleWake } from "../../idle-work-proof.js";

function jsonTextAsUuid(expr: string): string {
  return `(CASE WHEN octet_length(${expr}) = 36 AND ((${expr}) COLLATE "C") LIKE '________-____-____-____-____________' AND translate(lower(${expr}), '0123456789abcdef', '') = '----' THEN lower(${expr})::uuid ELSE NULL END)`;
}

function completedTeamsConnectorAction(a: string): string {
  const principal = `EXISTS (SELECT 1 FROM chat_external_principals principal WHERE principal.id = ${a}.principal_id
    AND principal.company_id = ${a}.company_id AND principal.provider = 'microsoft-teams')`;
  const issue = `EXISTS (SELECT 1 FROM issues issue WHERE issue.id = ${jsonTextAsUuid(`${a}.payload->>'issueId'`)}
    AND issue.company_id = ${a}.company_id AND (${a}.conversation_id IS NULL OR EXISTS (
      SELECT 1 FROM chat_conversations conversation WHERE conversation.id = ${a}.conversation_id
        AND conversation.company_id = issue.company_id AND conversation.issue_id = issue.id
        AND conversation.endpoint_id = ${a}.endpoint_id)))`;
  return `(${a}.kind = 'teams_private_source' AND ${a}.status = 'processed' AND ${a}.result IS NULL
      AND ${issue} AND ${principal} AND length(${a}.payload->>'conversationId') > 0
      AND length(${a}.payload->>'requesterId') > 0
      AND ${a}.provider_action_id = 'teams-private:' || (${a}.payload->>'issueId') || ':'
        || (${a}.payload->>'conversationId') || ':' || (${a}.payload->>'requesterId'))
    OR (${a}.kind = 'teams_tool_write'
      AND (
        (${a}.payload->>'name' <> 'teams_upload_file' AND ${a}.status IN ('processed', 'failed'))
        OR (${a}.payload->>'name' = 'teams_upload_file' AND (
          (${a}.status = 'processed' AND (${a}.result->>'consentPhase' = 'delivered' OR coalesce(${a}.result->>'operatorConfirmed', 'false') = 'true'))
          OR ${a}.status = 'failed'
          OR (${a}.status = 'awaiting_consent' AND ${a}.result->>'consentPhase' = 'awaiting_consent' AND ${a}.result->>'consentAttemptId' IS NULL)
        ))
      )
      AND coalesce(${a}.result->>'retryable', 'false') <> 'true'
      AND jsonb_typeof(${a}.result) = 'object'
      AND ${a}.payload->>'name' IN ('teams_open_dm', 'teams_post_message', 'teams_update_message', 'teams_upload_file', 'teams_delete_message')
      AND ${a}.payload->>'hash' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${a}.payload->'args') = 'object'
      AND length(${a}.payload->>'userId') > 0 AND length(${a}.payload->>'revision') > 0
      AND ${a}.provider_action_id = 'teams-tool:' || (${a}.payload->'binding'->>'issueId') || ':' || (${a}.payload->'args'->>'idempotencyKey')
      AND EXISTS (SELECT 1 FROM tool_invocations invocation JOIN heartbeat_runs run ON run.id = invocation.run_id
        AND run.company_id = invocation.company_id AND run.agent_id = invocation.agent_id
        WHERE invocation.id = ${jsonTextAsUuid(`${a}.payload->>'invocationId'`)} AND invocation.company_id = ${a}.company_id
          AND invocation.run_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'runId'`)}
          AND invocation.agent_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'agentId'`)}
          AND invocation.issue_id = ${jsonTextAsUuid(`${a}.payload->'binding'->>'issueId'`)}
          AND ${jsonTextAsUuid(`${a}.payload->'binding'->>'companyId'`)} = ${a}.company_id))`;
}

/** Teams keeps immutable provider-effect and recipient-intent receipts after
 * delivery. Only the exact closed transfer/publication retires that authority. */
export function completedTeamsAction(a: string): string {
  const uuidField = (field: string) =>
    `CASE WHEN (${a}.payload->>'${field}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (${a}.payload->>'${field}')::uuid END`;
  const issue = `EXISTS (SELECT 1 FROM issues issue WHERE issue.id = ${uuidField("issueId")}
    AND issue.company_id = ${a}.company_id AND (${a}.conversation_id IS NULL OR EXISTS (
      SELECT 1 FROM chat_conversations conversation WHERE conversation.id = ${a}.conversation_id
        AND conversation.company_id = issue.company_id AND conversation.issue_id = issue.id
        AND conversation.endpoint_id = ${a}.endpoint_id)))`;
  return `(${a}.kind = 'teams_connect' AND ${a}.status = 'processed'
      AND ${a}.payload->>'version' = '1'
      AND ${a}.result->>'code' = 'teams_identity_discovered'
      AND length(${a}.payload->>'threadId') > 0
      AND EXISTS (SELECT 1 FROM chat_external_principals principal
        WHERE principal.id = ${a}.principal_id
          AND principal.company_id = ${a}.company_id
          AND principal.provider = 'microsoft-teams'
          AND principal.external_id = ${a}.payload->>'externalId'))
    OR (${a}.status = 'processed' AND ${a}.kind IN ('teams_file_effect_intent', 'teams_file_consent', 'teams_board_file_intent')
      AND EXISTS (SELECT 1 FROM chat_teams_file_transfers transfer JOIN chat_publications publication
        ON publication.id = transfer.publication_id AND publication.company_id = transfer.company_id
        WHERE transfer.company_id = ${a}.company_id AND transfer.endpoint_id = ${a}.endpoint_id
          AND transfer.conversation_id = ${a}.conversation_id
          AND publication.id = ${uuidField("publicationId")}
          AND publication.endpoint_id = ${a}.endpoint_id AND publication.conversation_id = ${a}.conversation_id
          AND transfer.phase IN ('delivered', 'declined', 'expired', 'cancelled')
          AND transfer.attempt_id IS NULL AND transfer.attempt_expires_at IS NULL
          AND ((publication.state = 'published' AND publication.published_at IS NOT NULL)
            OR (publication.state IN ('failed', 'cancelled') AND publication.next_attempt_at IS NULL))
          AND CASE WHEN ${a}.kind = 'teams_file_effect_intent' THEN
            ${a}.payload->>'schema' = 'paperclip.teams.file-effect-intent.v1'
            AND ${a}.payload->>'transferId' = transfer.id::text
            AND ${a}.provider_action_id = 'teams-file-effect:' || (${a}.payload->>'attemptId')
            AND ${a}.payload->>'stage' IN ('consent', 'upload', 'file_info')
          WHEN ${a}.kind = 'teams_file_consent' THEN
            ${a}.payload->>'schema' = 'paperclip.teams.consent-receipt.v1'
            AND ${a}.payload->>'transferId' = transfer.id::text
            AND ${a}.payload->>'receiptDigest' = transfer.response_digest
            AND ${a}.payload->>'action' IN ('accept', 'decline')
            AND ${a}.principal_id IS NOT DISTINCT FROM transfer.principal_id
          ELSE ${a}.payload->>'schema' = 'paperclip.teams.board-file-intent.v1'
            AND ${a}.provider_action_id = 'teams_board_file_intent:' || publication.id::text
            AND ${a}.payload->>'issueId' = transfer.issue_id::text
            AND ${a}.payload->>'attachmentId' = transfer.attachment_id::text
            AND ${a}.payload->>'commentId' = publication.comment_id::text
            AND ${a}.payload->>'sourceScopeSha256' ~ '^[a-f0-9]{64}$'
            AND ${a}.payload->>'recipientBindingSha256' ~ '^[a-f0-9]{64}$'
            AND ${a}.payload->>'byteIdentitySha256' ~ '^[a-f0-9]{64}$'
            AND ${a}.payload->>'commentBodySha256' ~ '^[a-f0-9]{64}$' END))
    OR (${a}.kind = 'teams_board_message' AND ${issue} AND EXISTS (
      SELECT 1 FROM issue_comments comment JOIN chat_publications publication
        ON publication.comment_id = comment.id AND publication.company_id = comment.company_id
      WHERE comment.id = ${uuidField("commentId")} AND comment.company_id = ${a}.company_id
        AND comment.issue_id = ${uuidField("issueId")} AND comment.author_user_id = ${a}.payload->>'userId'
        AND publication.endpoint_id = ${a}.endpoint_id AND publication.conversation_id = ${a}.conversation_id
        AND ((publication.state = 'published' AND publication.published_at IS NOT NULL)
          OR (publication.state IN ('failed', 'cancelled') AND publication.next_attempt_at IS NULL)))
      AND ((${a}.status = 'cancelled' AND ${a}.result->>'code' = 'teams_board_work_not_authorized')
        OR (${a}.status = 'processed' AND (${a}.result IS NULL OR (${a}.result->>'resumeApplied' = 'true'
          AND EXISTS (SELECT 1 FROM agent_wakeup_requests wake WHERE wake.company_id = ${a}.company_id
            AND wake.idempotency_key = 'teams-board-comment:' || ${a}.id::text
            AND ${finishedIdleWake("wake")}))))))
    OR (${completedTeamsConnectorAction(a)})`;
}

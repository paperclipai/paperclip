-- paperclip:migration-compat online_compatible: The previous release resolves connection_oauth secrets for connection and system consumers; the backfill updates only connection OAuth token rows through their primary keys.
UPDATE "company_secrets" AS secret
SET "system_purpose" = 'connection_oauth'
WHERE secret.scope = 'company'
  AND secret.system_purpose IS NULL
  AND (
    EXISTS (
      SELECT 1 FROM "connection_grants" AS grant_row, jsonb_array_elements(grant_row.credential_secret_refs) AS ref
      WHERE grant_row.company_id = secret.company_id
        AND ref->>'secretId' = secret.id::text
        AND ref->>'configPath' IN ('oauth.access_token', 'oauth.refresh_token')
    )
    OR EXISTS (
      SELECT 1 FROM "tool_connections" AS connection, jsonb_array_elements(connection.credential_secret_refs) AS ref
      WHERE connection.company_id = secret.company_id
        AND ref->>'secretId' = secret.id::text
        AND ref->>'configPath' IN ('oauth.access_token', 'oauth.refresh_token')
    )
  );

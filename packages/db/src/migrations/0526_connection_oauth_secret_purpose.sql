-- paperclip:migration-compat online_compatible: The previous release resolves connection_oauth secrets for connection and system consumers; the backfill updates only connection OAuth token rows through their primary keys.
WITH token_refs AS (
  SELECT grant_row.company_id, CASE WHEN ref->>'secretId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (ref->>'secretId')::uuid END AS secret_id
  FROM "connection_grants" AS grant_row,
    jsonb_array_elements(CASE WHEN jsonb_typeof(grant_row.credential_secret_refs) = 'array'
      THEN grant_row.credential_secret_refs ELSE '[]'::jsonb END) AS ref
  WHERE ref->>'configPath' IN ('oauth.access_token', 'oauth.refresh_token')
  UNION
  SELECT connection.company_id, CASE WHEN ref->>'secretId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (ref->>'secretId')::uuid END AS secret_id
  FROM "tool_connections" AS connection,
    jsonb_array_elements(CASE WHEN jsonb_typeof(connection.credential_secret_refs) = 'array'
      THEN connection.credential_secret_refs ELSE '[]'::jsonb END) AS ref
  WHERE ref->>'configPath' IN ('oauth.access_token', 'oauth.refresh_token')
)
UPDATE "company_secrets" AS secret
SET "system_purpose" = 'connection_oauth'
FROM token_refs
WHERE secret.id = token_refs.secret_id
  AND secret.company_id = token_refs.company_id
  AND secret.scope = 'company'
  AND secret.system_purpose IS NULL;

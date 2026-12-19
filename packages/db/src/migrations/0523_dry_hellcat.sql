ALTER TABLE "mcp_oauth_client_mirror_state" ADD COLUMN IF NOT EXISTS "dot_device_cutover" jsonb;

-- paperclip:migration-compat online_compatible: The column is additive with a constant default, so no row is rewritten and the previous release keeps inserting without it.
ALTER TABLE "chat_task_handoffs" ADD COLUMN IF NOT EXISTS "origin" text DEFAULT 'created' NOT NULL;

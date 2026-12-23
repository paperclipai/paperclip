-- paperclip:migration-compat online_compatible: Creates a partial index concurrently to keep mailbox writes available.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "dot_mailbox_assignment_cursor_idx" ON "dot_mailbox_items" USING btree ("assignment_id","id") WHERE "assignment_id" is not null;

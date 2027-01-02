CREATE INDEX CONCURRENTLY IF NOT EXISTS "muse_mailbox_offer_idx" ON "muse_mailbox_items" USING btree ("assignment_id","id") WHERE "muse_mailbox_items"."kind" = 'assignment';

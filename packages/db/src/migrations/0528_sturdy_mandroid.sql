ALTER TABLE "chat_voice_phone_lines" ADD COLUMN "caller_allowlist_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_voice_phone_lines" ADD COLUMN "allowed_caller_numbers" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_voice_phone_lines" ADD COLUMN "configured_by_user_id" text;--> statement-breakpoint
ALTER TABLE "chat_voice_phone_lines" ADD COLUMN "configured_by_authority" text;
-- paperclip:migration-compat online_compatible: the previous release writes only the four original reactions, which the wider check still accepts, and it ignores the three added columns, which are nullable or have a constant default; NOT VALID avoids a table scan
ALTER TABLE "document_annotation_comment_reactions" DROP CONSTRAINT "document_annotation_comment_reactions_reaction_chk";--> statement-breakpoint
ALTER TABLE "document_annotation_threads" ADD COLUMN "kind" text DEFAULT 'comment' NOT NULL;--> statement-breakpoint
ALTER TABLE "document_annotation_threads" ADD COLUMN "suggestion" jsonb;--> statement-breakpoint
ALTER TABLE "document_annotation_threads" ADD COLUMN "suggestion_outcome" text;--> statement-breakpoint
ALTER TABLE "document_annotation_comment_reactions" ADD CONSTRAINT "document_annotation_comment_reactions_reaction_chk" CHECK ("document_annotation_comment_reactions"."reaction" in ('done', 'check', 'thumbs_up', 'question', 'plus', 'heart', 'tada', 'eyes', 'smile', 'rocket')) NOT VALID;

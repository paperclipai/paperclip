-- paperclip:migration-compat online_compatible: It only deletes the 👀 reactions that an earlier release stored for agents without a run. The table is small, no column changes, and the previous release reads and writes reactions as before.
DELETE FROM "issue_comment_reactions" WHERE "emoji" = '👀' AND "agent_id" IS NOT NULL AND "created_by_run_id" IS NULL;

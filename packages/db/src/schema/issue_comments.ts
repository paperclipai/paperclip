import type {
  IssueCommentAuthorType,
  IssueCommentDerivedAuthorSource,
  IssueCommentMetadata,
  IssueCommentPresentation,
  SchemaBlock,
  SourceTrustMetadata,
} from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, index, jsonb, unique, integer, boolean } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { agents } from "./agents.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { authUsers } from "./auth.js";

export const issueComments = pgTable(
  "issue_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    authorAgentId: uuid("author_agent_id").references(() => agents.id),
    authorUserId: text("author_user_id"),
    onBehalfOfUserId: text("on_behalf_of_user_id").references(() => authUsers.id, { onDelete: "set null" }),
    authorType: text("author_type").$type<IssueCommentAuthorType>(),
    createdByRunId: uuid("created_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    // Persisted result of best-effort agent-attribution derivation for comments
    // authored by a non-human sentinel (e.g. `local-board`). Populated once by a
    // backfill migration and lazily on read so the load path stops re-scanning
    // run logs.
    derivedAuthorAgentId: uuid("derived_author_agent_id").references(() => agents.id, { onDelete: "set null" }),
    derivedCreatedByRunId: uuid("derived_created_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    derivedAuthorSource: text("derived_author_source").$type<IssueCommentDerivedAuthorSource>(),
    clientRequestId: text("client_request_id"),
    conversationSessionGeneration: integer("conversation_session_generation"),
    origin: text("origin").$type<"comment" | "fast_response">().notNull().default("comment"),
    fastResponseRequestId: uuid("fast_response_request_id"),
    body: text("body").notNull(),
    presentation: jsonb("presentation").$type<IssueCommentPresentation | null>(),
    metadata: jsonb("metadata").$type<IssueCommentMetadata | null>(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedByType: text("deleted_by_type").$type<"agent" | "user">(),
    deletedByAgentId: uuid("deleted_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    deletedByUserId: text("deleted_by_user_id"),
    deletedByRunId: uuid("deleted_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    // Set when a person undid their last message: on that message and on the
    // replies it produced. The rows are also tombstoned (deletedAt), so every
    // reader already skips them; this marks why, and until when, so the runs of
    // that turn stay out of the chat and out of the agent's next session.
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    // On an undone message that joined a run already in progress: that run. Only
    // what the run did after the message is part of the undone turn.
    undoneRunId: uuid("undone_run_id"),
    actorProfile: text("actor_profile"),
    kvLabels: jsonb("kv_labels").$type<Record<string, string>>().notNull().default({}),
    schemaBlocks: jsonb("schema_blocks").$type<SchemaBlock[]>().notNull().default([]),
    noSync: boolean("no_sync").notNull().default(false),
    sourceTrust: jsonb("source_trust").$type<SourceTrustMetadata | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    clientRequestUq: unique("issue_comments_client_request_uq").on(table.issueId, table.authorUserId, table.clientRequestId),
    agentClientRequestUq: unique("issue_comments_agent_client_request_uq").on(table.issueId, table.authorAgentId, table.clientRequestId),
    companyIdUq: unique("issue_comments_company_id_uq").on(table.companyId, table.id),
    issueIdx: index("issue_comments_issue_idx").on(table.issueId),
    reviewResponseReceiptIdx: index("issue_comments_review_response_receipt_idx").on(
      table.createdByRunId, table.companyId, table.issueId, table.authorAgentId,
    ).where(sql`${table.authorType} = 'agent' AND ${table.metadata}->>'authorizationReason' = 'allow_chat_run_presentation'`),
    companyIdx: index("issue_comments_company_idx").on(table.companyId),
    companyCreatedAtIdx: index("issue_comments_company_created_at_idx")
      .on(table.companyId, table.createdAt)
      .concurrently(),
    companyIssueCreatedAtIdx: index("issue_comments_company_issue_created_at_idx").on(
      table.companyId,
      table.issueId,
      table.createdAt,
    ),
    companyAuthorIssueCreatedAtIdx: index("issue_comments_company_author_issue_created_at_idx").on(
      table.companyId,
      table.authorUserId,
      table.issueId,
      table.createdAt,
    ),
    companyDirectHumanAuthorIdx: index("issue_comments_company_direct_human_author_idx")
      .on(table.companyId, table.authorUserId, table.issueId, table.id)
      .where(
        sql`${table.authorUserId} IS NOT NULL AND ${table.authorAgentId} IS NULL AND ${table.derivedAuthorAgentId} IS NULL AND ${table.createdByRunId} IS NULL AND COALESCE(${table.authorType}, 'user') = 'user' AND (${table.metadata} IS NULL OR COALESCE(${table.metadata}->>'sourceChannel', '') = '')`,
      )
      .concurrently(),
    companyAgentAuthorIdx: index("issue_comments_company_agent_author_idx")
      .on(table.companyId, table.authorAgentId, table.issueId)
      .where(sql`${table.authorAgentId} IS NOT NULL`)
      .concurrently(),
    companyIssueHumanAuthorIdx: index("issue_comments_company_issue_human_author_idx")
      .on(table.companyId, table.issueId, table.createdAt, table.authorUserId)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.authorUserId} IS NOT NULL AND ${table.authorAgentId} IS NULL AND ${table.derivedAuthorAgentId} IS NULL`,
      )
      .concurrently(),
    companyIssueUserMentionIdx: index("issue_comments_company_issue_user_mention_idx")
      .on(table.companyId, table.issueId, table.createdAt)
      .where(sql`${table.deletedAt} IS NULL AND POSITION('](user://' IN ${table.body}) > 0`)
      .concurrently(),
    undoneIssueIdx: index("issue_comments_undone_issue_idx")
      .on(table.issueId, table.createdAt)
      .where(sql`${table.undoneAt} IS NOT NULL`)
      .concurrently(),
    bodySearchIdx: index("issue_comments_body_search_idx").using("gin", table.body.op("gin_trgm_ops")),
  }),
);

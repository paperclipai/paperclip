import type { BoardEventType, SchemaBlock } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { inSupportSessionScope } from "../work-origin.js";
import { agents } from "./agents.js";
import { channels } from "./channels.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

export const boardEvents = pgTable(
  "board_events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    eventType: text("event_type").$type<BoardEventType>().notNull(),
    channelId: uuid("channel_id").references(() => channels.id, {
      onDelete: "set null",
    }),
    channelPath: text("channel_path"),
    issueId: uuid("issue_id").references(() => issues.id, {
      onDelete: "set null",
    }),
    identifier: text("identifier"),
    actorType: text("actor_type")
      .$type<"user" | "agent" | "system">()
      .notNull()
      .default("system"),
    actorId: text("actor_id"),
    actorName: text("actor_name"),
    actorProfile: text("actor_profile"),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    companySeqIdx: index("board_events_company_seq_idx").on(
      table.companyId,
      table.seq,
    ),
    companyChannelSeqIdx: index("board_events_company_channel_seq_idx").on(
      table.companyId,
      table.channelPath,
      table.seq,
    ),
    companyIssueSeqIdx: index("board_events_company_issue_seq_idx").on(
      table.companyId,
      table.issueId,
      table.seq,
    ),
  }),
);

export const scheduledBoardPosts = pgTable(
  "scheduled_board_posts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    target: text("target").notNull(),
    channelId: uuid("channel_id").references(() => channels.id, {
      onDelete: "cascade",
    }),
    issueId: uuid("issue_id").references(() => issues.id, {
      onDelete: "cascade",
    }),
    message: text("message").notNull(),
    postOnly: boolean("post_only").notNull().default(false),
    kvLabels: jsonb("kv_labels")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    schemaBlocks: jsonb("schema_blocks").$type<SchemaBlock[]>().notNull().default([]),
    intervalMs: bigint("interval_ms", { mode: "number" }),
    untilAt: timestamp("until_at", { withTimezone: true }),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
    /** Scheduled from a Paperclip support session, so every post it makes is support work. */
    supportSession: boolean("support_session").notNull().default(false).$defaultFn(inSupportSessionScope),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    runCount: integer("run_count").notNull().default(0),
    status: text("status")
      .$type<"scheduled" | "cancelled" | "completed">()
      .notNull()
      .default("scheduled"),
    authorUserId: text("author_user_id"),
    authorAgentId: uuid("author_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    authorProfile: text("author_profile"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    statusCheck: check(
      "scheduled_board_posts_status_check",
      sql`${table.status} in ('scheduled', 'cancelled', 'completed')`,
    ),
    dueIdx: index("scheduled_board_posts_due_idx")
      .on(table.nextRunAt)
      .where(sql`${table.status} = 'scheduled'`),
    companyIdx: index("scheduled_board_posts_company_idx").on(
      table.companyId,
      table.status,
      table.nextRunAt,
    ),
  }),
);

export const issueBatchIdempotencyKeys = pgTable(
  "issue_batch_idempotency_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    responsePayload: jsonb("response_payload")
      .$type<Record<string, unknown>>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    companyKeyUq: uniqueIndex(
      "issue_batch_idempotency_keys_company_key_uq",
    ).on(table.companyId, table.idempotencyKey),
  }),
);

import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/**
 * A channel groups long-lived threads about one subject, for people and agents.
 * Each thread's conversation lives on one channel-scoped issue: the thread's first
 * post and every reply are issue comments, so agents read it like any other task.
 */
export const channels = pgTable("channels", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  /** When on, any agent in the company can be @mentioned into a thread and reply there. */
  agentsCanReply: boolean("agents_can_reply").notNull().default(true),
  isPrivate: boolean("is_private").notNull().default(false),
  createdByUserId: text("created_by_user_id"),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  companyNameUq: uniqueIndex("channels_company_name_uq").on(table.companyId, table.name),
}));

/** People who joined a channel. New threads notify its members. */
export const channelMembers = pgTable("channel_members", {
  channelId: uuid("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.channelId, table.userId] }),
  companyUserIdx: index("channel_members_company_user_idx").on(table.companyId, table.userId),
}));

/**
 * A thread in a channel, backed by one hidden channel-scoped issue. Agents only speak when
 * someone @mentions them; the turn columns pass the issue between them one reply at a time.
 */
export const channelThreads = pgTable("channel_threads", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  channelId: uuid("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
  issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  createdByUserId: text("created_by_user_id"),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
  /** Agents still waiting for their turn to reply, in order. */
  turnQueue: jsonb("turn_queue").$type<string[]>().notNull().default([]),
  activeAgentId: uuid("active_agent_id").references(() => agents.id, { onDelete: "set null" }),
  activeRunId: uuid("active_run_id"),
  activeSince: timestamp("active_since", { withTimezone: true }),
  /** Consecutive agent replies since the last person's message (loop guard). */
  agentTurnsSinceHuman: integer("agent_turns_since_human").notNull().default(0),
  cursorCommentId: uuid("cursor_comment_id"),
  cursorCommentAt: timestamp("cursor_comment_at", { withTimezone: true }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  issueUq: uniqueIndex("channel_threads_issue_uq").on(table.issueId),
  channelActivityIdx: index("channel_threads_channel_activity_idx").on(table.channelId, table.lastActivityAt),
  companyActivityIdx: index("channel_threads_company_activity_idx").on(table.companyId, table.lastActivityAt),
}));

/** One person's read position and preferences on a thread. */
export const channelThreadStates = pgTable("channel_thread_states", {
  threadId: uuid("thread_id").notNull().references(() => channelThreads.id, { onDelete: "cascade" }),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  lastReadAt: timestamp("last_read_at", { withTimezone: true }),
  saved: boolean("saved").notNull().default(false),
  muted: boolean("muted").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.threadId, table.userId] }),
  companyUserIdx: index("channel_thread_states_company_user_idx").on(table.companyId, table.userId),
}));

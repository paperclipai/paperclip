import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/**
 * A multi-agent chat room. Its conversation lives on one channel-scoped issue:
 * every message is an issue comment, so people and agents read the same thread.
 * The room engine passes the issue between member agents one turn at a time,
 * which keeps the single-assignee and checkout rules intact.
 */
export const agentRooms = pgTable("agent_rooms", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  topic: text("topic"),
  /** Replies to messages that address nobody. Null falls back to the first member. */
  leadAgentId: uuid("lead_agent_id").references(() => agents.id, { onDelete: "set null" }),
  createdByUserId: text("created_by_user_id"),
  /** Member agents still waiting for their turn, in order. */
  turnQueue: jsonb("turn_queue").$type<string[]>().notNull().default([]),
  /** The member whose turn it is, and the run it was woken with. */
  activeAgentId: uuid("active_agent_id").references(() => agents.id, { onDelete: "set null" }),
  activeRunId: uuid("active_run_id"),
  activeSince: timestamp("active_since", { withTimezone: true }),
  /** Consecutive agent replies since the last person's message (loop guard). */
  agentTurnsSinceHuman: integer("agent_turns_since_human").notNull().default(0),
  /** The last comment the engine has read: comments are processed once, in order. */
  cursorCommentId: uuid("cursor_comment_id"),
  cursorCommentAt: timestamp("cursor_comment_at", { withTimezone: true }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  issueUq: uniqueIndex("agent_rooms_issue_uq").on(table.issueId),
  companyUpdatedIdx: index("agent_rooms_company_updated_idx").on(table.companyId, table.updatedAt),
}));

export const agentRoomMembers = pgTable("agent_room_members", {
  roomId: uuid("room_id").notNull().references(() => agentRooms.id, { onDelete: "cascade" }),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
  position: integer("position").notNull().default(0),
  addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.roomId, table.agentId] }),
  companyAgentIdx: index("agent_room_members_company_agent_idx").on(table.companyId, table.agentId),
}));

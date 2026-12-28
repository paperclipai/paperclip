import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { chatShares } from "./chat_shares.js";
import { companies } from "./companies.js";

/**
 * A conversation between two people in one company. The server stores the
 * pair in one fixed order (see `directChatPair`), so two people have exactly
 * one conversation however it is opened. It is not a task: no agent, run or project can reach it.
 */
export const directChats = pgTable(
  "direct_chats",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userLowId: text("user_low_id").notNull(),
    userHighId: text("user_high_id").notNull(),
    userLowLastReadAt: timestamp("user_low_last_read_at", { withTimezone: true }),
    userHighLastReadAt: timestamp("user_high_last_read_at", { withTimezone: true }),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pairUq: uniqueIndex("direct_chats_pair_uq").on(table.companyId, table.userLowId, table.userHighId),
    lowListIdx: index("direct_chats_low_list_idx").on(table.companyId, table.userLowId, table.lastMessageAt),
    highListIdx: index("direct_chats_high_list_idx").on(table.companyId, table.userHighId, table.lastMessageAt),
  }),
);

export const directChatMessages = pgTable(
  "direct_chat_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => directChats.id, { onDelete: "cascade" }),
    authorUserId: text("author_user_id").notNull(),
    body: text("body"),
    chatShareId: uuid("chat_share_id").references(() => chatShares.id, { onDelete: "cascade" }),
    clientRequestId: text("client_request_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    contentCheck: check("direct_chat_messages_content_check", sql`${table.body} is not null or ${table.chatShareId} is not null`),
    chatCreatedIdx: index("direct_chat_messages_chat_created_idx").on(table.chatId, table.createdAt),
    shareIdx: index("direct_chat_messages_share_idx").on(table.chatShareId),
    clientRequestUq: uniqueIndex("direct_chat_messages_client_request_uq")
      .on(table.chatId, table.authorUserId, table.clientRequestId)
      .where(sql`${table.clientRequestId} is not null`),
  }),
);

import type { ChatShareItemSnapshot, ChatShareItemType, ChatShareRecipientType } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

export const chatShares = pgTable(
  "chat_shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    note: text("note"),
    createdByUserId: text("created_by_user_id").notNull(),
    /** Names the request that made the share, so a repeat of it makes no second share. */
    clientRequestId: text("client_request_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    creatorRequestUq: uniqueIndex("chat_shares_creator_request_uq")
      .on(table.companyId, table.createdByUserId, table.clientRequestId)
      .where(sql`${table.clientRequestId} is not null`),
    companyIssueIdx: index("chat_shares_company_issue_idx").on(table.companyId, table.issueId),
    companyCreatorIdx: index("chat_shares_company_creator_idx").on(table.companyId, table.createdByUserId, table.createdAt),
  }),
);

export const chatShareItems = pgTable(
  "chat_share_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    shareId: uuid("share_id")
      .notNull()
      .references(() => chatShares.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    itemType: text("item_type").$type<ChatShareItemType>().notNull(),
    sourceId: uuid("source_id").notNull(),
    snapshot: jsonb("snapshot").$type<ChatShareItemSnapshot>().notNull(),
  },
  (table) => ({
    itemTypeCheck: check("chat_share_items_item_type_check", sql`${table.itemType} in ('comment', 'document', 'work_product', 'attachment')`),
    sharePositionUq: uniqueIndex("chat_share_items_share_position_uq").on(table.shareId, table.position),
  }),
);

export const chatShareRecipients = pgTable(
  "chat_share_recipients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    shareId: uuid("share_id")
      .notNull()
      .references(() => chatShares.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").$type<ChatShareRecipientType>().notNull(),
    subjectId: text("subject_id").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check("chat_share_recipients_subject_type_check", sql`${table.subjectType} in ('user', 'agent')`),
    shareSubjectUq: uniqueIndex("chat_share_recipients_share_subject_uq").on(table.shareId, table.subjectType, table.subjectId),
    subjectInboxIdx: index("chat_share_recipients_subject_inbox_idx").on(table.companyId, table.subjectType, table.subjectId, table.createdAt),
  }),
);

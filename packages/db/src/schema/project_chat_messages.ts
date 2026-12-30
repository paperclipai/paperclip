import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { projects } from "./projects.js";

export const projectChatMessages = pgTable("project_chat_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  authorUserId: text("author_user_id").notNull(),
  clientRequestId: text("client_request_id").notNull(),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => ({
  requestIdx: uniqueIndex("project_chat_messages_request_idx").on(table.projectId, table.authorUserId, table.clientRequestId),
  timelineIdx: index("project_chat_messages_timeline_idx").on(table.projectId, table.createdAt, table.id),
}));

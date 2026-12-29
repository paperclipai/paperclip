import type { ChatUpdateLevel } from "@paperclipai/shared";
import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

export const chatUpdatePreferences = pgTable("chat_update_preferences", {
  conversationId: uuid("conversation_id").primaryKey().references(() => issues.id, { onDelete: "cascade" }),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  level: text("level").$type<ChatUpdateLevel>().notNull().default("results"),
  note: text("note"),
  updatedByType: text("updated_by_type").$type<"user" | "agent">().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

export const pluginAvailabilityNotifications = pgTable("plugin_availability_notifications", {
  issueId: uuid("issue_id").primaryKey().references(() => issues.id, { onDelete: "cascade" }),
  deliveryKey: uuid("delivery_key").notNull(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  pluginName: text("plugin_name").notNull(),
  email: text("email").notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
}, table => ({
  pending: index("plugin_availability_notifications_company_sent_idx").on(table.companyId, table.sentAt),
}));

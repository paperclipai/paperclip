import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { documents } from "./documents.js";

export const wikiPages = pgTable("wiki_pages", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  documentId: uuid("document_id").notNull().unique().references(() => documents.id, { onDelete: "cascade" }),
  parentPageId: uuid("parent_page_id"),
  slug: text("slug").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  section: text("section").$type<"company" | "agent_notes">().notNull().default("company"),
  keeperAgentId: uuid("keeper_agent_id").references(() => agents.id, { onDelete: "set null" }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("wiki_pages_company_slug_uq").on(table.companyId, table.slug),
  unique("wiki_pages_company_section_id_uq").on(table.companyId, table.section, table.id),
  foreignKey({
    name: "wiki_pages_parent_fk",
    columns: [table.companyId, table.section, table.parentPageId],
    foreignColumns: [table.companyId, table.section, table.id],
  }),
  check("wiki_pages_section_check", sql`${table.section} in ('company', 'agent_notes')`),
  index("wiki_pages_tree_idx").on(table.companyId, table.section, table.parentPageId, table.sortOrder)
    .where(sql`${table.archivedAt} is null`),
]);

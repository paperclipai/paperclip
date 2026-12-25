import { sql } from "drizzle-orm";
import {
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

export const companySchemas = pgTable(
  "company_schemas",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    version: integer("version").notNull(),
    description: text("description"),
    jsonSchema: jsonb("json_schema")
      .$type<Record<string, unknown>>()
      .notNull(),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdByProfile: text("created_by_profile"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    versionCheck: check(
      "company_schemas_version_check",
      sql`${table.version} >= 1`,
    ),
    companyNameVersionUq: uniqueIndex(
      "company_schemas_company_name_version_uq",
    ).on(table.companyId, table.name, table.version),
  }),
);

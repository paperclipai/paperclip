import type { EnvironmentAccessSubjectType } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { environments } from "./environments.js";

export const environmentAccessMembers = pgTable(
  "environment_access_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    environmentId: uuid("environment_id").notNull().references(() => environments.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").$type<EnvironmentAccessSubjectType>().notNull(),
    subjectId: text("subject_id").notNull(),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check(
      "environment_access_members_subject_type_check",
      sql`${table.subjectType} in ('user', 'agent', 'team')`,
    ),
    environmentSubjectUq: uniqueIndex("environment_access_members_env_subject_uq").on(
      table.companyId,
      table.environmentId,
      table.subjectType,
      table.subjectId,
    ),
    subjectLookupIdx: index("environment_access_members_subject_lookup_idx").on(
      table.companyId,
      table.subjectType,
      table.subjectId,
      table.environmentId,
    ),
  }),
);

export type EnvironmentAccessMemberRow = typeof environmentAccessMembers.$inferSelect;
export type NewEnvironmentAccessMemberRow = typeof environmentAccessMembers.$inferInsert;

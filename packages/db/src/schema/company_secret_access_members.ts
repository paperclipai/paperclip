import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

/** Explicit authorization membership for restricted (private) secrets across people, agents, and teams. */
export const companySecretAccessMembers = pgTable(
  "company_secret_access_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    secretId: uuid("secret_id").notNull().references(() => companySecrets.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    accessLevel: text("access_level").notNull().default("use"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check(
      "company_secret_access_members_subject_type_check",
      sql`${table.subjectType} in ('user', 'agent', 'team')`,
    ),
    accessLevelCheck: check(
      "company_secret_access_members_access_level_check",
      sql`${table.accessLevel} in ('use', 'manage') and (${table.subjectType} <> 'agent' or ${table.accessLevel} = 'use')`,
    ),
    secretSubjectUq: uniqueIndex("company_secret_access_members_secret_subject_uq").on(
      table.secretId,
      table.subjectType,
      table.subjectId,
    ),
    subjectLookupIdx: index("company_secret_access_members_subject_lookup_idx").on(
      table.companyId,
      table.subjectType,
      table.subjectId,
      table.secretId,
    ),
  }),
);

export type CompanySecretAccessMemberRow = typeof companySecretAccessMembers.$inferSelect;
export type NewCompanySecretAccessMemberRow = typeof companySecretAccessMembers.$inferInsert;

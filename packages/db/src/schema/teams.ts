import type {
  TeamDefaultResourceVisibility,
  TeamMemberRole,
  TeamMemberSubjectType,
} from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export const teams = pgTable(
  "teams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    icon: text("icon"),
    color: text("color"),
    defaultResourceVisibility: text("default_resource_visibility")
      .$type<TeamDefaultResourceVisibility>()
      .notNull()
      .default("team_private"),
    createdByUserId: text("created_by_user_id"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    defaultResourceVisibilityCheck: check(
      "teams_default_resource_visibility_check",
      sql`${table.defaultResourceVisibility} in ('company_open', 'team_private')`,
    ),
    companySlugActiveUq: uniqueIndex("teams_company_slug_active_uq")
      .on(table.companyId, table.slug)
      .where(sql`${table.archivedAt} is null`),
    companyIdx: index("teams_company_idx").on(table.companyId),
  }),
);

export const teamMembers = pgTable(
  "team_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    subjectType: text("subject_type")
      .$type<TeamMemberSubjectType>()
      .notNull(),
    subjectId: text("subject_id").notNull(),
    role: text("role")
      .$type<TeamMemberRole>()
      .notNull()
      .default("member"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check(
      "team_members_subject_type_check",
      sql`${table.subjectType} in ('user', 'agent')`,
    ),
    roleCheck: check(
      "team_members_role_check",
      sql`${table.role} in ('lead', 'member')`,
    ),
    teamSubjectUq: uniqueIndex("team_members_team_subject_uq").on(
      table.teamId,
      table.subjectType,
      table.subjectId,
    ),
    subjectLookupIdx: index("team_members_subject_lookup_idx").on(
      table.companyId,
      table.subjectType,
      table.subjectId,
      table.teamId,
    ),
  }),
);

export type TeamRow = typeof teams.$inferSelect;
export type NewTeamRow = typeof teams.$inferInsert;
export type TeamMemberRow = typeof teamMembers.$inferSelect;
export type NewTeamMemberRow = typeof teamMembers.$inferInsert;

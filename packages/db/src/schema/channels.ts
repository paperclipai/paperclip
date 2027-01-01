import type { ChannelQueueConfig, ChannelVisibility } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { projects } from "./projects.js";
import { teams } from "./teams.js";

export const channels = pgTable(
  "channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    description: text("description"),
    visibility: text("visibility")
      .$type<ChannelVisibility>()
      .notNull()
      .default("open"),
    ownerTeamId: uuid("owner_team_id").references(() => teams.id, {
      onDelete: "set null",
    }),
    defaultProjectId: uuid("default_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    queueConfig: jsonb("queue_config")
      .$type<ChannelQueueConfig>()
      .notNull()
      .default({}),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdByUserId: text("created_by_user_id"),
    createdByProfile: text("created_by_profile"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    visibilityCheck: check(
      "channels_visibility_check",
      sql`${table.visibility} in ('open', 'private')`,
    ),
    pathCheck: check(
      "channels_path_check",
      sql`${table.path} ~ '^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$'`,
    ),
    companyPathUq: uniqueIndex("channels_company_path_uq").on(
      table.companyId,
      table.path,
    ),
    companyActivityIdx: index("channels_company_activity_idx").on(
      table.companyId,
      table.lastActivityAt,
    ),
    companyOwnerTeamIdx: index("channels_company_owner_team_idx")
      .on(table.companyId, table.ownerTeamId)
      .concurrently(),
  }),
);

export const channelAccessMembers = pgTable(
  "channel_access_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check(
      "channel_access_members_subject_type_check",
      sql`${table.subjectType} in ('user', 'agent', 'team')`,
    ),
    channelSubjectUq: uniqueIndex("channel_access_members_channel_subject_uq").on(
      table.channelId,
      table.subjectType,
      table.subjectId,
    ),
    subjectLookupIdx: index("channel_access_members_subject_lookup_idx").on(
      table.companyId,
      table.subjectType,
      table.subjectId,
      table.channelId,
    ),
  }),
);

import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  RoutineTemplateDefaultPolicies,
  RoutineTemplateSchedule,
  RoutineTemplateSetupField,
} from "@paperclipai/shared";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

export const companyRoutineTemplates = pgTable(
  "company_routine_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    tagline: text("tagline").notNull(),
    category: text("category").notNull().default("chief-of-staff"),
    icon: text("icon").notNull().default("repeat"),
    tags: text("tags").array().notNull().default([]),
    recommendedRole: text("recommended_role"),
    defaultSchedule: jsonb("default_schedule").$type<RoutineTemplateSchedule>().notNull(),
    defaultCadenceLabel: text("default_cadence_label").notNull(),
    estimatedReadMinutes: integer("estimated_read_minutes").notNull().default(1),
    setupFieldsCount: integer("setup_fields_count").notNull().default(0),
    instructions: text("instructions").notNull(),
    requiredConnections: text("required_connections").array().notNull().default([]),
    optionalConnections: text("optional_connections").array().notNull().default([]),
    recommendedSkills: text("recommended_skills").array().notNull().default([]),
    setupFields: jsonb("setup_fields").$type<RoutineTemplateSetupField[]>().notNull().default([]),
    defaultPolicies: jsonb("default_policies").$type<RoutineTemplateDefaultPolicies>().notNull(),
    contentHash: text("content_hash").notNull(),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companySlugUq: uniqueIndex("company_routine_templates_company_slug_uq").on(table.companyId, table.slug),
    companyKeyUq: uniqueIndex("company_routine_templates_company_key_uq").on(table.companyId, table.key),
    companyCreatedIdx: index("company_routine_templates_company_created_idx").on(table.companyId, table.createdAt),
  }),
);

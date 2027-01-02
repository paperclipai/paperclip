import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, date, index, jsonb, check, uniqueIndex } from "drizzle-orm/pg-core";
import type { AgentEnvConfig } from "@paperclipai/shared";
import { companies } from "./companies.js";
import { goals } from "./goals.js";
import { agents } from "./agents.js";
import { environments } from "./environments.js";
import { connectionGrants } from "./tool_access.js";
import { teams } from "./teams.js";

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    goalId: uuid("goal_id").references(() => goals.id),
    name: text("name").notNull(),
    description: text("description"),
    visibility: text("visibility").notNull().default("open"),
    ownerTeamId: uuid("owner_team_id").references(() => teams.id, { onDelete: "set null" }),
    privacyOwnerUserId: text("privacy_owner_user_id"),
    personalOwnerUserId: text("personal_owner_user_id"),
    status: text("status").notNull().default("backlog"),
    leadAgentId: uuid("lead_agent_id").references(() => agents.id),
    legacyEnvironmentId: uuid("environment_id").references(() => environments.id, { onDelete: "set null" }),
    // PAP-749 task 1d: the project's decision owner. A card on this project's
    // work that names no person goes to this user's "For you" list before the
    // company's default decision owner. Placement only; it grants no authority.
    decisionOwnerUserId: text("decision_owner_user_id"),
    targetDate: date("target_date"),
    color: text("color"),
    icon: text("icon"),
    env: jsonb("env").$type<AgentEnvConfig>(),
    gitAuthorizationGrantId: uuid("git_authorization_grant_id").references(() => connectionGrants.id, { onDelete: "set null" }),
    gitAuthorizedByUserId: text("git_authorized_by_user_id"),
    pauseReason: text("pause_reason"),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    executionWorkspacePolicy: jsonb("execution_workspace_policy").$type<Record<string, unknown>>(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    deletionClaimToken: text("deletion_claim_token"),
    deletionClaimExpiresAt: timestamp("deletion_claim_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdUq: uniqueIndex("projects_company_id_uq").on(table.companyId, table.id),
    companyIdx: index("projects_company_idx").on(table.companyId),
    companyOwnerTeamIdx: index("projects_company_owner_team_idx")
      .on(table.companyId, table.ownerTeamId)
      .concurrently(),
    visibilityCheck: check("projects_visibility_check", sql`${table.visibility} in ('open', 'private')`),
    personalOwnerUq: uniqueIndex("projects_company_personal_owner_uq")
      .on(table.companyId, table.personalOwnerUserId)
      .where(sql`${table.personalOwnerUserId} is not null`),
  }),
);

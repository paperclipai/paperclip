import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { connectionGrantDelegations, toolConnectionInstalls, toolConnections } from "./tool_access.js";

export const agentGroups = pgTable(
  "agent_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("agent_groups_company_name_uq").on(table.companyId, table.name),
  ],
);

export const agentGroupMembers = pgTable(
  "agent_group_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    groupId: uuid("group_id").notNull().references(() => agentGroups.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("agent_group_members_group_agent_uq").on(table.groupId, table.agentId),
    index("agent_group_members_company_agent_idx").on(table.companyId, table.agentId),
  ],
);

export const agentGroupConnections = pgTable(
  "agent_group_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    groupId: uuid("group_id").notNull().references(() => agentGroups.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").notNull().references(() => toolConnections.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("agent_group_connections_group_connection_uq").on(table.groupId, table.connectionId),
    index("agent_group_connections_company_connection_idx").on(table.companyId, table.connectionId),
  ],
);

export const agentGroupConnectionAccess = pgTable(
  "agent_group_connection_access",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").notNull().references(() => toolConnections.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    installId: uuid("install_id").references(() => toolConnectionInstalls.id, { onDelete: "cascade" }),
    delegationId: uuid("delegation_id").references(() => connectionGrantDelegations.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("agent_group_connection_access_one_target_check", sql`num_nonnulls(${table.installId}, ${table.delegationId}) = 1`),
    uniqueIndex("agent_group_connection_access_install_uq").on(table.installId),
    uniqueIndex("agent_group_connection_access_delegation_uq").on(table.delegationId),
    index("agent_group_connection_access_connection_agent_idx").on(table.connectionId, table.agentId),
    index("agent_group_connection_access_company_idx").on(table.companyId),
  ],
);

import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

/** Explicit authorization membership for private agents (people, agents, and teams). */
export const agentAccessMembers = pgTable(
  "agent_access_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check(
      "agent_access_members_subject_type_check",
      sql`${table.subjectType} in ('user', 'agent', 'team')`,
    ),
    agentSubjectUq: uniqueIndex("agent_access_members_agent_subject_uq").on(
      table.agentId,
      table.subjectType,
      table.subjectId,
    ),
    subjectLookupIdx: index("agent_access_members_subject_lookup_idx").on(
      table.companyId,
      table.subjectType,
      table.subjectId,
      table.agentId,
    ),
  }),
);

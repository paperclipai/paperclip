import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { routines } from "./routines.js";

/** Explicit authorization membership for private routines (people, agents, and teams). */
export const routineAccessMembers = pgTable(
  "routine_access_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    routineId: uuid("routine_id").notNull().references(() => routines.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check(
      "routine_access_members_subject_type_check",
      sql`${table.subjectType} in ('user', 'agent', 'team')`,
    ),
    routineSubjectUq: uniqueIndex("routine_access_members_routine_subject_uq").on(
      table.routineId,
      table.subjectType,
      table.subjectId,
    ),
    subjectLookupIdx: index("routine_access_members_subject_lookup_idx").on(
      table.companyId,
      table.subjectType,
      table.subjectId,
      table.routineId,
    ),
  }),
);

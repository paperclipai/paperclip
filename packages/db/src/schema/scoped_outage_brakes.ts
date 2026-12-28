import { sql } from "drizzle-orm";
import { boolean, index, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

export const scopedOutageBrakes = pgTable("scoped_outage_brakes", {
  companyId: text("company_id").notNull(),
  agentId: text("agent_id").notNull(),
  opened: boolean("opened").notNull().default(true),
  nextProbeAt: timestamp("next_probe_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  probeToken: text("probe_token"),
  probeRunId: text("probe_run_id"),
  boundRunId: text("bound_run_id"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  wakeAt: timestamp("wake_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.companyId, table.agentId] }),
  index("scoped_outage_brakes_wake_idx").on(table.wakeAt, table.companyId, table.agentId)
    .where(sql`${table.wakeAt} is not null`),
  index("scoped_outage_brakes_company_wake_idx").on(table.companyId, table.wakeAt, table.agentId)
    .where(sql`${table.wakeAt} is not null`),
]);

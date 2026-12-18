import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

export const providerAdmissionLanes = pgTable(
  "provider_admission_lanes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    laneKey: text("lane_key").notNull(),
    selectorJson: jsonb("selector_json").$type<{
      adapterType: string;
      envName?: string;
      envValue?: string;
    }>(),
    enabled: boolean("enabled").notNull().default(true),
    reserveBasisPoints: integer("reserve_basis_points").notNull().default(1_000),
    reservationBasisPoints: integer("reservation_basis_points").notNull().default(100),
    snapshotMaxAgeSeconds: integer("snapshot_max_age_seconds").notNull().default(3_600),
    windowId: text("window_id"),
    providerUsedBasisPoints: integer("provider_used_basis_points"),
    observedAt: timestamp("observed_at", { withTimezone: true }),
    resetAt: timestamp("reset_at", { withTimezone: true }),
    nextAdmissibleAt: timestamp("next_admissible_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    laneKeyUq: uniqueIndex("provider_admission_lanes_lane_key_uq").on(table.laneKey),
    enabledDeadlineIdx: index("provider_admission_lanes_enabled_deadline_idx").on(
      table.enabled,
      table.nextAdmissibleAt,
    ),
  }),
);

export const providerAdmissionBindings = pgTable(
  "provider_admission_bindings",
  {
    agentId: uuid("agent_id")
      .primaryKey()
      .references(() => agents.id, { onDelete: "cascade" }),
    laneId: uuid("lane_id")
      .notNull()
      .references(() => providerAdmissionLanes.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    laneIdx: index("provider_admission_bindings_lane_idx").on(table.laneId),
  }),
);

export const providerAdmissionReservations = pgTable(
  "provider_admission_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    laneId: uuid("lane_id")
      .notNull()
      .references(() => providerAdmissionLanes.id, { onDelete: "cascade" }),
    runId: uuid("run_id")
      .notNull()
      .references(() => heartbeatRuns.id, { onDelete: "cascade" }),
    windowId: text("window_id").notNull(),
    amountBasisPoints: integer("amount_basis_points").notNull(),
    status: text("status").notNull().default("reserved"),
    reservedAt: timestamp("reserved_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    runUq: uniqueIndex("provider_admission_reservations_run_uq").on(table.runId),
    activeLaneWindowIdx: index("provider_admission_reservations_active_lane_window_idx")
      .on(table.laneId, table.windowId, table.status)
      .where(sql`${table.status} in ('reserved', 'completed')`),
  }),
);

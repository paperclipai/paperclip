import { bigint, bigserial, index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * One row per server process boot. A live process renews its lease on the
 * database clock; a newer boot fences an older one only after its lease has
 * expired, and a fenced or lease-less process stops. Stamps name the boot id,
 * so a record owned by a replaced container is proven gone without sharing a
 * host or PID space with it.
 *
 * During a deploy overlap the newer boot records when it began starting runs,
 * and the older boot leaves new run starts to it (run-start-handover.ts).
 */
export const controllerInstances = pgTable(
  "controller_instances",
  {
    bootId: text("boot_id").primaryKey(),
    epoch: bigserial("epoch", { mode: "number" }).notNull(),
    processSpace: text("process_space").notNull(),
    pid: integer("pid").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    renewedAt: timestamp("renewed_at", { withTimezone: true }).notNull().defaultNow(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }).notNull(),
    fencedAt: timestamp("fenced_at", { withTimezone: true }),
    fencedByEpoch: bigint("fenced_by_epoch", { mode: "number" }),
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
    /** When this boot began starting queued runs; null until then, and on rows written by older releases. */
    dispatchingAt: timestamp("dispatching_at", { withTimezone: true }),
    /** While in the future, an older boot that is still serving leaves new run starts to this boot. */
    dispatchLeaseExpiresAt: timestamp("dispatch_lease_expires_at", { withTimezone: true }),
    /** Validated internal peer IPC origin (e.g. http://127.0.0.1:4101 or http://worker-2.railway.internal:4101). */
    internalUrl: text("internal_url"),
    /** Runtime process role for multi-process topologies ('all' | 'web' | 'worker'). */
    processRole: text("process_role").$type<"all" | "web" | "worker">(),
    /** Optional deployment/cluster cohort identifier for peer grouping. */
    cohortId: text("cohort_id"),
  },
  (table) => ({
    epochIdx: uniqueIndex("controller_instances_epoch_idx").on(table.epoch),
    liveIdx: index("controller_instances_lease_idx").on(table.leaseExpiresAt),
  }),
);

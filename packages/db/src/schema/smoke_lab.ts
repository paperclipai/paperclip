import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

// Retained in src/schema/ so Drizzle's migration snapshot parity check stays in
// sync with 0166_smoke_lab_results.sql without issuing a destructive DROP TABLE
// migration. Not re-exported from src/schema/index.ts after Smoke Lab moved out
// of core.
type SmokeRunTrigger = "manual" | "routine" | "ci";
type SmokeRunStatus = "running" | "passed" | "failed" | "cancelled";
type SmokeRunStepPath = "P1" | "P2" | "P3" | "P4" | "P5" | "P6" | "P7";
type SmokeRunStepStatus = "pass" | "fail" | "skipped";

export const smokeRuns = pgTable(
  "smoke_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    trigger: text("trigger").$type<SmokeRunTrigger>().notNull(),
    status: text("status").$type<SmokeRunStatus>().notNull().default("running"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    summary: jsonb("summary").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("smoke_runs_company_started_idx").on(table.companyId, table.startedAt),
    index("smoke_runs_company_status_idx").on(table.companyId, table.status),
  ],
);

export const smokeRunSteps = pgTable(
  "smoke_run_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull().references(() => smokeRuns.id, { onDelete: "cascade" }),
    path: text("path").$type<SmokeRunStepPath>().notNull(),
    scenarioStep: text("scenario_step").notNull(),
    status: text("status").$type<SmokeRunStepStatus>().notNull(),
    detail: text("detail"),
    screenshotArtifactRef: jsonb("screenshot_artifact_ref").$type<Record<string, unknown>>(),
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("smoke_run_steps_company_run_idx").on(table.companyId, table.runId),
    index("smoke_run_steps_company_path_idx").on(table.companyId, table.path),
  ],
);

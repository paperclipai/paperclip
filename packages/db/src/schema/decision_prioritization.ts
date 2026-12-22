import {
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Per-user learned textual priority profile for /decisions.
 * Distilled once per day from the user's recent behavioral signals by a small
 * text LLM (with a deterministic SQL digest fallback) and fed into Jev.
 */
export const userDecisionProfiles = pgTable(
  "user_decision_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    profileText: text("profile_text").notNull(),
    profileSource: text("profile_source").notNull().default("fallback"),
    profileVersion: integer("profile_version").notNull().default(1),
    sourceActionCount: integer("source_action_count").notNull().default(0),
    distilledAt: timestamp("distilled_at", { withTimezone: true }).notNull().defaultNow(),
    resetAt: timestamp("reset_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyUserUq: uniqueIndex("user_decision_profiles_company_user_uq").on(
      table.companyId,
      table.userId,
    ),
    companyDistilledIdx: index("user_decision_profiles_company_distilled_idx").on(
      table.companyId,
      table.distilledAt,
    ),
  }),
);

/**
 * Cached per-user Decision Model (Jev) priority score for a specific card
 * fingerprint. Enqueued on feed read / card arrival and processed asynchronously
 * by the sleep-aware background worker.
 */
export const userAttentionScores = pgTable(
  "user_attention_scores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    sourceKind: text("source_kind").notNull(),
    sourceId: text("source_id").notNull(),
    changeFingerprint: text("change_fingerprint").notNull(),
    status: text("status").notNull().default("pending"),
    priorityScore: doublePrecision("priority_score"),
    quickUnblockProb: doublePrecision("quick_unblock_prob"),
    profileVersion: integer("profile_version").notNull().default(0),
    decisionInvocationId: uuid("decision_invocation_id"),
    cardSnapshot: jsonb("card_snapshot").$type<Record<string, unknown>>(),
    issueId: uuid("issue_id"),
    projectId: uuid("project_id"),
    errorCode: text("error_code"),
    retryAfter: timestamp("retry_after", { withTimezone: true }),
    scoredAt: timestamp("scored_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    cardKeyUq: uniqueIndex("user_attention_scores_card_key_uq").on(
      table.companyId,
      table.userId,
      table.sourceKind,
      table.sourceId,
      table.changeFingerprint,
    ),
    pendingPickupIdx: index("user_attention_scores_pending_pickup_idx").on(
      table.status,
      table.retryAfter,
      table.createdAt,
    ),
    companyUserIdx: index("user_attention_scores_company_user_idx").on(
      table.companyId,
      table.userId,
    ),
  }),
);

/**
 * Lightweight append-only behavioral log of a user's /decisions actions
 * (claim, archive, snooze, transfer, resolve, decide_by_today) used by the
 * daily profile distillation loop.
 */
export const userDecisionBehaviorEvents = pgTable(
  "user_decision_behavior_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    sourceKind: text("source_kind").notNull(),
    sourceId: text("source_id").notNull(),
    action: text("action").notNull(),
    cardType: text("card_type").notNull(),
    title: text("title").notNull(),
    projectName: text("project_name"),
    requesterLabel: text("requester_label"),
    skippedAboveCount: integer("skipped_above_count").notNull().default(0),
    latencySeconds: integer("latency_seconds"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyUserCreatedIdx: index("user_decision_behavior_events_company_user_created_idx").on(
      table.companyId,
      table.userId,
      table.createdAt,
    ),
  }),
);

/**
 * Append-only history of per-user profile mining (distillation) runs so users
 * can inspect how their learned /decisions guidance evolved over time.
 */
export const userDecisionProfileRuns = pgTable(
  "user_decision_profile_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    profileVersion: integer("profile_version").notNull(),
    trigger: text("trigger").notNull().default("scheduled"),
    status: text("status").notNull().default("succeeded"),
    source: text("source").notNull().default("fallback"),
    previousProfileText: text("previous_profile_text"),
    profileText: text("profile_text"),
    actionCount: integer("action_count").notNull().default(0),
    decisionInvocationId: uuid("decision_invocation_id"),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyUserCreatedIdx: index("user_decision_profile_runs_company_user_created_idx").on(
      table.companyId,
      table.userId,
      table.createdAt,
    ),
  }),
);

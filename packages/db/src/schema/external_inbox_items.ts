import { pgTable, uuid, text, timestamp, jsonb, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Items pulled into the inbox from outside Paperclip: Gmail threads, Linear
 * issues, calendar invites and so on. Each row belongs to one board user, the
 * owner of the connected account; agents never act on these rows. The one
 * thing agents may do is read the company's Texts ("sms") rows, through the
 * read-only GET /companies/:companyId/phone-activity (and its alias /texts).
 */
export const externalInboxItems = pgTable(
  "external_inbox_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    userId: text("user_id").notNull(),
    source: text("source").$type<"gmail" | "linear" | "calendar" | "slack" | "agentmail" | "sms">().notNull(),
    account: text("account").notNull(),
    externalId: text("external_id").notNull(),
    threadId: text("thread_id"),
    title: text("title"),
    sender: text("sender"),
    snippet: text("snippet"),
    url: text("url"),
    /** open: waiting in the inbox. done: handled. context: phone activity kept for agents, never in the inbox. */
    status: text("status").$type<"open" | "done" | "context">().notNull().default("open"),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
    doneAt: timestamp("done_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyUserStatusIdx: index("external_inbox_items_company_user_status_idx").on(
      table.companyId,
      table.userId,
      table.status,
    ),
    sourceExternalUnique: uniqueIndex("external_inbox_items_source_external_idx").on(
      table.companyId,
      table.source,
      table.account,
      table.externalId,
    ),
  }),
);

/** One row per connected account: whether it syncs, and how the last sync went. */
export const externalInboxSources = pgTable(
  "external_inbox_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    userId: text("user_id").notNull(),
    source: text("source").$type<"gmail" | "linear" | "calendar" | "slack" | "agentmail" | "sms">().notNull(),
    account: text("account").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastError: text("last_error"),
    /** SHA-256 (hex) of a push source's webhook token (Texts). Never the token itself. */
    webhookSecretHash: text("webhook_secret_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companySourceAccountUnique: uniqueIndex("external_inbox_sources_company_source_account_idx").on(
      table.companyId,
      table.source,
      table.account,
    ),
  }),
);

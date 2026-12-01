import { pgTable, uuid, text, timestamp, jsonb, boolean, numeric, integer, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

/**
 * Finance (read-only bank data). One connection per company and provider:
 * SimpleFIN Bridge for personal institutions, Mercury for the business
 * account. The credential (SimpleFIN access URL or Mercury API token) lives in
 * Paperclip's secret layer as a system-owned secret (purpose
 * finance_credential); this table holds only its id. It is never returned by
 * any route.
 * Nothing here can move money: the only provider calls are reads.
 */
export const bankConnections = pgTable(
  "bank_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    /** credit_email has no credential: it reads score alerts from Gmail accounts already connected in the inbox. */
    provider: text("provider").$type<"simplefin" | "mercury" | "mercury_personal" | "credit_email">().notNull(),
    connectedByUserId: text("connected_by_user_id"),
    /** company_secrets row holding the access URL or API token. Never the plain value. */
    credentialSecretId: uuid("credential_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastError: text("last_error"),
    /** Per-institution problems from the last sync, e.g. a bank that needs re-linking at SimpleFIN. */
    institutionErrors: jsonb("institution_errors")
      .$type<Array<{ institution: string | null; message: string }>>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyProviderUnique: uniqueIndex("bank_connections_company_provider_idx").on(table.companyId, table.provider),
  }),
);

/** One row per account a provider returns. mask is the last 4 digits at most; full numbers are never stored. */
export const bankAccounts = pgTable(
  "bank_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    connectionId: uuid("connection_id").notNull().references(() => bankConnections.id, { onDelete: "cascade" }),
    providerAccountId: text("provider_account_id").notNull(),
    name: text("name").notNull(),
    institution: text("institution"),
    type: text("type"),
    mask: text("mask"),
    currency: text("currency").notNull().default("USD"),
    balance: numeric("balance", { precision: 20, scale: 4 }),
    availableBalance: numeric("available_balance", { precision: 20, scale: 4 }),
    balanceDate: timestamp("balance_date", { withTimezone: true }),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    connectionAccountUnique: uniqueIndex("bank_accounts_connection_account_idx").on(table.connectionId, table.providerAccountId),
    companyIdx: index("bank_accounts_company_idx").on(table.companyId),
  }),
);

/** Transactions, deduped per account by the provider's transaction id. */
export const bankTransactions = pgTable(
  "bank_transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    accountId: uuid("account_id").notNull().references(() => bankAccounts.id, { onDelete: "cascade" }),
    providerTransactionId: text("provider_transaction_id").notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }),
    amount: numeric("amount", { precision: 20, scale: 4 }).notNull(),
    currency: text("currency").notNull().default("USD"),
    description: text("description"),
    payee: text("payee"),
    memo: text("memo"),
    pending: boolean("pending").notNull().default(false),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountTransactionUnique: uniqueIndex("bank_transactions_account_txn_idx").on(table.accountId, table.providerTransactionId),
    companyPostedIdx: index("bank_transactions_company_posted_idx").on(table.companyId, table.postedAt),
  }),
);

/**
 * Credit scores read from alert emails (Capital One CreditWise today) in a
 * Gmail account the inbox already reads. One row per alert email. A row with
 * score null records that the email said the score changed without a number.
 * The email text itself is not stored.
 */
export const creditScores = pgTable(
  "credit_scores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    /** Which parser read it, e.g. "creditwise". */
    source: text("source").notNull(),
    /** The Gmail account the alert came to. */
    account: text("account").notNull(),
    /** Gmail message or thread id, for dedup. */
    externalId: text("external_id").notNull(),
    bureau: text("bureau"),
    score: integer("score"),
    change: integer("change"),
    reportedAt: timestamp("reported_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceExternalUnique: uniqueIndex("credit_scores_source_external_idx").on(table.companyId, table.source, table.account, table.externalId),
    companyReportedIdx: index("credit_scores_company_reported_idx").on(table.companyId, table.reportedAt),
  }),
);

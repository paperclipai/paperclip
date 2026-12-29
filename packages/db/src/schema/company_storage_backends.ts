import {
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  CompanyStorageBackendStatus,
  CompanyStorageBackendStoredConfig,
  CompanyStorageBackendStoredSecretRefs,
  CompanyStorageProvider,
} from "@paperclipai/shared";
import { companies } from "./companies.js";

export const companyStorageBackends = pgTable(
  "company_storage_backends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").$type<CompanyStorageProvider>().notNull(),
    status: text("status").$type<CompanyStorageBackendStatus>().notNull().default("active"),
    config: jsonb("config")
      .$type<CompanyStorageBackendStoredConfig>()
      .notNull(),
    secretRefs: jsonb("secret_refs")
      .$type<CompanyStorageBackendStoredSecretRefs>()
      .notNull(),
    fallbackReadDefault: boolean("fallback_read_default").notNull().default(true),
    lastProbedAt: timestamp("last_probed_at", { withTimezone: true }),
    createdByUserId: text("created_by_user_id"),
    updatedByUserId: text("updated_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyUniqueIdx: uniqueIndex("company_storage_backends_company_unique_idx").on(
      table.companyId,
    ),
    companyStatusIdx: index("company_storage_backends_company_status_idx").on(
      table.companyId,
      table.status,
    ),
  }),
);

export type CompanyStorageBackendRow = typeof companyStorageBackends.$inferSelect;
export type NewCompanyStorageBackendRow = typeof companyStorageBackends.$inferInsert;

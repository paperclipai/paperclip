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

export interface CompanyStorageDeletionSecretMaterial {
  provider: "local_encrypted";
  material: Record<string, unknown>;
}

export const companyStorageBackends = pgTable(
  "company_storage_backends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Intentionally omits an ON DELETE CASCADE foreign key to companies.id (like
    // stored_object_deletions, execution_workspace_restore_points, and
    // google_pending_revocations) so tombstoned BYO credentials survive until
    // queued post-deletion object and run-log cleanup drains.
    companyId: uuid("company_id").notNull(),
    provider: text("provider").$type<CompanyStorageProvider>().notNull(),
    status: text("status").$type<CompanyStorageBackendStatus>().notNull().default("active"),
    config: jsonb("config")
      .$type<CompanyStorageBackendStoredConfig>()
      .notNull(),
    secretRefs: jsonb("secret_refs")
      .$type<CompanyStorageBackendStoredSecretRefs>()
      .notNull(),
    deletionSecretMaterials: jsonb("deletion_secret_materials")
      .$type<Record<string, CompanyStorageDeletionSecretMaterial> | null>(),
    pendingCompanyDeletionAt: timestamp("pending_company_deletion_at", { withTimezone: true }),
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

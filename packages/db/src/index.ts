export {
  createDb,
  DEFAULT_DATABASE_POOL_MAX,
  DEFAULT_DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS,
  databaseClientOptionsFromEnv,
  type DatabaseClientOptions,
  withDedicatedDbConnection,
  closeDedicatedDbConnections,
  DEDICATED_CONNECTION_IDLE_MAX,
  DEFAULT_DEDICATED_CONNECTION_MAX,
  DEFAULT_DEDICATED_CONNECTION_WAIT_MS,
  dedicatedDbConnectionStats,
  hasDirectDedicatedConnection,
  type DedicatedDbConnectionStats,
  type DedicatedDbConnectionOptions,
  preparedStatementStats,
  databaseConnectionBudget,
  PRIVATE_POOL_MAX_CONNECTIONS,
  createOwnedDatabaseListener,
  type OwnedDatabaseListener,
  livenessDb,
  controllerLeaseDb,
  controllerInstanceLeaseDb,
  controllerInstanceLeaseDbWithoutStatementTimeout,
  closeLivenessDb,
  checkpointDb,
  closeCheckpointDb,
  fileStorageDb,
  closeFileStorageDb,
  healthDb,
  closeHealthDb,
  runEventsDb,
  closeRunEventsDb,
  accountingDb,
  closeAccountingDb,
  closeRegisteredClients,
  getPostgresDataDirectory,
  ensurePostgresDatabase,
  resetPostgresDatabase,
  inspectMigrations,
  applyPendingMigrations,
  reconcilePendingMigrationHistory,
  type MigrationState,
  type MigrationHistoryReconcileResult,
  migratePostgresIfEmpty,
  type MigrationBootstrapResult,
  type Db,
  afterTransactionCommit,
} from "./client.js";
export {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  type EmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestSupport,
} from "./test-embedded-postgres.js";
export {
  runDatabaseBackup,
  runDatabaseRestore,
  formatDatabaseBackupResult,
  type BackupRetentionPolicy,
  type RunDatabaseBackupOptions,
  type RunDatabaseBackupResult,
  type RunDatabaseRestoreOptions,
} from "./backup-lib.js";
export {
  createEmbeddedPostgresLogBuffer,
  formatEmbeddedPostgresError,
} from "./embedded-postgres-error.js";
export {
  ensureLinuxSharedLibraryAliases,
  prepareEmbeddedPostgresNativeRuntime,
} from "./embedded-postgres-native.js";
export { loadWithoutEmbeddedPostgresExitHooks } from "./embedded-postgres-lifecycle.js";
export { issueRelations } from "./schema/issue_relations.js";
export { issueReferenceMentions } from "./schema/issue_reference_mentions.js";
export * from "./schema/index.js";

export { databaseWorkScopeKey, primeDatabaseWorkTransactionId, signalDatabaseWork, subscribeDatabaseWork, databaseWorkPending, reconcileDatabaseWork } from "./work-signals.js";
export { withDatabaseOperation } from "./response-capture.js";
export {
  resolveProcessDatabasePoolBudget,
  resolveProcessDatabasePoolMax,
  type PaperclipProcessRole,
  type ProcessDatabasePoolBudget,
  type ProcessDatabasePoolBudgetSource,
} from "./pool-budget.js";
export { databaseStatementCount, recordDatabaseStatement } from "./statement-count.js";
export { drizzleOnPostgresClient } from "./drizzle-on-client.js";

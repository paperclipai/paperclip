import assert from "node:assert/strict";

const { migrateEphemeralServerData } = await import("../ephemeral-migration-data.js");
assert.equal(typeof migrateEphemeralServerData, "function");
const { startEphemeralMigrationService } = await import("../ephemeral-migration-service.js");
assert.equal(typeof startEphemeralMigrationService, "function");

const recovery = await import("../../services/execution-recovery-attempt.js");
const directory = await import("../../services/heartbeat/agent-directory-busy.js");
assert.equal(recovery.AGENT_DIRECTORY_WAIT_RETRY_REASON, "agent_directory_busy");
assert.equal(directory.AGENT_DIRECTORY_BUSY_RETRY_REASON, "agent_directory_busy");

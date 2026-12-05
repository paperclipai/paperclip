import assert from "node:assert/strict";
import { migrateEphemeralServerData } from "../../ephemeral-migration-data.js";
import { startEphemeralMigrationService } from "../../ephemeral-migration-service.js";

assert.equal(typeof migrateEphemeralServerData, "function");
assert.equal(typeof startEphemeralMigrationService, "function");

// Disposable PostgreSQL qualification supervisor. Never accepts a source URL.
import assert from "node:assert/strict";
import { runBackupQualification } from "../src/backup-qualification-fixture.js";
const scratch = process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? process.env.PAPERCLIP_SCRATCH_DIR;
assert(scratch, "Set run-owned scratch");
const controller = new AbortController();
const terminate = () => controller.abort(new Error("Fixture interrupted by signal"));
process.on("SIGTERM", terminate);
process.on("SIGINT", terminate);
try {
  const result = await runBackupQualification({ scratchRoot: scratch, signal: controller.signal,
    workerMode: process.env.PAPERCLIP_BACKUP_FIXTURE_MODE === "wait" ? "wait" : undefined,
    onWorkerReady: (cluster, workerPid) => process.send?.({ ...cluster, workerPid }),
  });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGTERM", terminate);
  process.removeListener("SIGINT", terminate);
  if (process.connected) process.disconnect();
}

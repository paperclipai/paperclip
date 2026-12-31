import { registerHooks } from "node:module";
import path from "node:path";

const root = process.argv[2]!;
const outcome = process.argv[4];
if (process.argv[5] === "tty") {
  Object.defineProperty(process.stdin, "isTTY", { value: true });
  Object.defineProperty(process.stdout, "isTTY", { value: true });
}
const stub = `
  export async function runDatabaseBackup() {
    await new Promise(resolve => setTimeout(resolve, 20));
    if (${JSON.stringify(outcome)} === "failure") throw new Error("test failure");
    if (${JSON.stringify(outcome)} === "unexpected") throw new Error("unexpected test failure");
    return { backupFile: "test.sql.gz", sizeBytes: 24, prunedCount: 0 };
  }
  export function formatDatabaseBackupResult(result) { return result.backupFile; }
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@paperclipai/db") {
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { dbBackupCommand } = await import("../commands/db-backup.js");
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
try {
  await dbBackupCommand({
    config: path.join(root, "missing.json"),
    dir: path.join(root, "backups"),
    json: process.argv[3] === "json",
  });
  console.log("BACKUP_SUCCESS");
} catch (error) {
  if (outcome !== "failure" || !(error instanceof Error) || error.message !== "test failure") throw error;
  console.log("EXPECTED_BACKUP_FAILURE");
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
console.log(`UNREAD_STDIN=${Buffer.concat(chunks).toString("utf8").trim()}`);

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./external-test-database.js";
import { readIdleSleepSafety, type IdleSleepDrainStatus } from "../../services/idle-sleep-safety.js";

export const now = Date.UTC(2020, 0, 1);
export const held = (): IdleSleepDrainStatus => ({
  draining: true,
  startedAt: new Date(now - 1000),
  expiresAt: new Date(now + 60_000),
  activeRuns: 0,
  pendingWakes: 0,
});
export const unknown = { version: 1, backgroundWork: "unknown" };
export const present = { version: 1, backgroundWork: "present" };
export const none = { version: 1, backgroundWork: "none" };
export const ownerId = "d0b833f4-4098-42de-8420-1907f3aa4895";
export const owned = () => ({ ...held(), ownerId });
export const emptyLocal = async () => "none" as const;

export const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_IDLE_SLEEP_SAFETY_TEST_DATABASE_URL");

export async function getIdleSleepPostgresSupport() {
  return externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
}

export function createIdleSleepDurableWorkHarness(prefix: string) {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;

  beforeAll(async () => {
    if (!externalDatabaseUrl) database = await startEmbeddedPostgresTestDatabase(prefix);
    db = createDb(externalDatabaseUrl ?? database!.connectionString, { maxConnections: 4 });
  }, 60_000);

  afterEach(async () => {
    await db.execute(sql`TRUNCATE companies, plugins, environments, execution_workspace_snapshots CASCADE`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  const read = () => readIdleSleepSafety(db, owned, () => now, ownerId, emptyLocal);
  const readScheduled = () => readIdleSleepSafety(db, owned, () => now, ownerId, emptyLocal, undefined, undefined, true);

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Idle test", issuePrefix: `T${companyId.slice(0, 6).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "On-demand agent", role: "engineer", status: "idle", adapterType: "process" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "succeeded" });
    return { companyId, agentId, runId };
  }

  return {
    get db() {
      return db;
    },
    read,
    readScheduled,
    seed,
  };
}

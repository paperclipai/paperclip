import { createDb } from "@paperclipai/db";
import { describe, it, vi } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../external-test-database.js";
import { maintenanceDatabaseSupport } from "./environment.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_MAINTENANCE_BOOT_TEST_DATABASE_URL");
const databaseSupport = await maintenanceDatabaseSupport(externalDatabaseUrl);
export const describeMaintenanceDatabase = databaseSupport.supported ? describe : describe.skip;
if (!databaseSupport.supported) {
  console.warn(`Skipping maintenance PostgreSQL tests: ${databaseSupport.reason ?? "unsupported environment"}`);
}

// Each case already owns its server process, home, proxy, ports and provider.
// Give it an owned database too, so the real observation windows can overlap.
// An explicitly shared external database retains the original serial behavior.
vi.setConfig({ maxConcurrency: externalDatabaseUrl ? 1 : 2 });

export const maintenanceTest = it.extend<{ databaseUrl: string }>({
  databaseUrl: async ({}, use) => {
    const temporary = externalDatabaseUrl ? undefined : await startEmbeddedPostgresTestDatabase("maintenance-server-");
    const databaseUrl = externalDatabaseUrl ?? temporary!.connectionString;
    try {
      if (externalDatabaseUrl) {
        if (!new URL(databaseUrl).pathname.endsWith("_test")) {
          throw new Error("Maintenance boot requires an owned disposable _test database");
        }
        const fixture = createDb(databaseUrl, { maxConnections: 1 });
        try {
          const tables = await fixture.$client<{ tablename: string }[]>`select tablename from pg_tables where schemaname='public'`;
          if (tables.length) {
            await fixture.$client.unsafe(
              `truncate ${tables.map((table) => `"${table.tablename.replaceAll('"', '""')}"`).join(",")} cascade`,
            );
          }
        } finally {
          await fixture.$client.end();
        }
      }
      await use(databaseUrl);
    } finally {
      await temporary?.cleanup();
    }
  },
});

export { settleClock } from "./settle-clock.js";

export function receipt(queries: Array<{ protocol: string; sql: string; fingerprint: string }>) {
  const groups = new Map<string, { fingerprint: string; protocol: string; calls: number; tables: string[] }>();
  for (const query of queries) {
    const key = `${query.protocol}:${query.fingerprint}`;
    const entry = groups.get(key) ?? {
      fingerprint: query.fingerprint,
      protocol: query.protocol,
      calls: 0,
      tables: [...new Set([...query.sql.matchAll(/(?:from|join|update|into)\s+"?([a-z_][a-z_0-9]*)"?/gi)].map((match) => match[1]!))],
    };
    entry.calls++;
    groups.set(key, entry);
  }
  return [...groups.values()];
}

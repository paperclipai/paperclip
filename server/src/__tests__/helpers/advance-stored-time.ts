import { eq, sql } from "drizzle-orm";
import { environmentLeases, issueRecoveryActions, type Db } from "@paperclipai/db";

function earlier(value: unknown, ms: number): unknown {
  if (typeof value === "number") return value > 1_500_000_000_000 && value < 4_000_000_000_000 ? value - ms : value;
  if (typeof value === "string") return /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) ? new Date(Date.parse(value) - ms).toISOString() : value;
  if (Array.isArray(value)) return value.map(entry => earlier(entry, ms));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, earlier(entry, ms)]));
  return value;
}

export async function advanceStoredTime(db: Db, ms: number) {
  const columns = [...await db.execute<{ table: string; column: string }>(sql`select c.table_name as table, c.column_name as column
    from information_schema.columns c join information_schema.tables t on t.table_name = c.table_name and t.table_schema = c.table_schema
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.data_type = 'timestamp with time zone' and c.is_generated = 'NEVER'`)];
  const tables = new Map<string, string[]>();
  for (const { table, column } of columns) tables.set(table, [...tables.get(table) ?? [], column]);
  await db.transaction(async tx => {
    await tx.execute(sql`set local session_replication_role = replica`);
    for (const [table, names] of tables) await tx.execute(sql.raw(`update "${table}" set ${names.map(column =>
      `"${column}" = "${column}" - interval '${ms} milliseconds'`).join(", ")}`));
    for (const row of await tx.select().from(environmentLeases))
      await tx.update(environmentLeases).set({ metadata: earlier(row.metadata, ms) as typeof row.metadata, updatedAt: row.updatedAt }).where(eq(environmentLeases.id, row.id));
    for (const row of await tx.select().from(issueRecoveryActions))
      await tx.update(issueRecoveryActions).set({ evidence: earlier(row.evidence, ms) as typeof row.evidence, updatedAt: row.updatedAt }).where(eq(issueRecoveryActions.id, row.id));
  });
}

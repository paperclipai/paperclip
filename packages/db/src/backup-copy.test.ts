import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { writeDatabaseCopyStream } from "./backup-copy.js";
import { runDatabaseBackup } from "./backup-lib.js";
const state = vi.hoisted(() => ({ queries: [] as string[], options: [] as Record<string, unknown>[], closed: 0, fail: false }));
vi.mock("postgres", () => ({ default: (_url: string, options: Record<string, unknown>) => {
  state.options.push(options);
  const sql = async (parts: TemplateStringsArray) => {
    const query = parts.join("?");
    if (query.includes("FROM information_schema.tables")) return [{ schema_name: "public", tablename: "fixture" }];
    if (query.includes("FROM information_schema.columns")) return [{ column_name: "created", data_type: "timestamp with time zone", udt_name: "timestamptz", udt_schema: "pg_catalog", is_nullable: "YES", is_identity: "NO", column_default: null }];
    return [];
  };
  return Object.assign(sql, { end: async () => { state.closed++; }, unsafe: (query: string) => {
    state.queries.push(query);
    if (query.startsWith("SELECT count(*)")) return Promise.resolve([{ n: 3 }]);
    if (query.includes("pg_relation_size")) return Promise.resolve([{ pages: "257" }]);
    if (query.startsWith("COPY ")) return { readable: async () => (async function* () { if (state.fail) throw new Error("fixture copy failure"); yield Buffer.from("2026-01-01 00:00:00.123456+00\n"); })() };
    if (query.startsWith("SELECT *")) return { values: () => ({ cursor: async function* () { yield [["2026-01-01 00:00:00.123456+00"], ["infinity"]]; } }) };
    return query;
  } });
} }));

describe("bounded database COPY", () => {
  it("preserves exact bytes and awaits bounded writes", async () => {
    const chunks = [Buffer.alloc(600_000, 97), Buffer.alloc(600_000, 98), Buffer.alloc(2_000_000, 99), Buffer.from("雪\n")];
    const writes: Buffer[] = [];
    await writeDatabaseCopyStream((async function* () { yield* chunks; })(), async data => { await Promise.resolve(); writes.push(data); });
    expect(Buffer.concat(writes).equals(Buffer.concat(chunks))).toBe(true); expect(writes.map(x => x.length)).toEqual(chunks.map(x => x.length));
  });
  it.each([false, true])("copies an immutable temp heap in 128-page ranges and closes on failure=%s", async fail => {
    const dir = await mkdtemp(join(tmpdir(), "backup-copy-")); state.queries = []; state.options = []; state.closed = 0; state.fail = fail;
    try {
      const result = runDatabaseBackup({ connectionString: "postgres://unused/fixture", backupDir: dir, backupEngine: "auto", excludeTables: ["other"], retention: { dailyDays: 1, weeklyWeeks: 0, monthlyMonths: 0 } });
      if (fail) await expect(result).rejects.toThrow("fixture copy failure"); else await result;
      expect(state.options[1]).toMatchObject({ connection: { statement_timeout: 55_000, application_name: "paperclip-backup-copy" } });
      const copies = state.queries.filter(q => q.startsWith("COPY "));
      expect(copies).toHaveLength(fail ? 1 : 3);
      expect(copies[0]).toContain("ctid >= '(0,0)'::tid AND ctid < '(128,0)'::tid");
      if (!fail) {
        expect(copies[2]).toContain("ctid >= '(256,0)'::tid AND ctid < '(384,0)'::tid");
        expect(state.queries.some(q => q.startsWith("DROP TABLE pg_temp."))).toBe(true);
      }
      expect(state.closed).toBe(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("preserves timestamp text and infinity in JavaScript exports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "backup-timestamp-")); state.options = []; state.fail = false;
    try {
      const archive = await runDatabaseBackup({ connectionString: "postgres://unused/fixture", backupDir: dir, backupEngine: "javascript", retention: { dailyDays: 1, weeklyWeeks: 0, monthlyMonths: 0 } });
      const type = (state.options[0].types as any).backupTimestampText;
      expect(type.from).toEqual([1114, 1184]); expect(type.parse("infinity")).toBe("infinity");
      const body = gunzipSync(await readFile(archive.backupFile)).toString();
      expect(body).toContain("2026-01-01 00:00:00.123456+00"); expect(body).toContain("infinity");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

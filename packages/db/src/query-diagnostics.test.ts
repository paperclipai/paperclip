import { channel } from "node:diagnostics_channel";
import { createRequire } from "node:module";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureDatabaseQueryTimings, databaseQueryDiagnosticsActive, withDatabaseQueryScope } from "./query-diagnostics.js";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

const lifecycle = channel("paperclip.postgres.query.v1");

describe("database query timing windows", () => {
  it("separates pool queue, connection setup and response time, including pending snapshots", () => {
    let now = 100;
    const capture = captureDatabaseQueryTimings(100, () => now);
    const query = { strings: ["insert into private_fixture values ('private-value')"] };
    const pool = {};
    try {
      withDatabaseQueryScope({ operation: "fixture" }, () => lifecycle.publish({ query, state: "queued", pool }));
      now = 120;
      lifecycle.publish({ query, state: "connecting", pool });
      now = 150;
      lifecycle.publish({ query, state: "executing", pool });
      now = 160;
      expect(capture.snapshot().queries[0]).toMatchObject({ state: "executing", poolWaitMs: 20, connectionSetupMs: 30, roundTripMs: 10, totalMs: 60 });
      now = 170;
      lifecycle.publish({ query, state: "resolved" });
      lifecycle.publish({ query, state: "rejected" });
      now = 999;
      const snapshot = capture.snapshot();
      expect(snapshot.queries[0]).toMatchObject({ statement: "insert", state: "resolved", pool: 1, dispatches: 1, poolWaitMs: 20, connectionSetupMs: 30, roundTripMs: 20, totalMs: 70 });
      expect(JSON.stringify(snapshot)).not.toContain("private");
    } finally { capture.stop(); }
    expect(databaseQueryDiagnosticsActive()).toBe(false);
  });

  it("bounds storage, counts dropped queries and releases independent subscriptions", () => {
    const first = captureDatabaseQueryTimings(0, () => 0);
    const second = captureDatabaseQueryTimings(0, () => 0);
    try {
      lifecycle.publish({ query: {}, state: "executing" });
      lifecycle.publish({ query: {}, state: "private-invalid-state" });
      for (let index = 0; index < 140; index++) lifecycle.publish({ query: {}, state: "queued" });
      expect(first.snapshot()).toMatchObject({ droppedQueries: 12, queries: expect.any(Array) });
      expect(first.snapshot().queries).toHaveLength(128);
      first.stop(); first.stop();
      expect(databaseQueryDiagnosticsActive()).toBe(true);
      expect(second.snapshot().queries).toHaveLength(128);
    } finally { first.stop(); second.stop(); }
    expect(databaseQueryDiagnosticsActive()).toBe(false);
  });

  it("records failed acquisition and multiple dispatches without replaying queries", () => {
    let now = 0;
    const capture = captureDatabaseQueryTimings(0, () => now);
    try {
      const failed = {}, retried = {};
      lifecycle.publish({ query: failed, state: "queued" });
      lifecycle.publish({ query: failed, state: "connecting" });
      now = 30;
      lifecycle.publish({ query: failed, state: "rejected" });
      lifecycle.publish({ query: retried, state: "queued" });
      lifecycle.publish({ query: retried, state: "executing" });
      now = 50;
      lifecycle.publish({ query: retried, state: "executing" });
      now = 70;
      lifecycle.publish({ query: retried, state: "resolved" });
      expect(capture.snapshot().queries).toMatchObject([
        { state: "rejected", connectionSetupMs: 30, roundTripMs: 0 },
        { state: "resolved", dispatches: 2, roundTripMs: 40 },
      ]);
    } finally { capture.stop(); }
  });

  it("reserves capacity for bootstrap, skips streaming and freezes unfinished work on stop", () => {
    let now = 0;
    const token = {};
    const capture = captureDatabaseQueryTimings(0, () => now, token);
    try {
      lifecycle.publish({ query: { streaming: true }, state: "queued" });
      for (let index = 0; index < 80; index++) lifecycle.publish({ query: {}, state: "queued" });
      withDatabaseQueryScope({ token, operation: "bootstrap" }, () => {
        lifecycle.publish({ query: {}, state: "queued" });
      });
      now = 25;
      capture.stop();
      now = 50;
      expect(capture.snapshot().queries).toHaveLength(65);
      expect(capture.snapshot().droppedQueries).toBe(16);
      expect(capture.snapshot().queries.at(-1)).toMatchObject({ scope: { token }, poolWaitMs: 25 });
    } finally { capture.stop(); }
  });
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("driver query timing boundaries", () => {
  let database: EmbeddedPostgresTestDatabase;
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("paperclip-query-timing-"); }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await database?.cleanup(); });

  for (const format of ["esm", "cjs"]) it(`${format}: observes cold connection, saturated pool, transaction and SQL failure`, async () => {
    const driver: typeof postgres = format === "esm" ? postgres : createRequire(import.meta.url)("postgres");
    const sql = driver(database.connectionString, { max: 1, fetch_types: false, onnotice() {} });
    const capture = captureDatabaseQueryTimings(performance.now());
    let reserved: Awaited<ReturnType<typeof sql.reserve>> | undefined;
    try {
      const cold = await withDatabaseQueryScope({ operation: "cold" }, async () => await sql`select 1 as value`);
      expect(cold[0]?.value).toBe(1);
      expect(capture.snapshot().queries[0]).toMatchObject({ statement: "select", state: "resolved", dispatches: 1, pool: 1, scope: { operation: "cold" } });
      expect(capture.snapshot().queries[0]!.connectionSetupMs).toBeGreaterThan(0);
      reserved = await sql.reserve();
      let queued!: () => void;
      const enqueued = new Promise<void>(resolve => { queued = resolve; });
      const onQuery = (value: unknown) => { if ((value as { state: string }).state === "queued") queued(); };
      lifecycle.subscribe(onQuery);
      const pending = withDatabaseQueryScope({ operation: "waiter" }, () => sql`select 2 as value`.execute());
      await enqueued;
      lifecycle.unsubscribe(onQuery);
      const waiting = capture.snapshot().queries.find(query => query.scope?.operation === "waiter");
      expect(waiting).toMatchObject({ state: "queued", connectionSetupMs: 0, roundTripMs: 0, pool: 1 });
      reserved.release(); reserved = undefined;
      expect((await pending)[0]?.value).toBe(2);
      expect(capture.snapshot().queries.find(query => query.scope?.operation === "waiter")).toMatchObject({ state: "resolved", connectionSetupMs: 0, dispatches: 1, pool: 1 });
      await sql.begin(async tx => {
        expect((await tx`select 3 as value`)[0]?.value).toBe(3);
        await tx.savepoint(async nested => { await nested.unsafe("select 4"); });
      });
      await expect(sql.unsafe("select missing_fixture_column")).rejects.toMatchObject({ code: "42703" });
      const queries = capture.snapshot().queries;
      for (const statement of ["begin", "savepoint", "commit"]) expect(queries.some(query => query.statement === statement && query.state === "resolved")).toBe(true);
      expect(queries.at(-1)).toMatchObject({ statement: "select", state: "rejected" });
      expect(queries.every(query => query.pool === 1)).toBe(true);
      expect(JSON.stringify(queries)).not.toContain("missing_fixture_column");
      const auxiliary = driver({ ...sql.options, max: 1 } as unknown as postgres.Options<{}>);
      try {
        await auxiliary`select 5`;
        expect(capture.snapshot().queries.at(-1)).toMatchObject({ pool: 2, state: "resolved" });
      } finally { await auxiliary.end({ timeout: 1 }); }
    } finally {
      reserved?.release();
      capture.stop();
      await sql.end({ timeout: 1 });
    }
  });
});

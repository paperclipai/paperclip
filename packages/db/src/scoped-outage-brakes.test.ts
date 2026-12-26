import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

describePostgres("scoped outage probe migration", () => {
  it("binds a start-only probe and admits one concurrent owner", async () => {
    const database = await startEmbeddedPostgresTestDatabase("scoped-outage-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { max: 16, onnotice: () => {} });
    cleanups.push(() => sql.end());
    await sql`select open_scoped_outage('company', 'agent')`;
    const claims = await Promise.all(Array.from({ length: 16 }, (_, i) =>
      sql`select * from reserve_scoped_probe('company', 'agent', ${`run-${i}`}, ${`owner-${i}`}, 60000, 'start')`));
    expect(claims.filter(rows => rows[0].admitted)).toHaveLength(1);
    const [state] = await sql`select * from scoped_outage_brakes where company_id='company' and agent_id='agent'`;
    // The application uses bound_run_id to exclude a running probe after lease expiry.
    expect(state.bound_run_id).toBe(state.probe_run_id);
    const [stale] = await sql`select release_scoped_probe('company', 'agent', 'stale') as released`;
    expect(stale.released).toBe(false);
    await sql`select hold_scoped_work('company', 'agent', clock_timestamp()+interval '1 minute')`;
    await sql`select close_scoped_outage('company', 'other-agent')`;
    expect((await sql`select opened from scoped_outage_brakes where company_id='company' and agent_id='agent'`)[0].opened).toBe(true);
    await sql`select close_scoped_outage('company', 'agent')`;
    expect(await sql`select * from due_scoped_wakes(clock_timestamp())`).toHaveLength(1);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("keeps creation reservations unbound until the run insertion transaction", async () => {
    const database = await startEmbeddedPostgresTestDatabase("scoped-outage-creation-");
    cleanups.push(database.cleanup);
    const sql = postgres(database.connectionString, { onnotice: () => {} });
    cleanups.push(() => sql.end());
    await sql`select open_scoped_outage('company', 'agent')`;
    await sql`select * from reserve_scoped_probe('company', 'agent', 'action', 'owner', 60000, 'creation')`;
    expect((await sql`select bound_run_id from scoped_outage_brakes`)[0].bound_run_id).toBeNull();
    await sql.begin(async tx => {
      expect((await tx`select bind_scoped_probe('company', 'agent', 'action', 'owner', 'created') as bound`)[0].bound).toBe(true);
    });
    expect((await sql`select bound_run_id from scoped_outage_brakes`)[0].bound_run_id).toBe("created");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});

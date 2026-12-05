import net from "node:net";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS,
  postgresJsOptions,
  resolveDatabaseClientOptions,
} from "./client.js";

// Node tries each address of a database host name in turn (happy eyeballs) and
// by default gives every address but the last only 250 ms. When the last
// address is IPv6 on a host with no IPv6 route, it fails at once, so a host
// name with three A and three AAAA records fails to connect after about 750 ms
// whatever `connect_timeout` says. A single dropped SYN then fails the query.
describe("database connect attempt timeout", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives each address of the database host enough time for a retransmitted SYN by default", () => {
    expect(DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(1_000);
    expect(postgresJsOptions(resolveDatabaseClientOptions({}))).toMatchObject({
      auto_select_family_attempt_timeout: DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS,
    });
  });

  it("passes the per-address budget to the socket that postgres.js opens", async () => {
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    // Port 1 on loopback refuses at once; only the connect arguments matter.
    const sql = postgres("postgres://paperclip:unused@127.0.0.1:1/paperclip", {
      ...postgresJsOptions(resolveDatabaseClientOptions({ connectTimeoutSeconds: 5 })),
      max: 1,
      onnotice: () => {},
    });
    try {
      await expect(sql`select 1`).rejects.toMatchObject({ code: "ECONNREFUSED" });
    } finally {
      await sql.end({ timeout: 0 });
    }

    expect(connect).toHaveBeenCalled();
    expect(connect.mock.calls[0]?.[0]).toMatchObject({
      host: "127.0.0.1",
      port: 1,
      autoSelectFamilyAttemptTimeout: DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS,
    });
  });
});

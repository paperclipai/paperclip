import net from "node:net";
import { createDb } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { isTransientDbConnectionError, retryIdempotentDatabaseOperation } from "../database-retry.js";

/**
 * When a database host resolves to several addresses, Node tries each one and
 * then rejects with an AggregateError carrying the first attempt's code. This is
 * the chain Drizzle produced in production (Sentry PAPERCLIP-BACKEND-AD).
 */
function multiAddressConnectFailure(): Error {
  const attempts = [
    Object.assign(new Error("connect ETIMEDOUT 192.0.2.10:5432"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("connect ENETUNREACH 2001:db8::10:5432 - Local (:::0)"), { code: "ENETUNREACH" }),
    Object.assign(new Error("connect ETIMEDOUT 192.0.2.11:5432"), { code: "ETIMEDOUT" }),
  ];
  const aggregate = Object.assign(new AggregateError(attempts), { code: "ETIMEDOUT" });
  return new Error("Failed query: select \"id\" from \"issues\" …", { cause: aggregate });
}

async function closedLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("socket-level database connection failures", () => {
  it.each(["ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN"])(
    "treats %s as a transient connection failure",
    (code) => {
      const driver = Object.assign(new Error(`connect ${code} db.example.internal:5432`), { code });
      expect(isTransientDbConnectionError(new Error("Failed query: select 1", { cause: driver }))).toBe(true);
    },
  );

  it("treats a write to a pooled socket the peer already closed (EPIPE) as transient", () => {
    // Sentry PAPERCLIP-BACKEND-B5: postgres.js `nextWrite` failed with EPIPE.
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
    expect(isTransientDbConnectionError(new Error("Failed query: select 1", { cause: epipe }))).toBe(true);
  });

  it("retries a read whose connection attempt timed out on every resolved address", async () => {
    let calls = 0;
    const result = await retryIdempotentDatabaseOperation(async () => {
      calls += 1;
      if (calls === 1) throw multiAddressConnectFailure();
      return "ok";
    });
    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });

  it("replays a real driver connect failure before propagating it", async () => {
    const port = await closedLoopbackPort();
    const db = createDb(`postgres://paperclip:unused@localhost:${port}/paperclip`);
    let calls = 0;
    try {
      const failure = await retryIdempotentDatabaseOperation(() => {
        calls += 1;
        return db.execute(sql`select 1`);
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(isTransientDbConnectionError(failure)).toBe(true);
      expect(calls).toBe(3);
    } finally {
      await (db as unknown as { $client: { end(options?: { timeout?: number }): Promise<void> } }).$client.end({ timeout: 1 });
    }
  });

  it("still propagates non-connection driver errors without replay", async () => {
    let calls = 0;
    const denied = Object.assign(new Error("password authentication failed"), { code: "28P01" });
    await expect(retryIdempotentDatabaseOperation(async () => {
      calls += 1;
      throw new Error("Failed query: select 1", { cause: denied });
    })).rejects.toThrow("Failed query");
    expect(calls).toBe(1);
  });
});

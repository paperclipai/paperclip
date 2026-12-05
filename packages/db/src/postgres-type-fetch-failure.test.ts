import net from "node:net";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { postgresJsOptions, resolveDatabaseClientOptions } from "./client.js";

function message(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeUInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

const readyForQuery = message("Z", Buffer.from("I"));
const computeNodeUnavailable = message("E", Buffer.concat([
  ...[["S", "ERROR"], ["V", "ERROR"], ["C", "XX000"], ["M", "Couldn't connect to compute node"]]
    .map(([key, value]) => Buffer.from(`${key}${value}\0`)),
  Buffer.from([0]),
]));

/**
 * A pooled Neon endpoint: it accepts the session at once, then answers each
 * statement with "Couldn't connect to compute node" while the compute is
 * unreachable. After `recover()`, a statement completes with no rows.
 */
async function pooledEndpoint() {
  let computeReachable = false;
  const server = net.createServer(socket => {
    socket.on("error", () => {});
    let started = false;
    socket.on("data", () => {
      if (!started) {
        started = true;
        socket.write(Buffer.concat([message("R", Buffer.alloc(4)), readyForQuery]));
        return;
      }
      socket.write(computeReachable
        ? Buffer.concat([message("C", Buffer.from("SELECT 0\0")), readyForQuery])
        : Buffer.concat([computeNodeUnavailable, readyForQuery]));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `postgres://paperclip@127.0.0.1:${port}/paperclip`,
    recover: () => { computeReachable = true; },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

// PAPERCLIP-BACKEND-9Z: every new postgres.js connection first loads array
// types with an internal query that nothing awaited. When the endpoint failed
// that query, the caller's statement rejected (and was handled), and the same
// error also rejected the internal load with no handler. The server treats an
// unhandled rejection as fatal, so one unreachable compute node stopped it.
describe("postgres.js array type loading on a new connection", () => {
  it("rejects only the waiting statement when the endpoint fails the type query", async () => {
    const endpoint = await pooledEndpoint();
    cleanup.push(endpoint.close);
    const sql = postgres(endpoint.url, {
      ...postgresJsOptions(resolveDatabaseClientOptions({})),
      max: 1,
      onnotice: () => {},
    });
    cleanup.push(() => sql.end({ timeout: 0 }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    cleanup.push(async () => { process.off("unhandledRejection", onUnhandled); });

    await expect(sql.unsafe('select "id" from "heartbeat_runs" where "status" = $1', ["running"]))
      .rejects.toMatchObject({ name: "PostgresError", code: "XX000", message: "Couldn't connect to compute node" });
    // Node reports an unobserved rejection after the current macrotask.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).toEqual([]);

    // The connection stays usable once the compute node answers again.
    endpoint.recover();
    await expect(sql.unsafe("select 1")).resolves.toEqual([]);
  });
});

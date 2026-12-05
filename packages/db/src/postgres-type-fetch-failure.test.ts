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

async function pooledEndpoint() {
  let computeReachable = false;
  let acceptedSockets = 0;
  const server = net.createServer(socket => {
    acceptedSockets += 1;
    socket.on("error", () => {});
    let started = false;
    let pending = Buffer.alloc(0);
    const answerStatement = () => socket.write(computeReachable
      ? Buffer.concat([message("C", Buffer.from("SELECT 0\0")), readyForQuery])
      : Buffer.concat([computeNodeUnavailable, readyForQuery]));
    socket.on("data", chunk => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (!started) {
          if (pending.length < 4) return;
          const length = pending.readUInt32BE(0);
          if (pending.length < length) return;
          pending = pending.subarray(length);
          started = true;
          socket.write(Buffer.concat([message("R", Buffer.alloc(4)), readyForQuery]));
          continue;
        }
        if (pending.length < 5) return;
        const type = String.fromCharCode(pending[0]!);
        const length = pending.readUInt32BE(1) + 1;
        if (pending.length < length) return;
        pending = pending.subarray(length);
        if (type === "Q" || type === "S") answerStatement();
        if (type === "X") socket.end();
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `postgres://paperclip@127.0.0.1:${port}/paperclip`,
    acceptedSockets: () => acceptedSockets,
    recover: () => { computeReachable = true; },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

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
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).toEqual([]);

    endpoint.recover();
    await expect(sql.unsafe("select 1")).resolves.toEqual([]);
    expect(endpoint.acceptedSockets()).toBe(1);
  });
});

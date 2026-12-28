import { createRequire } from "node:module";
import net from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import esmPostgres from "postgres";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const cjsPostgres = createRequire(import.meta.url)("postgres") as typeof esmPostgres;

/** Records the types of the messages up to each Flush, Sync or simple Query, and when the client gets a reply. */
async function startRecordingProxy(databasePort: number) {
  const exchange: string[] = [];
  const isFlight = (entry: string) => entry !== "reply";
  const sockets = new Set<net.Socket>();
  let held: Array<() => void> | undefined;
  let waiting: { count: number; resolve: () => void } | undefined;
  const server = net.createServer(client => {
    const upstream = net.connect(databasePort, "127.0.0.1");
    let started = false;
    let types = "";
    let pending = Buffer.alloc(0);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.setNoDelay();
      socket.on("error", () => socket.destroy());
    }
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    upstream.on("data", chunk => {
      const deliver = () => {
        if (exchange.at(-1) !== "reply") exchange.push("reply");
        client.write(chunk);
      };
      if (held) held.push(deliver);
      else deliver();
    });
    client.on("data", chunk => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const tagLength = started ? 1 : 0;
        if (pending.length < tagLength + 4) break;
        const end = tagLength + pending.readInt32BE(tagLength);
        if (pending.length < end) break;
        const type = started ? String.fromCharCode(pending[0]!) : "";
        started = true;
        pending = pending.subarray(end);
        if (type !== "p") types += type;
        if (["H", "S", "Q"].includes(type)) {
          exchange.push(types);
          types = "";
          if (waiting && exchange.filter(isFlight).length >= waiting.count) waiting.resolve();
        }
      }
      upstream.write(chunk);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    take: () => exchange.splice(0).filter(isFlight),
    takeExchange: () => exchange.splice(0),
    flightsArrived: (count: number) => new Promise<void>(resolve => {
      waiting = { count, resolve };
      if (exchange.filter(isFlight).length >= count) resolve();
    }),
    holdReplies: () => { held = []; },
    releaseReplies: () => {
      const replies = held ?? [];
      held = undefined;
      for (const reply of replies) reply();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

describe.skipIf(!support.supported)("postgres parameter types", () => {
  let database: EmbeddedPostgresTestDatabase;
  let proxy: Awaited<ReturnType<typeof startRecordingProxy>>;
  let admin: ReturnType<typeof esmPostgres>;
  const clients: Array<ReturnType<typeof esmPostgres>> = [];
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-driver-parameter-types-");
    proxy = await startRecordingProxy(Number(new URL(database.connectionString).port));
    admin = esmPostgres(database.connectionString, { max: 1, onnotice: () => {} });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  beforeEach(async () => {
    await admin.unsafe("drop table if exists parameter_types; create table parameter_types(id int primary key, note text, body jsonb, at timestamptz, tags text[])");
  });
  afterEach(async () => {
    proxy.releaseReplies();
    for (const client of clients.splice(0)) await client.end({ timeout: 1 });
    proxy.take();
  });
  afterAll(async () => {
    await admin?.end({ timeout: 1 });
    await proxy?.close();
    await database?.cleanup();
  });

  function connect(postgres: typeof esmPostgres, options: Record<string, unknown> = {}) {
    const url = new URL(database.connectionString);
    url.port = String(proxy.port);
    const client = postgres(url.toString(), { max: 2, fetch_types: false, ...options });
    clients.push(client);
    return client;
  }

  describe.each([["esm", esmPostgres], ["cjs", cjsPostgres]] as const)("%s", (_format, postgres) => {
    it.each([false, true])("asks for the types of a statement once per client (prepare %s)", async prepare => {
      const client = connect(postgres);
      const read = (value: number) => client.unsafe("select $1::int + 1 as next", [value], { prepare });
      await Promise.all([1, 2].map(() => client.unsafe("select pg_sleep(0.05)")));
      proxy.take();
      expect([...await read(1)]).toEqual([{ next: 2 }]);
      expect(proxy.take()).toEqual(["PDH", "BES"]);
      expect((await Promise.all([read(2), read(3)])).map(rows => rows[0]!.next)).toEqual([3, 4]);
      const flights = proxy.take();
      expect(flights.sort()).toEqual(prepare ? ["BES", "PDBES"] : ["PDBES", "PDBES"]);
    });

    it("sends the same values with known types as with described types", async () => {
      const client = connect(postgres, { max: 1, fetch_types: true });
      const at = new Date("2020-01-02T03:04:05.678Z");
      const insert = "insert into parameter_types(id, note, body, at, tags) values ($1, $2, $3, $4, $5) returning *";
      const rows = [];
      for (const id of [1, 2]) {
        rows.push(...await client.unsafe(insert, [id, "a \"quoted\" note", { nested: [1, null, "x"] }, at, ["a", "b,c"]] as never[]));
      }
      const [described, known] = rows.map(({ id: _id, ...row }) => row);
      expect(known).toEqual(described);
      expect(known).toEqual({ note: "a \"quoted\" note", body: { nested: [1, null, "x"] }, at, tags: ["a", "b,c"] });
      expect([...await client.unsafe(insert, [3, null, null, null, null] as never[])]).toEqual([{ id: 3, note: null, body: null, at: null, tags: null }]);
    });

    it("asks again after a statement failed, and keeps the connection usable", async () => {
      const client = connect(postgres, { max: 1 });
      const insert = (id: number) => client.unsafe("insert into parameter_types(id) values ($1) returning id", [id]);
      await insert(1);
      await insert(2);
      proxy.take();
      await expect(insert(2)).rejects.toMatchObject({ code: "23505" });
      expect([...await insert(3)]).toEqual([{ id: 3 }]);
      expect([...await insert(4)]).toEqual([{ id: 4 }]);
      expect(proxy.take()).toEqual(["PDBES", "PDH", "BES", "PDBES"]);
    });

    it("runs a statement again after a migration changed its parameter type", async () => {
      const client = connect(postgres, { max: 1 });
      const read = () => client.unsafe("select id from parameter_types where note = $1", ["7"]);
      await admin.unsafe("insert into parameter_types(id, note) values (1, '7')");
      await read();
      await admin.unsafe("alter table parameter_types alter column note type int using note::int");
      expect([...await read()]).toEqual([{ id: 1 }]);
      expect([...await read()]).toEqual([{ id: 1 }]);
    });

    it("sends parallel known statements of a transaction together", async () => {
      const client = connect(postgres);
      const values = await client.begin(async tx => {
        const read = (value: number) => tx.unsafe("select $1::int as value", [value]);
        await read(0);
        proxy.take();
        proxy.holdReplies();
        const reads = Promise.all([1, 2, 3].map(read));
        await proxy.flightsArrived(3);
        expect(proxy.takeExchange()).toEqual(["PDBES", "PDBES", "PDBES"]);
        proxy.releaseReplies();
        return (await reads).map(rows => rows[0]!.value);
      });
      expect(values).toEqual([1, 2, 3]);
    });

    it("sends parallel known statements of a pool connection one at a time", async () => {
      const client = connect(postgres, { max: 1 });
      const read = (value: number) => client.unsafe("select $1::int as value", [value]);
      await read(0);
      proxy.take();
      expect((await Promise.all([1, 2, 3].map(read))).map(rows => rows[0]!.value)).toEqual([1, 2, 3]);
      expect(proxy.takeExchange()).toEqual(["PDBES", "reply", "PDBES", "reply", "PDBES", "reply"]);
    });

    it("keeps statement order in a transaction, and rolls back when a known statement fails", async () => {
      const client = connect(postgres);
      const insert = "insert into parameter_types(id) values ($1)";
      await client.unsafe(insert, [1]);
      await client.begin(async tx => {
        await Promise.all([2, 3, 4].map(id => tx.unsafe(insert, [id])));
      });
      await expect(client.begin(async tx => {
        await tx.unsafe(insert, [5]);
        await tx.unsafe(insert, [1]);
      })).rejects.toMatchObject({ code: "23505" });
      expect((await client`select id from parameter_types order by id`).map(row => row.id)).toEqual([1, 2, 3, 4]);
    });
  });
});

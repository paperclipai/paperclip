import { afterEach, expect, it } from "vitest";
import { connectPostgres } from "./postgres-connection.js";

const BUDGET_ENV_KEYS = [
  "DATABASE_POOL_MAX",
  "PAPERCLIP_PROCESS_ROLE",
  "PAPERCLIP_WORKER_COUNT",
  "PAPERCLIP_WEB_COUNT",
  "PAPERCLIP_CONTAINER_DB_POOL_MAX",
  "PAPERCLIP_PROCESS_DB_POOL_MAX",
] as const;

const savedEnv = new Map<string, string | undefined>();

function setEnv(overrides: Partial<Record<(typeof BUDGET_ENV_KEYS)[number], string | undefined>>) {
  for (const key of BUDGET_ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    const next = overrides[key];
    if (next === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = next;
    }
  }
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
});

it("uses a Unix socket rather than TCP for libpq host URIs", async () => {
  const client = connectPostgres("postgresql://runtime@localhost:5433/example?host=/run/postgresql");
  try {
    expect(client.options.host).toEqual(["/run/postgresql"]);
    expect(client.options.path).toBe("/run/postgresql/.s.PGSQL.5433");
    expect(client.options.connection).not.toHaveProperty("host");
  } finally {
    await client.end();
  }
});

it("preserves explicit driver host overrides", async () => {
  const client = connectPostgres("postgresql://runtime@localhost/example?host=/run/postgresql", {
    host: "/other/socket",
    port: 5434,
  });
  try {
    expect(client.options.path).toBe("/other/socket/.s.PGSQL.5434");
    expect(client.options.connection).not.toHaveProperty("host");
  } finally {
    await client.end();
  }
});

it("supports TCP hosts in the libpq host query parameter", async () => {
  const client = connectPostgres("postgresql://runtime@localhost:5433/example?host=db.example");
  try {
    expect(client.options.host).toEqual(["db.example"]);
    expect(client.options.path).toBeFalsy();
    expect(client.options.connection).not.toHaveProperty("host");
  } finally {
    await client.end();
  }
});

it("applies container-divided pool max from process env when options.max is omitted", async () => {
  setEnv({
    DATABASE_POOL_MAX: "500",
    PAPERCLIP_PROCESS_ROLE: "worker",
    PAPERCLIP_WORKER_COUNT: "6",
  });
  const client = connectPostgres("postgresql://runtime@localhost:5433/example");
  try {
    expect(client.options.max).toBe(66);
  } finally {
    await client.end();
  }
});

it("preserves explicit options.max over container pool env vars", async () => {
  setEnv({
    DATABASE_POOL_MAX: "500",
    PAPERCLIP_PROCESS_ROLE: "worker",
    PAPERCLIP_WORKER_COUNT: "6",
  });
  const client = connectPostgres("postgresql://runtime@localhost:5433/example", { max: 1 });
  try {
    expect(client.options.max).toBe(1);
  } finally {
    await client.end();
  }
});

it("preserves driver default pool max when no pool budget env vars are set", async () => {
  setEnv({});
  const client = connectPostgres("postgresql://runtime@localhost:5433/example");
  try {
    expect(client.options.max).toBe(10);
  } finally {
    await client.end();
  }
});

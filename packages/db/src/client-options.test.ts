import { drizzle } from "drizzle-orm/postgres-js";
import { afterEach, describe, expect, it } from "vitest";
import {
  accountingDb,
  closeAccountingDb,
  closeHealthDb,
  closeLivenessDb,
  closeRegisteredClients,
  closeRunEventsDb,
  createDb,
  DEFAULT_DATABASE_APPLICATION_NAME,
  DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS,
  DEFAULT_DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS,
  DEFAULT_DATABASE_IDLE_TIMEOUT_SECONDS,
  DEFAULT_DATABASE_POOL_MAX,
  databaseClientOptionsFromEnv,
  healthDb,
  livenessDb,
  PRIVATE_POOL_MAX_CONNECTIONS,
  postgresJsOptions,
  resolveDatabaseClientOptions,
  runEventsDb,
  utilitySqlOptions,
  withDedicatedDbConnection,
  type Db,
} from "./client.js";

describe("databaseClientOptionsFromEnv", () => {
  it("returns no options when nothing is set, preserving driver defaults", () => {
    expect(databaseClientOptionsFromEnv({})).toEqual({});
    expect(postgresJsOptions(databaseClientOptionsFromEnv({}))).toEqual({});
  });

  it("ignores empty values", () => {
    expect(
      databaseClientOptionsFromEnv({
        DATABASE_PREPARED_STATEMENTS: "",
        DATABASE_POOL_MAX: "",
      }),
    ).toEqual({});
  });

  it("parses prepared-statement toggles", () => {
    expect(databaseClientOptionsFromEnv({ DATABASE_PREPARED_STATEMENTS: "false" })).toEqual({ prepare: false });
    expect(databaseClientOptionsFromEnv({ DATABASE_PREPARED_STATEMENTS: "0" })).toEqual({ prepare: false });
    expect(databaseClientOptionsFromEnv({ DATABASE_PREPARED_STATEMENTS: "true" })).toEqual({ prepare: true });
    expect(databaseClientOptionsFromEnv({ DATABASE_PREPARED_STATEMENTS: "TRUE" })).toEqual({ prepare: true });
  });

  it("parses pool and timeout settings", () => {
    expect(
      databaseClientOptionsFromEnv({
        DATABASE_POOL_MAX: "25",
        DATABASE_IDLE_TIMEOUT_SECONDS: "60",
        DATABASE_CONNECT_TIMEOUT_SECONDS: "10",
        DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS: "1500",
        DATABASE_MAX_LIFETIME_SECONDS: "1800",
        DATABASE_APPLICATION_NAME: " paperclip-web ",
      }),
    ).toEqual({
      maxConnections: 25,
      idleTimeoutSeconds: 60,
      connectTimeoutSeconds: 10,
      connectAttemptTimeoutMs: 1500,
      maxLifetimeSeconds: 1800,
      applicationName: "paperclip-web",
    });
  });

  it("accepts DATABASE_IDLE_TIMEOUT_SECONDS=0 as an explicit opt-out of idle reaping", () => {
    expect(databaseClientOptionsFromEnv({ DATABASE_IDLE_TIMEOUT_SECONDS: "0" })).toEqual({ idleTimeoutSeconds: 0 });
  });

  it("rejects malformed values instead of silently ignoring them", () => {
    expect(() => databaseClientOptionsFromEnv({ DATABASE_PREPARED_STATEMENTS: "maybe" })).toThrow(
      /DATABASE_PREPARED_STATEMENTS/,
    );
    expect(() => databaseClientOptionsFromEnv({ DATABASE_POOL_MAX: "0" })).toThrow(/DATABASE_POOL_MAX/);
    expect(() => databaseClientOptionsFromEnv({ DATABASE_POOL_MAX: "-3" })).toThrow(/DATABASE_POOL_MAX/);
    expect(() => databaseClientOptionsFromEnv({ DATABASE_CONNECT_TIMEOUT_SECONDS: "1.5" })).toThrow(
      /DATABASE_CONNECT_TIMEOUT_SECONDS/,
    );
    expect(() => databaseClientOptionsFromEnv({ DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS: "0" })).toThrow(
      /DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS/,
    );
    expect(() => databaseClientOptionsFromEnv({ DATABASE_IDLE_TIMEOUT_SECONDS: "-1" })).toThrow(
      /DATABASE_IDLE_TIMEOUT_SECONDS/,
    );
    expect(() => databaseClientOptionsFromEnv({ DATABASE_IDLE_TIMEOUT_SECONDS: "abc" })).toThrow(
      /DATABASE_IDLE_TIMEOUT_SECONDS/,
    );
    expect(() => databaseClientOptionsFromEnv({ DATABASE_MAX_LIFETIME_SECONDS: "0" })).toThrow(
      /DATABASE_MAX_LIFETIME_SECONDS/,
    );
    expect(() => databaseClientOptionsFromEnv({ DATABASE_MAX_LIFETIME_SECONDS: "NaN" })).toThrow(
      /DATABASE_MAX_LIFETIME_SECONDS/,
    );
  });

  it("maps to postgres.js option names", () => {
    expect(
      postgresJsOptions({
        prepare: false,
        maxConnections: 25,
        idleTimeoutSeconds: 60,
        connectTimeoutSeconds: 10,
        connectAttemptTimeoutMs: 1500,
        maxLifetimeSeconds: 1800,
        applicationName: "paperclip-web",
      }),
    ).toEqual({
      prepare: false,
      max: 25,
      idle_timeout: 60,
      connect_timeout: 10,
      auto_select_family_attempt_timeout: 1500,
      max_lifetime: 1800,
      connection: { application_name: "paperclip-web" },
    });
  });

  it("divides container DATABASE_POOL_MAX across multi-process roles and honors per-process override", () => {
    expect(
      databaseClientOptionsFromEnv({
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_PROCESS_ROLE: "web",
        PAPERCLIP_WORKER_COUNT: "6",
      }),
    ).toEqual({ maxConnections: 100 });

    expect(
      databaseClientOptionsFromEnv({
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WORKER_COUNT: "6",
      }),
    ).toEqual({ maxConnections: 66 });

    expect(
      databaseClientOptionsFromEnv({
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "120",
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WORKER_COUNT: "4",
      }),
    ).toEqual({ maxConnections: 24 });

    expect(
      databaseClientOptionsFromEnv({
        DATABASE_POOL_MAX: "500",
        PAPERCLIP_PROCESS_DB_POOL_MAX: "19",
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WORKER_COUNT: "6",
      }),
    ).toEqual({ maxConnections: 19 });
  });

  it("sends a dedicated pool's statement timeout as a startup parameter", () => {
    expect(postgresJsOptions({ applicationName: "paperclip-controller-instance-lease", statementTimeoutMs: 8_000 })).toEqual({
      connection: { application_name: "paperclip-controller-instance-lease", statement_timeout: "8000" },
    });
  });

  it("exempts utility sessions (migrations, inspect) from the idle-in-transaction guardrail", () => {
    // Migrations and inspect queries legitimately hold long transactions open
    // (a concurrent index build can run for tens of minutes), so the utility
    // pool must override both Paperclip's default guardrail and any
    // cluster-wide `idle_in_transaction_session_timeout`.
    expect(utilitySqlOptions()).toMatchObject({
      max: 1,
      connection: { idle_in_transaction_session_timeout: "0" },
    });
    expect(postgresJsOptions(resolveDatabaseClientOptions({}))).not.toMatchObject(utilitySqlOptions());
  });

  it("parses statement and idle-in-transaction session timeout env vars including 0 to disable", () => {
    expect(
      databaseClientOptionsFromEnv({
        DATABASE_STATEMENT_TIMEOUT_MS: "30000",
        DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: "45000",
      }),
    ).toEqual({
      statementTimeoutMs: 30_000,
      idleInTransactionSessionTimeoutMs: 45_000,
    });
    expect(
      databaseClientOptionsFromEnv({
        DATABASE_STATEMENT_TIMEOUT_MS: "0",
        DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: "0",
      }),
    ).toEqual({
      statementTimeoutMs: 0,
      idleInTransactionSessionTimeoutMs: 0,
    });
    expect(() =>
      databaseClientOptionsFromEnv({ DATABASE_STATEMENT_TIMEOUT_MS: "-1" }),
    ).toThrow(/DATABASE_STATEMENT_TIMEOUT_MS/);
    expect(() =>
      databaseClientOptionsFromEnv({ DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: "abc" }),
    ).toThrow(/DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS/);
  });
});

describe("resolveDatabaseClientOptions", () => {
  it("sizes the default pool, reaps idle connections, bounds each address attempt and names the pool when the environment sets nothing", () => {
    expect(resolveDatabaseClientOptions({}, {})).toEqual({
      maxConnections: DEFAULT_DATABASE_POOL_MAX,
      idleTimeoutSeconds: DEFAULT_DATABASE_IDLE_TIMEOUT_SECONDS,
      connectAttemptTimeoutMs: DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS,
      applicationName: DEFAULT_DATABASE_APPLICATION_NAME,
      idleInTransactionSessionTimeoutMs: DEFAULT_DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS,
    });
    expect(postgresJsOptions(resolveDatabaseClientOptions(databaseClientOptionsFromEnv({}), {}))).toEqual({
      max: DEFAULT_DATABASE_POOL_MAX,
      idle_timeout: DEFAULT_DATABASE_IDLE_TIMEOUT_SECONDS,
      auto_select_family_attempt_timeout: DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS,
      connection: {
        application_name: DEFAULT_DATABASE_APPLICATION_NAME,
        idle_in_transaction_session_timeout: String(DEFAULT_DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS),
      },
    });
  });

  it("does not inflate multi-process pools to DEFAULT_DATABASE_POOL_MAX when no container cap is set", () => {
    const multiProcessEnv = { PAPERCLIP_PROCESS_ROLE: "worker", PAPERCLIP_WORKER_COUNT: "6" };
    expect(resolveDatabaseClientOptions({}, multiProcessEnv)).toEqual({
      idleTimeoutSeconds: DEFAULT_DATABASE_IDLE_TIMEOUT_SECONDS,
      connectAttemptTimeoutMs: DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS,
      applicationName: DEFAULT_DATABASE_APPLICATION_NAME,
      idleInTransactionSessionTimeoutMs: DEFAULT_DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS,
    });
    expect(postgresJsOptions(resolveDatabaseClientOptions(databaseClientOptionsFromEnv(multiProcessEnv), multiProcessEnv))).toEqual({
      idle_timeout: DEFAULT_DATABASE_IDLE_TIMEOUT_SECONDS,
      auto_select_family_attempt_timeout: DEFAULT_DATABASE_CONNECT_ATTEMPT_TIMEOUT_MS,
      connection: {
        application_name: DEFAULT_DATABASE_APPLICATION_NAME,
        idle_in_transaction_session_timeout: String(DEFAULT_DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS),
      },
    });
  });

  it("keeps every explicit value, including an idle timeout of 0", () => {
    expect(
      resolveDatabaseClientOptions({
        maxConnections: 3,
        idleTimeoutSeconds: 0,
        connectAttemptTimeoutMs: 500,
        applicationName: "paperclip-cli",
        idleInTransactionSessionTimeoutMs: 0,
      }),
    ).toEqual({
      maxConnections: 3,
      idleTimeoutSeconds: 0,
      connectAttemptTimeoutMs: 500,
      applicationName: "paperclip-cli",
      idleInTransactionSessionTimeoutMs: 0,
    });
    expect(postgresJsOptions(resolveDatabaseClientOptions({ idleTimeoutSeconds: 0, idleInTransactionSessionTimeoutMs: 0 }))).toMatchObject({
      idle_timeout: 0,
      connection: {
        idle_in_transaction_session_timeout: "0",
      },
    });
  });
});

describe("createDb container pool wiring", () => {
  const envKeys = [
    "DATABASE_POOL_MAX",
    "PAPERCLIP_PROCESS_ROLE",
    "PAPERCLIP_WORKER_COUNT",
    "PAPERCLIP_WEB_COUNT",
    "PAPERCLIP_CONTAINER_DB_POOL_MAX",
    "PAPERCLIP_PROCESS_DB_POOL_MAX",
  ] as const;
  const saved = new Map<string, string | undefined>();

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  });

  it("applies divided container pool budget to the main pool while keeping private pools explicitly bounded", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    process.env.DATABASE_POOL_MAX = "500";
    process.env.PAPERCLIP_PROCESS_ROLE = "worker";
    process.env.PAPERCLIP_WORKER_COUNT = "6";
    delete process.env.PAPERCLIP_WEB_COUNT;
    delete process.env.PAPERCLIP_CONTAINER_DB_POOL_MAX;
    delete process.env.PAPERCLIP_PROCESS_DB_POOL_MAX;

    const db = createDb("postgresql://runtime@localhost:5433/example");
    try {
      expect(db.$client.options.max).toBe(66);
      const liveness = livenessDb(db);
      expect(liveness.$client.options.max).toBe(PRIVATE_POOL_MAX_CONNECTIONS.liveness);
      const health = healthDb(db);
      expect(health.$client.options.max).toBe(PRIVATE_POOL_MAX_CONNECTIONS.health);
      const runEvents = runEventsDb(db);
      expect(runEvents.$client.options.max).toBe(PRIVATE_POOL_MAX_CONNECTIONS.runEvents);
      expect(runEvents.$client.options.connection?.application_name).toBe("paperclip-run-events");
      const accounting = accountingDb(db);
      expect(accounting.$client.options.max).toBe(PRIVATE_POOL_MAX_CONNECTIONS.accounting);
      expect(accounting.$client.options.connection?.application_name).toBe("paperclip-accounting");
    } finally {
      await closeLivenessDb(db, 1);
      await closeHealthDb(db, 1);
      await closeRunEventsDb(db, 1);
      await closeAccountingDb(db, 1);
      await db.$client.end();
    }
  });

  it("isolates runEventsDb lifecycle, guards post-close creation, and preserves non-owner clients", async () => {
    const url = "postgres://fixture:fixture@127.0.0.1:1/run_events_pool_lifetime";
    try {
      const closedOwner = createDb(url);
      await closeRunEventsDb(closedOwner, 1);
      expect(() => runEventsDb(closedOwner)).toThrow("run_events_pool_closed");

      const openOwner = createDb(url);
      const pool = runEventsDb(openOwner);
      expect(pool).not.toBe(openOwner);
      expect(runEventsDb(openOwner)).toBe(pool);
      expect(runEventsDb(pool)).toBe(pool);
      expect(pool.$client.options.max).toBe(PRIVATE_POOL_MAX_CONNECTIONS.runEvents);
      expect(pool.$client.options.connection?.application_name).toBe("paperclip-run-events");

      const wrapper = drizzle(openOwner.$client) as unknown as Db;
      expect(runEventsDb(wrapper)).toBe(wrapper);
      const testDouble = {} as Db;
      await closeRunEventsDb(testDouble, 1);
      expect(runEventsDb(testDouble)).toBe(testDouble);

      await openOwner.$client.end({ timeout: 1 });
      expect(runEventsDb(openOwner)).toBe(pool);
      await expect(pool.$client`select 1`).rejects.toMatchObject({ code: "CONNECTION_ENDED" });
    } finally {
      await closeRegisteredClients(url, { scope: "database" });
    }
  });

  it("isolates accountingDb lifecycle, guards post-close creation, and preserves non-owner clients", async () => {
    const url = "postgres://fixture:fixture@127.0.0.1:1/accounting_pool_lifetime";
    try {
      const closedOwner = createDb(url);
      await closeAccountingDb(closedOwner, 1);
      expect(() => accountingDb(closedOwner)).toThrow("accounting_pool_closed");

      const openOwner = createDb(url);
      const pool = accountingDb(openOwner);
      expect(pool).not.toBe(openOwner);
      expect(accountingDb(openOwner)).toBe(pool);
      expect(accountingDb(pool)).toBe(pool);
      expect(pool.$client.options.max).toBe(PRIVATE_POOL_MAX_CONNECTIONS.accounting);
      expect(pool.$client.options.connection?.application_name).toBe("paperclip-accounting");

      const wrapper = drizzle(openOwner.$client) as unknown as Db;
      expect(accountingDb(wrapper)).toBe(wrapper);
      const testDouble = {} as Db;
      await closeAccountingDb(testDouble, 1);
      expect(accountingDb(testDouble)).toBe(testDouble);

      await openOwner.$client.end({ timeout: 1 });
      expect(accountingDb(openOwner)).toBe(pool);
      await expect(pool.$client`select 1`).rejects.toMatchObject({ code: "CONNECTION_ENDED" });
    } finally {
      await closeRegisteredClients(url, { scope: "database" });
    }
  });

  it("honors environment pool limits when createDb is called with partial explicit options", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    process.env.DATABASE_POOL_MAX = "3";
    delete process.env.PAPERCLIP_PROCESS_ROLE;
    delete process.env.PAPERCLIP_WORKER_COUNT;
    delete process.env.PAPERCLIP_WEB_COUNT;
    delete process.env.PAPERCLIP_CONTAINER_DB_POOL_MAX;
    delete process.env.PAPERCLIP_PROCESS_DB_POOL_MAX;

    const db = createDb("postgresql://runtime@localhost:5433/example", { prepare: false });
    try {
      expect(db.$client.options.max).toBe(3);
      expect(db.$client.options.prepare).toBe(false);
    } finally {
      await db.$client.end();
    }
  });

  it("disables idle_in_transaction_session_timeout on dedicated lock connections while keeping the pooled default", async () => {
    const db = createDb("postgresql://runtime@localhost:5433/example");
    try {
      expect(db.$client.options.connection?.idle_in_transaction_session_timeout).toBe(
        String(DEFAULT_DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS),
      );
      await withDedicatedDbConnection(db, async (dedicated) => {
        expect(dedicated.$client.options.connection?.application_name).toBe(
          "paperclip-workspace-finalization-lock",
        );
        expect(dedicated.$client.options.connection?.idle_in_transaction_session_timeout).toBe("0");
      });
    } finally {
      await db.$client.end();
    }
  });
});

import express from "express";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { companies, instanceSettings } from "@paperclipai/db";
import { forbidden, unprocessable } from "../errors.js";
import type { RunnerTarget } from "../services/agent-runner-selection.js";

const mockWaitForExternalAdapters = vi.hoisted(() => vi.fn<() => Promise<void>>());
const mockAdapterPluginStore = vi.hoisted(() => ({
  listAdapterPlugins: vi.fn(),
  addAdapterPlugin: vi.fn(),
  removeAdapterPlugin: vi.fn(),
  getAdapterPluginByType: vi.fn(),
  getAdapterPluginsDir: vi.fn(),
  getDisabledAdapterTypes: vi.fn(),
  setAdapterDisabled: vi.fn(),
}));

let adapterRoutes: typeof import("../routes/adapters.js").adapterRoutes;
let errorHandler: typeof import("../middleware/index.js").errorHandler;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeManagedSettingsDb(options: {
  onSelectDisabled?: () => Promise<string[]> | string[];
  disabledTypes?: string[];
} = {}) {
  let currentDisabled = [...(options.disabledTypes ?? [])];
  let revision = 1;
  let selectCount = 0;

  const makeSelect = (table: unknown) => {
    const execute = async () => {
      if (table === instanceSettings) {
        selectCount += 1;
        const types = options.onSelectDisabled ? await options.onSelectDisabled() : currentDisabled;
        return [{ id: "settings-1", general: { version: 1, revision, disabledTypes: types } }];
      }
      if (table === companies) {
        return [];
      }
      return [];
    };
    const builder: Record<string, unknown> = {
      where: () => builder,
      limit: () => builder,
      for: () => builder,
      then: (onFulfilled?: (v: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) =>
        execute().then(onFulfilled, onRejected),
    };
    return builder;
  };

  const tx = {
    select: () => ({ from: makeSelect }),
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({
          returning: async () => [],
        }),
      }),
    }),
    update: () => ({
      set: (values: { general?: { disabledTypes?: string[]; revision?: number } }) => ({
        where: async () => {
          if (values.general?.disabledTypes) {
            currentDisabled = [...values.general.disabledTypes];
          }
          if (typeof values.general?.revision === "number") {
            revision = values.general.revision;
          }
          return [];
        },
      }),
    }),
  };

  const db = {
    select: () => ({ from: makeSelect }),
    insert: tx.insert,
    update: tx.update,
    transaction: async <T>(fn: (handle: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as Db;

  return {
    db,
    getSelectCount: () => selectCount,
    setDisabledTypes: (next: string[]) => {
      currentDisabled = [...next];
    },
  };
}

function createApp(
  actorOverrides: Partial<Express.Request["actor"]> = {},
  options: Parameters<typeof adapterRoutes>[0] = {},
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      userId: "board-user",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: true,
      ...actorOverrides,
    };
    next();
  });
  app.use("/api", adapterRoutes(options));
  app.use(errorHandler);
  return app;
}

describe("GET /api/adapters performance and caching", () => {
  beforeAll(async () => {
    vi.doMock("../adapters/registry.js", async () => {
      const actual = await vi.importActual<typeof import("../adapters/registry.js")>("../adapters/registry.js");
      return {
        ...actual,
        waitForExternalAdapters: () => mockWaitForExternalAdapters(),
      };
    });
    vi.doMock("../services/adapter-plugin-store.js", () => mockAdapterPluginStore);
    const routes = await import("../routes/adapters.js");
    const middleware = await import("../middleware/index.js");
    adapterRoutes = routes.adapterRoutes;
    errorHandler = middleware.errorHandler;
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    mockWaitForExternalAdapters.mockResolvedValue(undefined);
    mockAdapterPluginStore.listAdapterPlugins.mockReturnValue([]);
    mockAdapterPluginStore.getAdapterPluginByType.mockReturnValue(undefined);
    mockAdapterPluginStore.getAdapterPluginsDir.mockReturnValue("/tmp/paperclip-adapter-perf-test");
    mockAdapterPluginStore.getDisabledAdapterTypes.mockReturnValue([]);
    mockAdapterPluginStore.setAdapterDisabled.mockReturnValue(false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("overlaps resolveRunnerTarget, waitForExternalAdapters, and getDisabledTypes concurrently", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test-cloud-token");
    const targetDeferred = deferred<RunnerTarget>();
    const externalDeferred = deferred<void>();
    const disabledDeferred = deferred<string[]>();

    let targetStarted = false;
    let externalStarted = false;
    let disabledStarted = false;

    mockWaitForExternalAdapters.mockImplementation(() => {
      externalStarted = true;
      return externalDeferred.promise;
    });

    const managed = makeManagedSettingsDb({
      onSelectDisabled: () => {
        disabledStarted = true;
        return disabledDeferred.promise;
      },
    });

    const app = createApp(
      {},
      {
        db: managed.db,
        resolveRunnerTarget: () => {
          targetStarted = true;
          return targetDeferred.promise;
        },
      },
    );

    const pendingResponse = request(app)
      .get("/api/adapters?companyId=company-1&environmentId=env-1")
      .then((res) => res);
    await vi.waitFor(() => {
      expect(targetStarted).toBe(true);
      expect(externalStarted).toBe(true);
      expect(disabledStarted).toBe(true);
    });

    targetDeferred.resolve({ driver: "local" });
    externalDeferred.resolve(undefined);
    disabledDeferred.resolve(["codex_local"]);

    const response = await pendingResponse;
    expect(response.status).toBe(200);
    const codex = (response.body as Array<{ type: string; disabled: boolean }>).find(
      (entry) => entry.type === "codex_local",
    );
    expect(codex?.disabled).toBe(true);
  });

  it("deduplicates concurrent in-flight resolveRunnerTarget calls without caching across sequential requests", async () => {
    const firstDeferred = deferred<RunnerTarget>();
    const resolveRunnerTarget = vi
      .fn<(companyId: string, environmentId?: string) => Promise<RunnerTarget>>()
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockResolvedValueOnce({ driver: "sandbox" });

    const app = createApp({}, { resolveRunnerTarget });

    const reqA = request(app)
      .get("/api/adapters?companyId=company-1&environmentId=env-1")
      .then((res) => res);
    const reqB = request(app)
      .get("/api/adapters?companyId=company-1&environmentId=env-1")
      .then((res) => res);

    await vi.waitFor(() => {
      expect(resolveRunnerTarget).toHaveBeenCalledTimes(1);
    });

    firstDeferred.resolve({ driver: "local" });
    const [resA, resB] = await Promise.all([reqA, reqB]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resolveRunnerTarget).toHaveBeenCalledTimes(1);

    const resC = await request(app).get("/api/adapters?companyId=company-1&environmentId=env-1");
    expect(resC.status).toBe(200);
    expect(resolveRunnerTarget).toHaveBeenCalledTimes(2);
  });

  it("caches managed disabled adapter types with short TTL and invalidates immediately on PATCH", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test-cloud-token");
    const managed = makeManagedSettingsDb({ disabledTypes: [] });
    const app = createApp(
      { isInstanceAdmin: true },
      { db: managed.db, resolveRunnerTarget: async () => ({ driver: "local" }) },
    );

    const first = await request(app).get("/api/adapters?companyId=company-1");
    expect(first.status).toBe(200);
    expect(managed.getSelectCount()).toBe(1);

    const second = await request(app).get("/api/adapters?companyId=company-1");
    expect(second.status).toBe(200);
    expect(managed.getSelectCount()).toBe(1);

    const patch = await request(app)
      .patch("/api/adapters/codex_local")
      .send({ disabled: true });
    expect(patch.status).toBe(200);
    expect(patch.body).toMatchObject({ type: "codex_local", disabled: true, changed: true });

    const afterPatch = await request(app).get("/api/adapters?companyId=company-1");
    expect(afterPatch.status).toBe(200);
    const codex = (afterPatch.body as Array<{ type: string; disabled: boolean }>).find(
      (entry) => entry.type === "codex_local",
    );
    expect(codex?.disabled).toBe(true);
  });

  it("fails closed on foreign company before calling resolveRunnerTarget or reading settings", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test-cloud-token");
    const managed = makeManagedSettingsDb({ disabledTypes: [] });
    const resolveRunnerTarget = vi.fn(async () => ({ driver: "local" }));
    const app = createApp(
      { companyIds: ["company-1"], isInstanceAdmin: false },
      { db: managed.db, resolveRunnerTarget },
    );

    const res = await request(app).get("/api/adapters?companyId=company-2");
    expect(res.status).toBe(403);
    expect(resolveRunnerTarget).not.toHaveBeenCalled();
    expect(mockWaitForExternalAdapters).not.toHaveBeenCalled();
    expect(managed.getSelectCount()).toBe(0);
  });

  it("preserves 422 managed_sandbox_unavailable fallback and 403 error propagation", async () => {
    const unavailableApp = createApp(
      {},
      {
        resolveRunnerTarget: async () => {
          throw unprocessable("Managed sandbox unavailable", { code: "managed_sandbox_unavailable" });
        },
      },
    );
    const unavailableRes = await request(unavailableApp).get("/api/adapters?companyId=company-1");
    expect(unavailableRes.status).toBe(200);

    const forbiddenApp = createApp(
      {},
      {
        resolveRunnerTarget: async () => {
          throw forbidden("Foreign environment", { code: "environment_company_mismatch" });
        },
      },
    );
    const forbiddenRes = await request(forbiddenApp).get("/api/adapters?companyId=company-1");
    expect(forbiddenRes.status).toBe(403);
  });
});

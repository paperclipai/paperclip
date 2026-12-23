import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  pluginCompanySettings,
  plugins,
  projects,
  withDedicatedDbConnection,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { createPluginWorkspaceFixture } from "../../__tests__/helpers/plugin-workspaces.js";
import { requireWorkspaceProviderWorker } from "../project-workspace-provider.js";
import { preparePluginWorkspace } from "../plugin-workspaces.js";
import { withExecutionWorkspaceLifecycleLock } from "../execution-workspace-lifecycle-lock.js";
import { withWorkspaceSourceLocks } from "../workspace-source-lock.js";
import { executionWorkspaceService } from "../execution-workspaces.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("warm workspace preparation performance", () => {
  let db: ReturnType<typeof createDb>;
  let stopDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("warm-workspace-prep-perf");
    db = createDb(started.connectionString, { maxConnections: 4 });
    stopDb = started.cleanup;
  });

  afterAll(async () => {
    await db?.$client.end();
    await stopDb?.();
  });

  it("validates requireWorkspaceProviderWorker in a single joined query and fails closed when disabled", async () => {
    const f = await createPluginWorkspaceFixture(db);
    let selectCalls = 0;
    const countingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: Parameters<typeof db.select>) => {
            selectCalls += 1;
            return target.select(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const plugin = await requireWorkspaceProviderWorker(countingDb, f.workers, f.companyId, f.pluginId, true);
    expect(plugin.id).toBe(f.pluginId);
    expect(selectCalls).toBe(1);

    await db.insert(pluginCompanySettings).values({
      companyId: f.companyId,
      pluginId: f.pluginId,
      enabled: false,
    });
    await expect(
      requireWorkspaceProviderWorker(countingDb, f.workers, f.companyId, f.pluginId, true),
    ).rejects.toThrow("The workspace storage plugin is unavailable");
  });

  it("deduplicates provider lookups, folds mergeMetadata into the single update, and still enforces pre/post authorization", async () => {
    const f = await createPluginWorkspaceFixture(db);
    const first = (await preparePluginWorkspace(db, f.workers, f.input))!;
    expect(first.providerRef).toBeTruthy();

    let pluginTableSelects = 0;
    const origSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      const builder = (origSelect as (...a: unknown[]) => ReturnType<typeof db.select>)(...args);
      const origFrom = builder.from.bind(builder);
      builder.from = ((table: unknown) => {
        if (table === plugins || table === pluginCompanySettings) {
          pluginTableSelects += 1;
        }
        return origFrom(table as Parameters<typeof origFrom>[0]);
      }) as typeof builder.from;
      return builder;
    }) as typeof db.select);

    try {
      const second = (await preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId: first.id,
        mergeMetadata: (prepared) => ({
          ...(prepared.metadata ?? {}),
          configFingerprint: { version: 1, workspaceHash: "hash-v2", lastEvaluatedAt: "2099-01-01T00:00:00.000Z" },
        }),
      }))!;

      expect(second.id).toBe(first.id);
      expect(second.metadata?.configFingerprint).toEqual({
        version: 1,
        workspaceHash: "hash-v2",
        lastEvaluatedAt: "2099-01-01T00:00:00.000Z",
      });
      expect(pluginTableSelects).toBe(3);
    } finally {
      selectSpy.mockRestore();
    }

    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, f.runId));
    const callSpy = vi.spyOn(f.workers, "call");
    await expect(
      preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId: first.id,
      }),
    ).rejects.toThrow("Workspace preparation no longer has an active run");
    expect(callSpy).not.toHaveBeenCalled();

    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, f.runId));
    const origCall = f.workers.call.bind(f.workers);
    callSpy.mockImplementationOnce(async (...args) => {
      const res = await origCall(...args);
      await db.update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, f.input.projectId!));
      return res;
    });
    await expect(
      preparePluginWorkspace(db, f.workers, {
        ...f.input,
        existingWorkspaceId: first.id,
      }),
    ).rejects.toThrow("Project was archived during workspace preparation");
  });

  it("updates execution workspace metadata without an extra pre-transaction identity read", async () => {
    const f = await createPluginWorkspaceFixture(db);
    const first = (await preparePluginWorkspace(db, f.workers, f.input))!;
    const svc = executionWorkspaceService(db);

    let outerSelectCalls = 0;
    const origSelect = db.select.bind(db);
    const spy = vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      outerSelectCalls += 1;
      return (origSelect as (...a: unknown[]) => ReturnType<typeof db.select>)(...args);
    }) as typeof db.select);
    try {
      const updated = await svc.update(first.id, {
        metadata: {
          ...(first.metadata ?? {}),
          customMarker: "verified",
        },
      });
      expect(updated?.id).toBe(first.id);
      expect(updated?.metadata?.customMarker).toBe("verified");
      expect(outerSelectCalls).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("combines advisory lock and idle timeout lookup in lifecycle and single-key source locks", async () => {
    const f = await createPluginWorkspaceFixture(db);
    const first = (await preparePluginWorkspace(db, f.workers, f.input))!;
    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, first.id));
    expect(row).toBeTruthy();

    const extractSqlText = (query: unknown): string => {
      if (typeof query === "string") return query;
      if (query && typeof query === "object" && "queryChunks" in query) {
        return (query as { queryChunks: unknown[] }).queryChunks
          .map((chunk) => {
            if (chunk && typeof chunk === "object" && "value" in chunk && Array.isArray((chunk as { value: unknown }).value)) {
              return (chunk as { value: string[] }).value.join("");
            }
            return "";
          })
          .join("");
      }
      return "";
    };

    const recordedSql: string[] = [];
    let restoreDedicated: (() => void) | undefined;
    await withDedicatedDbConnection(db, async (dedicated) => {
      const origReserve = dedicated.$client.reserve.bind(dedicated.$client);
      dedicated.$client.reserve = (async () => {
        const reserved = await origReserve();
        const origUnsafe = reserved.unsafe.bind(reserved);
        const wrappedReserved = new Proxy(reserved, {
          apply(target, thisArg, argArray) {
            const firstArg = argArray[0];
            if (Array.isArray(firstArg)) {
              recordedSql.push(firstArg.join(" "));
            }
            return Reflect.apply(target, thisArg, argArray);
          },
          get(target, prop, receiver) {
            if (prop === "unsafe") {
              return (query: string, ...rest: unknown[]) => {
                recordedSql.push(query);
                return origUnsafe(query, ...(rest as Parameters<typeof origUnsafe> extends [string, ...infer R] ? R : never));
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        return wrappedReserved;
      }) as typeof dedicated.$client.reserve;
      restoreDedicated = () => {
        dedicated.$client.reserve = origReserve;
      };
    });

    try {
      recordedSql.length = 0;
      const lifecycleResult = await withExecutionWorkspaceLifecycleLock(db, first.id, async () => "locked");
      expect(lifecycleResult).toBe("locked");
      expect(recordedSql).toHaveLength(2);
      expect(recordedSql[0]).toContain("pg_advisory_lock");
      expect(recordedSql[0]).toContain("idle_session_timeout");
      expect(recordedSql[1]).toContain("pg_advisory_unlock");

      recordedSql.length = 0;
      const sourceResult = await withWorkspaceSourceLocks(
        db,
        { companyId: f.companyId, issueIds: [f.issueId] },
        async () => "source-locked",
      );
      expect(sourceResult).toBe("source-locked");
      expect(recordedSql).toHaveLength(2);
      expect(recordedSql[0]).toContain("pg_advisory_lock");
      expect(recordedSql[0]).toContain("idle_session_timeout");
      expect(recordedSql[1]).toContain("pg_advisory_unlock");
    } finally {
      restoreDedicated?.();
    }
  });
});

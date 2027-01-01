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
import { meterDatabaseStatements } from "../../__tests__/helpers/database-statement-meter.js";
import { createPluginWorkspaceFixture } from "../../__tests__/helpers/plugin-workspaces.js";
import { requireWorkspaceProviderWorker } from "../project-workspace-provider.js";
import { preparePluginWorkspace } from "../plugin-workspaces.js";
import { withExecutionWorkspaceLifecycleLock } from "../execution-workspace-lifecycle-lock.js";
import { withWorkspaceSourceLocks } from "../workspace-source-lock.js";
import { executionWorkspaceService } from "../execution-workspaces.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("warm workspace preparation performance", () => {
  let db: ReturnType<typeof createDb>;
  let databaseUrl = "";
  let stopDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("warm-workspace-prep-perf");
    databaseUrl = started.connectionString;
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

    let meter: ReturnType<typeof meterDatabaseStatements> | undefined;
    await withDedicatedDbConnection(db, async (dedicated) => {
      meter = meterDatabaseStatements(dedicated, databaseUrl);
    });

    try {
      meter!.startLog();
      const lifecycleResult = await withExecutionWorkspaceLifecycleLock(db, first.id, async () => "locked");
      const lifecycleSql = meter!.stopLog().map((entry) => entry.sql);
      expect(lifecycleResult).toBe("locked");
      expect(lifecycleSql).toHaveLength(2);
      expect(lifecycleSql[0]).toContain("pg_advisory_lock");
      expect(lifecycleSql[0]).toContain("idle_session_timeout");
      expect(lifecycleSql[1]).toContain("pg_advisory_unlock");

      meter!.startLog();
      const sourceResult = await withWorkspaceSourceLocks(
        db,
        { companyId: f.companyId, issueIds: [f.issueId] },
        async () => "source-locked",
      );
      const sourceSql = meter!.stopLog().map((entry) => entry.sql);
      expect(sourceResult).toBe("source-locked");
      expect(sourceSql).toHaveLength(2);
      expect(sourceSql[0]).toContain("pg_advisory_lock");
      expect(sourceSql[0]).toContain("idle_session_timeout");
      expect(sourceSql[1]).toContain("pg_advisory_unlock");
    } finally {
      meter?.uninstall();
    }
  });
});

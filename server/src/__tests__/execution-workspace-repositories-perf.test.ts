import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, createDb, executionWorkspaceRepositories, executionWorkspaces,
  heartbeatRuns, issues, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, type Db,
} from "@paperclipai/db";
import { executionWorkspaceRepositoryService } from "../services/execution-workspace-repositories.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { addReadyWorkspaceHistoryRepository, createWorkspacePreparationHistoryFixture } from "./helpers/workspace-preparation-history-fixture.js";

const catalog = vi.hoisted(() => ({ list: vi.fn(async () => ({ repositories: [] })) }));
const materializeHook = vi.hoisted(() => ({ override: null as ((...args: unknown[]) => Promise<unknown>) | null }));
vi.mock("../services/tool-access.js", () => ({ toolAccessService: () => ({ listProjectRepositories: catalog.list }) }));
vi.mock("../services/managed-repository-checkout.js", async () => {
  const actual = await vi.importActual<typeof import("../services/managed-repository-checkout.js")>("../services/managed-repository-checkout.js");
  return {
    ...actual,
    materializeManagedProjectWorkspace: (...args: Parameters<typeof actual.materializeManagedProjectWorkspace>) =>
      materializeHook.override ? materializeHook.override(...args) : actual.materializeManagedProjectWorkspace(...args),
  };
});

type QueryWave = { tables: string[]; inTx: boolean; peak: number };

const TABLE_NAMES = new Map<unknown, string>([
  [agents, "agents"], [projects, "projects"], [heartbeatRuns, "heartbeat_runs"],
  [issues, "issues"], [executionWorkspaces, "execution_workspaces"], [executionWorkspaceRepositories, "execution_workspace_repositories"],
]);

function createWaveInstrumentedDb(realDb: Db) {
  const waves: QueryWave[] = [];
  let active = 0, currentWave: QueryWave | null = null;
  const executions = new WeakMap<object, Promise<unknown>>(), wrapped = new WeakSet<object>();

  function record<T>(table: string, inTx: boolean, run: () => Promise<T>): Promise<T> {
    if (active === 0) {
      currentWave = { tables: [], inTx, peak: 0 };
      waves.push(currentWave);
    }
    active += 1;
    currentWave!.tables.push(table);
    if (active > currentWave!.peak) currentWave!.peak = active;
    return run().finally(() => {
      active -= 1;
    });
  }

  function wrapQuery(target: object, table: string, inTx: boolean): object {
    if (wrapped.has(target)) return target;
    const proxy = new Proxy(target, {
      get(obj, prop) {
        if (prop === "then") {
          return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
            let pending = executions.get(obj);
            if (!pending) {
              pending = record(table, inTx, () => Promise.resolve(obj));
              executions.set(obj, pending);
            }
            return pending.then(onFulfilled, onRejected);
          };
        }
        const value = Reflect.get(obj, prop, obj);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const next = value.apply(obj, args);
          return next && (typeof next === "object" || typeof next === "function") ? wrapQuery(next, table, inTx) : next;
        };
      },
    });
    wrapped.add(proxy);
    return proxy;
  }

  function wrapDb<T extends object>(target: T, inTx: boolean): T {
    if (wrapped.has(target)) return target;
    const proxy = new Proxy(target, {
      get(obj, prop) {
        if (prop === "select") {
          const origSelect = Reflect.get(obj, prop, obj) as (...args: unknown[]) => object;
          return (...args: unknown[]) => {
            const builder = origSelect.apply(obj, args);
            return new Proxy(builder, {
              get(bObj, bProp) {
                if (bProp === "from") {
                  const origFrom = Reflect.get(bObj, bProp, bObj) as (table: unknown) => object;
                  return (table: unknown) => wrapQuery(origFrom.call(bObj, table), TABLE_NAMES.get(table) ?? "other", inTx);
                }
                const value = Reflect.get(bObj, bProp, bObj);
                return typeof value === "function" ? value.bind(bObj) : value;
              },
            });
          };
        }
        if (prop === "transaction") {
          const origTx = Reflect.get(obj, prop, obj) as (fn: (tx: object) => Promise<unknown>, ...rest: unknown[]) => Promise<unknown>;
          return (fn: (tx: object) => Promise<unknown>, ...rest: unknown[]) =>
            origTx.call(obj, (tx: object) => fn(wrapDb(tx, true)), ...rest);
        }
        const value = Reflect.get(obj, prop, obj);
        return typeof value === "function" ? value.bind(obj) : value;
      },
    });
    wrapped.add(proxy);
    return proxy;
  }

  return { db: wrapDb(realDb, false), waves, reset: () => { waves.length = 0; } };
}

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("executionWorkspaceRepositoryService parallel DB waves", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db, directory: string, projectAId: string, projectBId: string;
  let fixture: Awaited<ReturnType<typeof createWorkspacePreparationHistoryFixture>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-workspace-repos-waves-");
    db = createDb(database.connectionString);
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-repos-waves-"));
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    catalog.list.mockClear();
    materializeHook.override = null;
    fixture = await createWorkspacePreparationHistoryFixture(db, path.join(directory, `run-${randomUUID()}`), {
      workspaces: 0, sharedRoots: 0, sources: 0, readers: 0,
    });
    const [projectA, projectB] = await db.insert(projects).values([
      { companyId: fixture.companyId, name: "Shared project" },
      { companyId: fixture.companyId, name: "Distinct workspace project" },
    ]).returning();
    projectAId = projectA!.id;
    projectBId = projectB!.id;
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });

  const findPolicyWave = (waves: QueryWave[]) =>
    waves.find(w => !w.inTx && !w.tables.includes("issues") && w.tables.includes("agents") && w.tables.includes("heartbeat_runs"));

  it("collapses requiresAnonymousAcquisition to 1 wave and deduplicates shared projectId", async () => {
    await db.update(issues).set({ projectId: projectAId }).where(eq(issues.id, fixture.issueId));
    await db.update(executionWorkspaces).set({ projectId: projectAId }).where(eq(executionWorkspaces.id, fixture.workspaceId));

    const instrumented = createWaveInstrumentedDb(db);
    await executionWorkspaceRepositoryService(instrumented.db).assertPublicationAllowed(fixture.input);
    const bindingWave = instrumented.waves.find(w =>
      !w.inTx && w.tables.includes("issues") && w.tables.includes("execution_workspaces"));
    expect(bindingWave?.peak).toBeGreaterThanOrEqual(2);
    const sharedPolicyWave = findPolicyWave(instrumented.waves);
    expect(sharedPolicyWave?.peak).toBeGreaterThanOrEqual(3);
    expect(sharedPolicyWave?.tables.filter(t => t === "projects")).toHaveLength(1);

    await db.update(executionWorkspaces).set({ projectId: projectBId }).where(eq(executionWorkspaces.id, fixture.workspaceId));
    instrumented.reset();
    await executionWorkspaceRepositoryService(instrumented.db).assertPublicationAllowed(fixture.input);
    const distinctPolicyWave = findPolicyWave(instrumented.waves);
    expect(distinctPolicyWave?.peak).toBeGreaterThanOrEqual(4);
    expect(distinctPolicyWave?.tables.filter(t => t === "projects")).toHaveLength(2);

    await db.update(issues).set({ projectId: null }).where(eq(issues.id, fixture.issueId));
    await db.update(executionWorkspaces).set({ projectId: null }).where(eq(executionWorkspaces.id, fixture.workspaceId));
    instrumented.reset();
    await executionWorkspaceRepositoryService(instrumented.db).assertPublicationAllowed(fixture.input);
    const nullProjectPolicyWave = findPolicyWave(instrumented.waves);
    expect(nullProjectPolicyWave?.peak).toBeGreaterThanOrEqual(2);
    expect(nullProjectPolicyWave?.tables.filter(t => t === "projects")).toHaveLength(0);
  });

  it("preserves 403 error precedence for missing agent and invalid workspace binding", async () => {
    const service = executionWorkspaceRepositoryService(db);
    await expect(service.assertPublicationAllowed({ ...fixture.input, agentId: randomUUID() }))
      .rejects.toMatchObject({ status: 403, message: "Task repository agent is unavailable" });
    await expect(service.assertPublicationAllowed({ ...fixture.input, workspaceId: randomUUID() }))
      .rejects.toMatchObject({ status: 403, message: "Task repository publication binding is unavailable" });
  });

  it("overlaps assertCurrentControllerAcquisition issue and workspace reads during prepareForAdmission", async () => {
    await db.update(issues).set({ projectId: projectAId }).where(eq(issues.id, fixture.issueId));
    await db.update(executionWorkspaces).set({ projectId: projectAId }).where(eq(executionWorkspaces.id, fixture.workspaceId));
    const repository = await addReadyWorkspaceHistoryRepository(db, fixture);

    const instrumented = createWaveInstrumentedDb(db);
    const prepared = await executionWorkspaceRepositoryService(instrumented.db).prepareForAdmission(fixture.input);
    expect(prepared).toHaveLength(1);
    expect(prepared[0]!.id).toBe(repository.row.id);
    const issueWorkspaceWaves = instrumented.waves.filter(w =>
      !w.inTx && w.tables.includes("issues") && w.tables.includes("execution_workspaces"));
    expect(issueWorkspaceWaves.length).toBeGreaterThanOrEqual(2);
    for (const wave of issueWorkspaceWaves) expect(wave.peak).toBeGreaterThanOrEqual(2);
    const serialBindingPairs = instrumented.waves.filter((w, index) => {
      const next = instrumented.waves[index + 1];
      return !w.inTx && !next?.inTx && w.peak === 1 && next?.peak === 1
        && ((w.tables.includes("issues") && next.tables.includes("execution_workspaces"))
          || (w.tables.includes("execution_workspaces") && next.tables.includes("issues")));
    });
    expect(serialBindingPairs).toHaveLength(0);
  });

  it("overlaps inheritSelections initial reads in db.transaction with identical persistence parity", async () => {
    await db.update(issues).set({ projectId: projectAId }).where(eq(issues.id, fixture.issueId));
    await db.update(executionWorkspaces).set({ projectId: projectAId }).where(eq(executionWorkspaces.id, fixture.workspaceId));
    const parentRepo = await addReadyWorkspaceHistoryRepository(db, fixture);

    const childDir = await fs.realpath(await fs.mkdtemp(path.join(directory, "child-")));
    const childWorkspaceId = randomUUID(), childIssueId = randomUUID(), childRunId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: childWorkspaceId, companyId: fixture.companyId, projectId: projectAId, cwd: childDir,
      name: "Child task workspace", mode: "shared_workspace", strategyType: "operator_directory",
    });
    await db.insert(issues).values({
      id: childIssueId, companyId: fixture.companyId, projectId: projectAId, parentId: fixture.issueId,
      title: "Child task", responsibleUserId: fixture.userId, assigneeAgentId: fixture.agentId, executionWorkspaceId: childWorkspaceId,
    });
    await db.update(executionWorkspaces).set({ sourceIssueId: childIssueId }).where(eq(executionWorkspaces.id, childWorkspaceId));
    await db.insert(heartbeatRuns).values({
      id: childRunId, companyId: fixture.companyId, agentId: fixture.agentId, responsibleUserId: fixture.userId,
      status: "running", issueId: childIssueId, contextSnapshot: { issueId: childIssueId },
    });
    await db.update(issues).set({ executionRunId: childRunId }).where(eq(issues.id, childIssueId));

    const instrumented = createWaveInstrumentedDb(db);
    const stopAfterInherit = vi.fn(async () => { throw new Error("STOP_AFTER_INHERIT_SELECTIONS"); });
    materializeHook.override = stopAfterInherit;
    try {
      await expect(executionWorkspaceRepositoryService(instrumented.db).prepareForAdmission({
        companyId: fixture.companyId, issueId: childIssueId, workspaceId: childWorkspaceId, cwd: childDir,
        agentId: fixture.agentId, runId: childRunId, responsibleUserId: fixture.userId, inheritRepositorySelections: true,
      })).rejects.toThrow("STOP_AFTER_INHERIT_SELECTIONS");
    } finally {
      materializeHook.override = null;
    }
    expect(stopAfterInherit).toHaveBeenCalledOnce();

    const txWave = instrumented.waves.find(w =>
      w.inTx && w.tables.includes("execution_workspaces")
      && w.tables.includes("execution_workspace_repositories") && w.tables.includes("issues"));
    expect(txWave).toBeDefined();
    expect(txWave!.peak).toBeGreaterThanOrEqual(3);
    expect(txWave!.tables).toEqual(expect.arrayContaining([
      "execution_workspaces", "execution_workspace_repositories", "issues",
    ]));

    const inherited = await db.select().from(executionWorkspaceRepositories).where(and(
      eq(executionWorkspaceRepositories.companyId, fixture.companyId),
      eq(executionWorkspaceRepositories.executionWorkspaceId, childWorkspaceId)));
    expect(inherited).toHaveLength(1);
    expect(inherited[0]!.requestKey).toBe(`inherited:${parentRepo.row.id}`);

    const logs = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, fixture.companyId), eq(activityLog.entityId, childWorkspaceId),
      eq(activityLog.action, "workspace.repository.requested")));
    expect(logs).toHaveLength(1);
  });
});

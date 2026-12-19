import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, createDb, executionWorkspaceRepositories, executionWorkspaces,
  heartbeatRuns, issues, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, type Db,
} from "@paperclipai/db";
import { executionWorkspaceRepositoryService } from "../services/execution-workspace-repositories.js";
import { clearMembershipReadCacheForDb } from "../services/membership-read-cache.js";
import { meterDatabaseStatements, type MeteredStatement } from "./helpers/database-statement-meter.js";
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

function countPolicyProjectQueries(log: MeteredStatement[]) {
  return log.filter(entry =>
    entry.sql.includes('from "projects"') && entry.sql.includes('"projects"."id" = $1')).length;
}

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("executionWorkspaceRepositoryService parallel DB waves", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db, directory: string, projectAId: string, projectBId: string;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let fixture: Awaited<ReturnType<typeof createWorkspacePreparationHistoryFixture>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-workspace-repos-waves-");
    db = createDb(database.connectionString);
    meter = meterDatabaseStatements(db, database.connectionString);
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
    meter?.uninstall();
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });

  async function measure(run: () => Promise<unknown>) {
    const before = meter.read();
    meter.startLog();
    let log: MeteredStatement[] = [];
    try {
      await run();
    } finally {
      log = meter.stopLog();
    }
    const after = meter.read();
    return {
      statements: after.statements - before.statements,
      waits: after.waits - before.waits,
      transactions: after.transactions - before.transactions,
      log,
    };
  }

  it("collapses requiresAnonymousAcquisition to 1 wave and deduplicates shared projectId", async () => {
    const service = executionWorkspaceRepositoryService(db);
    await db.update(issues).set({ projectId: projectAId }).where(eq(issues.id, fixture.issueId));
    await db.update(executionWorkspaces).set({ projectId: projectAId }).where(eq(executionWorkspaces.id, fixture.workspaceId));

    clearMembershipReadCacheForDb(db);
    const shared = await measure(() => service.assertPublicationAllowed(fixture.input));
    expect(countPolicyProjectQueries(shared.log)).toBe(1);
    expect(shared.statements - shared.waits).toBeGreaterThanOrEqual(5);

    await db.update(executionWorkspaces).set({ projectId: projectBId }).where(eq(executionWorkspaces.id, fixture.workspaceId));
    clearMembershipReadCacheForDb(db);
    const distinct = await measure(() => service.assertPublicationAllowed(fixture.input));
    expect(countPolicyProjectQueries(distinct.log)).toBe(2);
    expect(distinct.statements).toBe(shared.statements + 1);
    expect(distinct.waits).toBe(shared.waits);

    await db.update(issues).set({ projectId: null }).where(eq(issues.id, fixture.issueId));
    await db.update(executionWorkspaces).set({ projectId: null }).where(eq(executionWorkspaces.id, fixture.workspaceId));
    clearMembershipReadCacheForDb(db);
    const nullProjects = await measure(() => service.assertPublicationAllowed(fixture.input));
    expect(countPolicyProjectQueries(nullProjects.log)).toBe(0);
    expect(nullProjects.statements).toBeLessThan(shared.statements);
  });

  it("preserves 403 error precedence for missing agent and invalid workspace binding", async () => {
    const service = executionWorkspaceRepositoryService(db);
    await expect(service.assertPublicationAllowed({ ...fixture.input, agentId: randomUUID() }))
      .rejects.toMatchObject({ status: 403, message: "Task repository agent is unavailable" });
    await expect(service.assertPublicationAllowed({ ...fixture.input, workspaceId: randomUUID() }))
      .rejects.toMatchObject({ status: 403, message: "Task repository publication binding is unavailable" });
  });

  it("overlaps assertCurrentControllerAcquisition issue and workspace reads during prepareForAdmission", async () => {
    const service = executionWorkspaceRepositoryService(db);
    await db.update(issues).set({ projectId: projectAId }).where(eq(issues.id, fixture.issueId));
    await db.update(executionWorkspaces).set({ projectId: projectAId }).where(eq(executionWorkspaces.id, fixture.workspaceId));
    const repository = await addReadyWorkspaceHistoryRepository(db, fixture);

    let prepared: Awaited<ReturnType<typeof service.prepareForAdmission>> = [];
    const result = await measure(async () => {
      prepared = await service.prepareForAdmission(fixture.input);
    });
    expect(prepared).toHaveLength(1);
    expect(prepared[0]!.id).toBe(repository.row.id);
    expect(countPolicyProjectQueries(result.log)).toBe(5);
    expect(result.statements - result.waits).toBeGreaterThanOrEqual(20);
  });

  it("overlaps inheritSelections initial reads in db.transaction with identical persistence parity", async () => {
    const service = executionWorkspaceRepositoryService(db);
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

    const stopAfterInherit = vi.fn(async () => { throw new Error("STOP_AFTER_INHERIT_SELECTIONS"); });
    materializeHook.override = stopAfterInherit;
    const result = await measure(async () => {
      try {
        await expect(service.prepareForAdmission({
          companyId: fixture.companyId, issueId: childIssueId, workspaceId: childWorkspaceId, cwd: childDir,
          agentId: fixture.agentId, runId: childRunId, responsibleUserId: fixture.userId, inheritRepositorySelections: true,
        })).rejects.toThrow("STOP_AFTER_INHERIT_SELECTIONS");
      } finally {
        materializeHook.override = null;
      }
    });
    expect(stopAfterInherit).toHaveBeenCalledOnce();
    expect(result.transactions).toBe(1);

    const txSql = result.log.filter(entry => entry.inTransaction).map(entry => entry.sql);
    expect(txSql.some(s => s.includes('from "execution_workspaces"') && s.includes("for update"))).toBe(true);
    expect(txSql.some(s => s.includes('from "execution_workspace_repositories"'))).toBe(true);
    expect(txSql.some(s => s.includes('from "issues"'))).toBe(true);
    expect(result.statements - result.waits).toBeGreaterThanOrEqual(15);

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

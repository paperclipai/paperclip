import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, executionWorkspaces, issues, projects, type Db } from "@paperclipai/db";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { TERMINAL_WORKSPACE_HOLD_KEY } from "../services/terminal-workspace-retry.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_TERMINAL_WORKSPACE_SHARED_TREE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const DAY = 86_400_000;

// Many shared-workspace records point at one project tree, and their tasks are
// terminal but the tree is not merged, so the sweep keeps every record. Each
// rotation used to run a fresh git status for the same tree on every page.
(support.supported ? describe : describe.skip)("terminal sweep of shared project trees", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("terminal-workspace-shared-tree-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 120_000);
  afterEach(async () => { await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  async function seed(records: number, tree: string) {
    const old = new Date(Date.now() - 10 * DAY);
    const companyId = randomUUID(), projectId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Shared", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(projects).values({ id: projectId, companyId, name: "Project", status: "in_progress" });
    await db.insert(agents).values({ id: randomUUID(), companyId, name: "Agent", role: "engineer", status: "idle", adapterType: "process" });
    const ids: string[] = [];
    for (let index = 0; index < records; index++) {
      const id = randomUUID(), issueId = randomUUID();
      await db.insert(executionWorkspaces).values({ id, companyId, projectId, mode: "shared_workspace", strategyType: "project_primary",
        name: id, status: "active", providerType: "local_fs", cwd: tree, createdAt: old, updatedAt: old });
      await db.insert(issues).values({ id: issueId, companyId, projectId, title: `task ${index}`, status: index % 2 ? "cancelled" : "done",
        executionWorkspaceId: id, completedAt: index % 2 ? null : old, cancelledAt: index % 2 ? old : null, updatedAt: old });
      await db.update(executionWorkspaces).set({ sourceIssueId: issueId, updatedAt: old }).where(eq(executionWorkspaces.id, id));
      ids.push(id);
    }
    return ids;
  }

  function serviceWithCounter(clock: { at: number }, tree = { dirty: false, merged: false }) {
    const inspected: string[] = [];
    const service = executionWorkspaceService(db, { workspaceReaperCooldownDays: 1, now: () => new Date(clock.at),
      inspectGitCloseReadiness: async workspace => {
        inspected.push(workspace.id);
        return { statusInspectionSucceeded: true, warnings: [], git: { repoRoot: workspace.cwd, workspacePath: workspace.cwd, branchName: null,
          baseRef: null, hasDirtyTrackedFiles: false, hasUntrackedFiles: tree.dirty, dirtyEntryCount: 0, untrackedEntryCount: tree.dirty ? 1 : 0,
          aheadCount: 0, behindCount: 0, isMergedIntoBase: tree.merged, createdByRuntime: false } };
      } });
    return { service, inspected };
  }

  async function rotation(service: ReturnType<typeof executionWorkspaceService>, limit: number) {
    const totals = { checked: 0, skippedUndelivered: 0, skippedBackoff: 0, archived: 0 };
    for (let page = 0; page < 100; page++) {
      const result = await service.sweepTerminalWorkspaces(limit, undefined, { compact: false });
      totals.checked += result.checked;
      totals.skippedUndelivered += result.skippedUndelivered;
      totals.skippedBackoff += result.skippedBackoff;
      totals.archived += result.archived;
      if (result.checked < limit) return totals;
    }
    throw new Error("rotation did not complete");
  }

  it("inspects a kept shared tree once per rotation instead of once per page, without writing holds", async () => {
    await seed(20, "/srv/project-tree");
    const clock = { at: Date.now() };
    const { service, inspected } = serviceWithCounter(clock);
    const first = await rotation(service, 5);
    expect(first).toMatchObject({ checked: 20, skippedUndelivered: 20, archived: 0 });
    expect(inspected).toHaveLength(1);
    const rows = await db.select().from(executionWorkspaces);
    expect(rows.every(row => row.status === "active")).toBe(true);
    expect(rows.every(row => row.metadata?.[TERMINAL_WORKSPACE_HOLD_KEY] === undefined)).toBe(true);
    // A new rotation starts with an empty memo.
    await rotation(service, 5);
    expect(inspected).toHaveLength(2);
  });

  it("never archives on a reused result: a tree that changed after an earlier page keeps the row", async () => {
    const ids = await seed(2, "/srv/project-tree");
    const clock = { at: Date.now() };
    const tree = { dirty: false, merged: true };
    const { service, inspected } = serviceWithCounter(clock, tree);
    const page1 = await service.sweepTerminalWorkspaces(1, undefined, { compact: false });
    expect(page1.archived).toBe(1);
    tree.dirty = true;
    const page2 = await service.sweepTerminalWorkspaces(1, undefined, { compact: false });
    expect(page2.archived).toBe(0);
    expect(inspected).toHaveLength(2);
    const rows = await db.select().from(executionWorkspaces);
    expect(rows.filter(row => row.status === "active")).toHaveLength(1);
    expect(ids).toContain(rows.find(row => row.status === "active")!.id);
  });

  it("drops reused results when a hint arrives or the entry expires", async () => {
    await seed(3, "/srv/project-tree");
    const clock = { at: Date.now() };
    const { service, inspected } = serviceWithCounter(clock);
    await service.sweepTerminalWorkspaces(1, undefined, { compact: false });
    expect(inspected).toHaveLength(1);
    service.terminalWorkspaceWorkSettled(new Set([`issue:${randomUUID()}`]));
    await service.sweepTerminalWorkspaces(1, undefined, { compact: false });
    expect(inspected).toHaveLength(2);
    clock.at += 61_000;
    await service.sweepTerminalWorkspaces(1, undefined, { compact: false });
    expect(inspected).toHaveLength(3);
  });
});

import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  budgetPolicies,
  goals,
  issues,
  pluginManagedResources,
  plugins,
  projectGoals,
  projects,
  projectWorkspaces,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import { listProjectWorkspaceProviders } from "./project-workspace-provider.js";

const MAX_CONCURRENT_ARCHIVED_LIST_READS = 4;

type ProjectRow = typeof projects.$inferSelect;
type ProjectWorkspaceRow = typeof projectWorkspaces.$inferSelect;
type WorkspaceRuntimeServiceRow = typeof workspaceRuntimeServices.$inferSelect;

export type ArchivedProjectWorkspaceBundle = {
  workspaceRows: ProjectWorkspaceRow[];
  runtimeServicesByWorkspaceId: Map<string, WorkspaceRuntimeServiceRow[]>;
};

export type ArchivedProjectListGoalLink = {
  projectId: string;
  goalId: string;
  goalTitle: string;
};

export type ArchivedProjectManagedRow = {
  id: string;
  pluginId: string;
  pluginKey: string;
  manifestJson: { displayName?: string | null };
  resourceKind: string;
  resourceKey: string;
  resourceId: string;
  defaultsJson: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
};

export type ArchivedProjectListData = {
  rows: ProjectRow[];
  workspaceBundle: ArchivedProjectWorkspaceBundle;
  taskCountRows: Array<{ projectId: string | null; count: number }>;
  providerCatalog: Awaited<ReturnType<typeof listProjectWorkspaceProviders>>;
  goalLinks: ArchivedProjectListGoalLink[];
  managedRows: ArchivedProjectManagedRow[];
  budgetRows: Array<{ scopeId: string; amount: number; windowKind: string }>;
};

export async function loadArchivedProjectListData(
  db: Db,
  companyId: string,
  loadWorkspaceBundle: () => Promise<ArchivedProjectWorkspaceBundle>,
): Promise<ArchivedProjectListData | null> {
  let rows: ProjectRow[] = [];
  let workspaceBundle: ArchivedProjectWorkspaceBundle = {
    workspaceRows: [],
    runtimeServicesByWorkspaceId: new Map(),
  };
  let taskCountRows: Array<{ projectId: string | null; count: number }> = [];
  let providerCatalog: Awaited<ReturnType<typeof listProjectWorkspaceProviders>> = [];
  let goalLinks: ArchivedProjectListGoalLink[] = [];
  let managedRows: ArchivedProjectManagedRow[] = [];
  let budgetRows: Array<{ scopeId: string; amount: number; windowKind: string }> = [];

  let nextTaskIndex = 0;
  let firstError: unknown;
  let hasError = false;
  let isEmpty = false;

  const tasks: Array<() => Promise<void>> = [
    async () => {
      rows = await db.select().from(projects).where(eq(projects.companyId, companyId));
      if (rows.length === 0) isEmpty = true;
    },
    async () => {
      workspaceBundle = await loadWorkspaceBundle();
    },
    async () => {
      taskCountRows = await db
        .select({
          projectId: issues.projectId,
          count: sql<number>`count(*)::int`,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), isNotNull(issues.projectId), isNull(issues.conversationAgentId)))
        .groupBy(issues.projectId);
    },
    async () => {
      providerCatalog = await listProjectWorkspaceProviders(db, companyId);
    },
    async () => {
      goalLinks = await db
        .select({
          projectId: projectGoals.projectId,
          goalId: projectGoals.goalId,
          goalTitle: goals.title,
        })
        .from(projectGoals)
        .innerJoin(goals, eq(projectGoals.goalId, goals.id))
        .where(eq(projectGoals.companyId, companyId));
    },
    async () => {
      managedRows = await db
        .select({
          id: pluginManagedResources.id,
          pluginId: pluginManagedResources.pluginId,
          pluginKey: pluginManagedResources.pluginKey,
          manifestJson: plugins.manifestJson,
          resourceKind: pluginManagedResources.resourceKind,
          resourceKey: pluginManagedResources.resourceKey,
          resourceId: pluginManagedResources.resourceId,
          defaultsJson: pluginManagedResources.defaultsJson,
          createdAt: pluginManagedResources.createdAt,
          updatedAt: pluginManagedResources.updatedAt,
        })
        .from(pluginManagedResources)
        .innerJoin(plugins, eq(pluginManagedResources.pluginId, plugins.id))
        .where(
          and(
            eq(pluginManagedResources.companyId, companyId),
            eq(pluginManagedResources.resourceKind, "project"),
          ),
        );
    },
    async () => {
      budgetRows = await db
        .select({
          scopeId: budgetPolicies.scopeId,
          amount: budgetPolicies.amount,
          windowKind: budgetPolicies.windowKind,
        })
        .from(budgetPolicies)
        .where(
          and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.scopeType, "project"),
            eq(budgetPolicies.metric, "billed_cents"),
            eq(budgetPolicies.isActive, true),
          ),
        );
    },
  ];

  const runWorker = async () => {
    while (!hasError && !isEmpty && nextTaskIndex < tasks.length) {
      const taskIndex = nextTaskIndex;
      nextTaskIndex += 1;
      try {
        await tasks[taskIndex]!();
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
  };

  const workerCount = Math.min(MAX_CONCURRENT_ARCHIVED_LIST_READS, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (hasError) throw firstError;
  if (isEmpty || rows.length === 0) return null;

  return {
    rows,
    workspaceBundle,
    taskCountRows,
    providerCatalog,
    goalLinks,
    managedRows,
    budgetRows,
  };
}

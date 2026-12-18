import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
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
import { createConcurrencyLimiter } from "./attention-summary-enrichment.js";
import { listProjectWorkspaceProviders } from "./project-workspace-provider.js";
import { listCurrentRuntimeServicesForProjectWorkspaces } from "./workspace-runtime-read-model.js";

const MAX_CONCURRENT_ARCHIVED_LIST_READS = 4;

type ProjectRow = typeof projects.$inferSelect;
type ProjectWorkspaceRow = typeof projectWorkspaces.$inferSelect;
type WorkspaceRuntimeServiceRow = typeof workspaceRuntimeServices.$inferSelect;

export type ProjectWorkspaceBundle = {
  workspaceRows: ProjectWorkspaceRow[];
  runtimeServicesByWorkspaceId: Map<string, WorkspaceRuntimeServiceRow[]>;
};

export type ProjectTaskCountRow = {
  projectId: string | null;
  count: number;
};

export type ProjectGoalLinkRow = {
  projectId: string;
  goalId: string;
  goalTitle: string;
};

export type ProjectManagedPluginRow = {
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

export type ProjectBudgetRow = {
  scopeId: string;
  amount: number;
  windowKind: string;
};

export type ArchivedProjectListData = {
  rows: ProjectRow[];
  workspaceBundle: ProjectWorkspaceBundle;
  taskCountRows: ProjectTaskCountRow[];
  providerCatalog: Awaited<ReturnType<typeof listProjectWorkspaceProviders>>;
  goalLinks: ProjectGoalLinkRow[];
  managedRows: ProjectManagedPluginRow[];
  budgetRows: ProjectBudgetRow[];
};

export async function loadProjectWorkspaceBundle(
  db: Db,
  companyId: string,
  projectIds?: string[],
): Promise<ProjectWorkspaceBundle> {
  const workspaceRows = await db
    .select()
    .from(projectWorkspaces)
    .where(
      projectIds
        ? and(eq(projectWorkspaces.companyId, companyId), inArray(projectWorkspaces.projectId, projectIds))
        : eq(projectWorkspaces.companyId, companyId),
    )
    .orderBy(desc(projectWorkspaces.isPrimary), asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id));
  const runtimeServicesByWorkspaceId =
    workspaceRows.length === 0
      ? new Map<string, WorkspaceRuntimeServiceRow[]>()
      : await listCurrentRuntimeServicesForProjectWorkspaces(
          db,
          companyId,
          workspaceRows.map((workspace) => workspace.id),
        );
  return { workspaceRows, runtimeServicesByWorkspaceId };
}

export function loadProjectTaskCounts(
  db: Db,
  companyId: string,
  projectIds?: string[],
): Promise<ProjectTaskCountRow[]> {
  return db
    .select({
      projectId: issues.projectId,
      count: sql<number>`count(*)::int`,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        projectIds ? inArray(issues.projectId, projectIds) : isNotNull(issues.projectId),
        isNull(issues.conversationAgentId),
      ),
    )
    .groupBy(issues.projectId);
}

export function loadProjectGoalLinks(
  db: Db,
  companyId: string,
  projectIds?: string[],
): Promise<ProjectGoalLinkRow[]> {
  return db
    .select({
      projectId: projectGoals.projectId,
      goalId: projectGoals.goalId,
      goalTitle: goals.title,
    })
    .from(projectGoals)
    .innerJoin(goals, eq(projectGoals.goalId, goals.id))
    .where(projectIds ? inArray(projectGoals.projectId, projectIds) : eq(projectGoals.companyId, companyId));
}

export function loadProjectManagedRows(
  db: Db,
  companyId: string,
  projectIds?: string[],
): Promise<ProjectManagedPluginRow[]> {
  return db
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
      projectIds
        ? and(
            eq(pluginManagedResources.companyId, companyId),
            eq(pluginManagedResources.resourceKind, "project"),
            inArray(pluginManagedResources.resourceId, projectIds),
          )
        : and(
            eq(pluginManagedResources.companyId, companyId),
            eq(pluginManagedResources.resourceKind, "project"),
          ),
    );
}

export function loadProjectBudgetRows(
  db: Db,
  companyId: string,
  projectIds?: string[],
): Promise<ProjectBudgetRow[]> {
  return db
    .select({
      scopeId: budgetPolicies.scopeId,
      amount: budgetPolicies.amount,
      windowKind: budgetPolicies.windowKind,
    })
    .from(budgetPolicies)
    .where(
      projectIds
        ? and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.scopeType, "project"),
            eq(budgetPolicies.metric, "billed_cents"),
            eq(budgetPolicies.isActive, true),
            inArray(budgetPolicies.scopeId, projectIds),
          )
        : and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.scopeType, "project"),
            eq(budgetPolicies.metric, "billed_cents"),
            eq(budgetPolicies.isActive, true),
          ),
    );
}

export async function loadArchivedProjectListData(
  db: Db,
  companyId: string,
): Promise<ArchivedProjectListData | null> {
  const limit = createConcurrencyLimiter(MAX_CONCURRENT_ARCHIVED_LIST_READS);
  let aborted = false;
  let isEmpty = false;

  const run = <T>(fallback: T, task: () => Promise<T>): Promise<T> =>
    limit(async () => {
      if (aborted || isEmpty) return fallback;
      try {
        return await task();
      } catch (err) {
        aborted = true;
        throw err;
      }
    });

  const [
    rows,
    workspaceBundle,
    taskCountRows,
    providerCatalog,
    goalLinks,
    managedRows,
    budgetRows,
  ] = await Promise.all([
    run<ProjectRow[]>([], async () => {
      const loaded = await db.select().from(projects).where(eq(projects.companyId, companyId));
      if (loaded.length === 0) isEmpty = true;
      return loaded;
    }),
    run<ProjectWorkspaceBundle>(
      { workspaceRows: [], runtimeServicesByWorkspaceId: new Map() },
      () => loadProjectWorkspaceBundle(db, companyId),
    ),
    run<ProjectTaskCountRow[]>([], () => loadProjectTaskCounts(db, companyId)),
    run<Awaited<ReturnType<typeof listProjectWorkspaceProviders>>>([], () =>
      listProjectWorkspaceProviders(db, companyId),
    ),
    run<ProjectGoalLinkRow[]>([], () => loadProjectGoalLinks(db, companyId)),
    run<ProjectManagedPluginRow[]>([], () => loadProjectManagedRows(db, companyId)),
    run<ProjectBudgetRow[]>([], () => loadProjectBudgetRows(db, companyId)),
  ]);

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

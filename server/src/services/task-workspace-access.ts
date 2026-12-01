import { measureRunPhase } from "./execution-preparation-timing.js";
import { agents, executionWorkspaces, heartbeatRuns, issues, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { and, eq, exists, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { conflict, forbidden } from "../errors.js";
import { accessService } from "./access.js";
import { authorizationService, executionWorkspaceReadSqlCondition, type AuthorizationActor, type AuthorizationDecision } from "./authorization.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { assertSelectedWorkspaceTrust, runRetainsIssueIdentity, taskRepositoryRunColumns, taskRepositoryResponsibleUserMatches } from "./task-repository-acquisition.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { isDeepStrictEqual } from "node:util";
import { ProjectAccessDeniedError } from "./project-access-denial.js";
import { taskWorkspaceSelectionSchema, type TaskWorkspaceSelection } from "@paperclipai/shared";
import { taskWorkspaceSelectableCondition } from "./task-workspace-selection.js";
import { heartbeatRunIsControllerOnly } from "./heartbeat/external-provider.js";
import type { executionWorkspaceService } from "./execution-workspaces.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

type TaskWorkspaceBindingRow = {
  projectId: string | null; executionWorkspaceId: string | null; projectWorkspaceId: string | null;
  workspaceSelection: typeof issues.$inferSelect["workspaceSelection"];
  workspacePendingSelection: typeof issues.$inferSelect["workspacePendingSelection"];
  workspaceBindingRevision: number;
};

/** Read the project requirements of the next selected workspace, without
 * admitting execution or moving files. Batch only the tasks needing a denial
 * presentation; this adds at most three bounded reads, not queries per task. */
export async function taskWorkspaceProjectRequirements(db: Db, companyId: string, issueIds: string[]) {
  const result = new Map<string, { projectIds: string[]; available: boolean }>();
  if (!issueIds.length) return result;
  const tasks = await db.select({ id: issues.id, projectId: issues.projectId,
    executionWorkspaceId: issues.executionWorkspaceId, projectWorkspaceId: issues.projectWorkspaceId,
    workspaceSelection: issues.workspaceSelection, workspacePendingSelection: issues.workspacePendingSelection,
    workspaceBindingRevision: issues.workspaceBindingRevision,
  }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)));
  const requirements = await resolveTaskWorkspaceProjects(db, companyId, tasks);
  tasks.forEach((task, index) => {
    const { projectIds, available } = requirements[index]!;
    result.set(task.id, { projectIds, available });
  });
  return result;
}

/** Resolve the projects a task's next run reads: the task project plus the
 * project of its bound or selected workspace and of that workspace's source.
 * The rows need not be saved yet, so a write can check them first. */
async function resolveTaskWorkspaceProjects(db: Db | DbTransaction, companyId: string, tasks: TaskWorkspaceBindingRow[]) {
  const selections = tasks.map(task => {
    const pending = task.workspacePendingSelection;
    const intent = pending?.intent ?? (!task.executionWorkspaceId ? task.workspaceSelection : null);
    const parsed = intent ? taskWorkspaceSelectionSchema.safeParse(intent.selection) : null;
    const selection = parsed?.success ? parsed.data : null;
    const available = (!pending || pending.expectedBindingRevision === task.workspaceBindingRevision)
      && (!parsed || parsed.success);
    const workspaceId = selection ? selection.kind === "existing" ? selection.workspaceId : null : task.executionWorkspaceId;
    return { task, selection, available, workspaceId };
  });
  const workspaceIds = [...new Set(selections.flatMap(row => row.workspaceId ? [row.workspaceId] : []))];
  const workspaces = workspaceIds.length ? await db.select({ id: executionWorkspaces.id,
    projectId: executionWorkspaces.projectId, projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
    selectable: sql<boolean>`${taskWorkspaceSelectableCondition()}`,
  }).from(executionWorkspaces).where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, workspaceIds))) : [];
  const workspaceMap = new Map(workspaces.map(workspace => [workspace.id, workspace]));
  const sources = selections.map(row => {
    const workspace = row.workspaceId ? workspaceMap.get(row.workspaceId) : undefined;
    const sourceId = row.selection
      ? row.selection.kind === "configured_source" ? row.selection.projectWorkspaceId : workspace?.projectWorkspaceId
      : workspace?.projectWorkspaceId ?? row.task.projectWorkspaceId;
    return { ...row, workspace, sourceId };
  });
  const sourceIds = [...new Set(sources.flatMap(row => row.sourceId ? [row.sourceId] : []))];
  const sourceRows = sourceIds.length ? await db.select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId })
    .from(projectWorkspaces).where(and(eq(projectWorkspaces.companyId, companyId), inArray(projectWorkspaces.id, sourceIds))) : [];
  const sourceMap = new Map(sourceRows.map(source => [source.id, source]));
  return sources.map(row => {
    const source = row.sourceId ? sourceMap.get(row.sourceId) : undefined;
    const boundProjectIds = [...new Set([row.workspace?.projectId, source?.projectId].filter((id): id is string => Boolean(id)))];
    return {
      bound: Boolean(row.workspace || source),
      boundProjectIds,
      projectIds: [...new Set([row.task.projectId, ...boundProjectIds].filter((id): id is string => Boolean(id)))],
      available: row.available && (!row.workspaceId || Boolean(row.workspace)) && (!row.sourceId || Boolean(source))
        && (row.selection?.kind !== "existing" || row.workspace?.selectable === true),
    };
  });
}

async function projectReadDenial(
  db: Db | DbTransaction,
  companyId: string,
  projectId: string,
  decision: AuthorizationDecision,
  options: { taskContainerOnly?: boolean } = {},
) {
  if (decision.allowed) return null;
  // A person's "My private tasks" project only parks their private tasks. An
  // issue-level grant exposes the task without its project, so when that
  // project supplies no workspace files, task access is enough to run it.
  if (options.taskContainerOnly && decision.reason === "deny_project_private"
    && await personalProjectHasNoWorkspaceFiles(db, companyId, projectId)) return null;
  return decision;
}

async function assertProjectReadDecision(
  db: Db | DbTransaction,
  actor: AuthorizationActor,
  companyId: string,
  projectId: string,
  decision: AuthorizationDecision,
  options: { taskContainerOnly?: boolean } = {},
) {
  const denial = await projectReadDenial(db, companyId, projectId, decision, options);
  if (!denial) return;
  if (actor.type === "agent" && denial.reason === "deny_low_trust_boundary") {
    throw new ProjectAccessDeniedError(projectId);
  }
  if (actor.type === "agent" && denial.reason === "deny_project_private") {
    throw new ProjectAccessDeniedError(projectId, denial.explanation, "private_project");
  }
  throw forbidden(denial.explanation);
}

/** The project access refusal run setup gives this actor for the project's
 * files, or null when the actor may use them. Run setup and assignment both
 * use this decision, so an assignment is refused exactly when setup would be. */
export async function taskWorkspaceProjectAccessDenial(
  db: Db | DbTransaction, actor: AuthorizationActor, companyId: string, projectId: string,
  options: { taskContainerOnly?: boolean } = {},
) {
  const decision = await measureRunPhase("workspace.access.authorization", () => accessService(db as Db).decide({
    actor, action: "project:read", resource: { type: "project", companyId, projectId },
  }));
  return projectReadDenial(db, companyId, projectId, decision, options);
}

/** True when a project workspace names files (a directory or repository). Run
 * setup checks project access only for a task project that supplies files. */
export function projectSuppliesWorkspaceFiles(db: Db | DbTransaction, companyId: string, projectId: SQLWrapper) {
  return exists(db.select({ id: projectWorkspaces.id }).from(projectWorkspaces).where(and(
    eq(projectWorkspaces.projectId, projectId), eq(projectWorkspaces.companyId, companyId),
    sql`(nullif(btrim(${projectWorkspaces.cwd}), '') is not null
      or nullif(btrim(${projectWorkspaces.repoUrl}), '') is not null)`,
  )));
}

/** Refuse an agent assignment whose runs would fail project access at setup.
 * Assignment grants the agent only the task, never the private project, so a
 * non-member would wake, fail setup and strand the task. This never changes
 * project access; a project access manager decides who joins the project.
 *
 * Like run setup, a bound or selected workspace (or its source) requires
 * access to its project, and then the task project is checked as the task's
 * container. Without a binding, the task project is checked only when it
 * supplies workspace files and the run does not use a task directory. An agent
 * whose runs never adopt task files (an external controller or a provider API
 * placement) skips the check, exactly as run setup does. */
export async function assertAssigneeCanAccessTaskProject(
  db: Db | DbTransaction,
  task: { companyId: string; assigneeAgentId: string | null | undefined; projectId?: string | null;
    executionWorkspaceId?: string | null; projectWorkspaceId?: string | null;
    workspaceSelection?: TaskWorkspaceBindingRow["workspaceSelection"];
    workspacePendingSelection?: TaskWorkspaceBindingRow["workspacePendingSelection"];
    workspaceBindingRevision?: number | null },
  caller?: AuthorizationActor,
) {
  const { companyId, assigneeAgentId } = task;
  if (!assigneeAgentId) return;
  const projectId = task.projectId ?? null;
  if (await assigneeRunsAreControllerOnly(db, companyId, assigneeAgentId)) return;
  const [requirement] = await resolveTaskWorkspaceProjects(db, companyId, [{
    projectId, executionWorkspaceId: task.executionWorkspaceId ?? null, projectWorkspaceId: task.projectWorkspaceId ?? null,
    workspaceSelection: task.workspaceSelection ?? null, workspacePendingSelection: task.workspacePendingSelection ?? null,
    workspaceBindingRevision: task.workspaceBindingRevision ?? 0,
  }]);
  const checks = requirement!.boundProjectIds.map(id => ({ projectId: id, taskContainerOnly: false }));
  if (projectId && !requirement!.boundProjectIds.includes(projectId)) {
    // A task-directory run never reads the project's files.
    const checkContainer = requirement!.bound || (task.workspaceSelection?.selection?.kind !== "task_directory"
      && (await db.select({ id: projects.id }).from(projects).where(and(
        eq(projects.id, projectId), eq(projects.companyId, companyId),
        projectSuppliesWorkspaceFiles(db, companyId, projects.id),
      ))).length > 0);
    if (checkContainer) checks.push({ projectId, taskContainerOnly: true });
  }
  const actor = { type: "agent" as const, agentId: assigneeAgentId, companyId };
  for (const check of checks) {
    const denial = await taskWorkspaceProjectAccessDenial(db, actor, companyId, check.projectId,
      { taskContainerOnly: check.taskContainerOnly });
    if (denial?.reason !== "deny_project_private") continue;
    const callerCanReadProject = caller ? (await accessService(db as Db).decide({
      actor: caller, action: "project:read", resource: { type: "project", companyId, projectId: check.projectId },
    })).allowed : false;
    throw conflict(
      callerCanReadProject
        ? "Cannot assign this task to that agent: the agent is not a project access member of the task's private project, "
          + "so its runs cannot open the project's workspace. Ask someone who manages the project's access to add the agent "
          + "as a project access member, or choose another assignee or project."
        : "The selected assignee cannot be given this task. Choose another assignee or project.",
      { code: "agent_not_assignable", reason: "assignee_lacks_project_access", companyId, assigneeAgentId },
    );
  }
}

export async function assertTaskWorkspaceSourceProjectAccess(
  db: Db | DbTransaction, actor: AuthorizationActor, companyId: string, projectId: string | null,
  options: { taskContainerOnly?: boolean } = {},
) {
  if (!projectId) return;
  const decision = await measureRunPhase("workspace.access.authorization", () => accessService(db as Db).decide({
    actor, action: "project:read", resource: { type: "project", companyId, projectId },
  }));
  await assertProjectReadDecision(db, actor, companyId, projectId, decision, options);
}

type TaskUpdateWorkspaces = Pick<ReturnType<typeof executionWorkspaceService>,
  "prepareTaskWorkspaceUpdate" | "reconcileProjectWorkspaceForProjectMove">;

export async function assertAssigneeCanAccessTaskUpdate(
  db: Db,
  input: {
    companyId: string; issueId: string; assigneeAgentId: string; caller?: AuthorizationActor;
    update: Partial<Pick<typeof issues.$inferInsert, "projectId" | "executionWorkspaceId" | "projectWorkspaceId"
      | "executionWorkspacePreference" | "executionWorkspaceSettings" | "assigneeAdapterOverrides" | "executionPolicy">>;
  },
  deps: {
    workspaces: TaskUpdateWorkspaces;
    isolatedWorkspacesEnabled: () => Promise<boolean>;
    resolveStoppingRun: () => Promise<{ id: string; runtimeMode?: string | null } | null>;
  },
) {
  const { projectId, assigneeAdapterOverrides, executionPolicy, ...workspaceUpdate } = input.update;
  const changesBinding = projectId !== undefined || Object.values(workspaceUpdate).some(value => value !== undefined);
  const isolatedWorkspacesEnabled = changesBinding && await deps.isolatedWorkspacesEnabled();
  const stoppingRun = changesBinding ? await deps.resolveStoppingRun() : null;
  const workspaceFields = Object.fromEntries(Object.entries(isolatedWorkspacesEnabled
    ? workspaceUpdate : { projectWorkspaceId: workspaceUpdate.projectWorkspaceId })
    .filter(([, value]) => value !== undefined)) as typeof workspaceUpdate;
  const explicitWorkspaceFieldsChanged = Object.keys(workspaceFields).length > 0;
  const excludeRunIds = stoppingRun?.runtimeMode === "native" ? [stoppingRun.id, null] : [stoppingRun?.id ?? null];
  await db.transaction(async tx => {
    const [task] = await tx.select().from(issues)
      .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
    if (!task) return;
    const nextProjectId = projectId === undefined ? task.projectId : projectId;
    for (const [index, excludeRunId] of excludeRunIds.entries()) {
      let binding: Partial<typeof issues.$inferInsert>;
      try {
        binding = explicitWorkspaceFieldsChanged
          ? await deps.workspaces.prepareTaskWorkspaceUpdate({
            companyId: task.companyId, issueId: task.id, patch: workspaceFields, excludeRunId,
          }, tx)
          : nextProjectId !== task.projectId
            ? await deps.workspaces.reconcileProjectWorkspaceForProjectMove({
              companyId: task.companyId, task, nextProjectId, assigneeAgentId: input.assigneeAgentId,
              assigneeAdapterOverrides: assigneeAdapterOverrides !== undefined ? assigneeAdapterOverrides : task.assigneeAdapterOverrides,
              executionPolicy: executionPolicy !== undefined ? executionPolicy : task.executionPolicy,
              isolatedWorkspacesEnabled, excludeRunId,
            }, tx)
            : {};
      } catch (error) {
        if (index > 0) continue;
        throw error;
      }
      await assertAssigneeCanAccessTaskProject(tx, {
        ...task, ...workspaceFields, ...binding, projectId: nextProjectId, assigneeAgentId: input.assigneeAgentId,
      } as typeof issues.$inferSelect, input.caller);
    }
  });
}

async function assigneeRunsAreControllerOnly(db: Db | DbTransaction, companyId: string, agentId: string) {
  const [agent] = await db.select({ adapterType: agents.adapterType, adapterConfig: agents.adapterConfig }).from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))).limit(1);
  if (!agent) return false;
  // A new run has no persisted execution input yet; its placement follows the agent.
  try {
    return heartbeatRunIsControllerOnly({ run: { runtimeMode: null, runnerProfileJson: null }, agent });
  } catch {
    // An incomplete provider contract fails at run setup; keep the access check.
    return false;
  }
}

async function personalProjectHasNoWorkspaceFiles(db: Db | DbTransaction, companyId: string, projectId: string) {
  const [project] = await db.select({ personalOwnerUserId: projects.personalOwnerUserId }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)));
  if (!project?.personalOwnerUserId) return false;
  const [source] = await db.select({ id: projectWorkspaces.id }).from(projectWorkspaces)
    .where(and(eq(projectWorkspaces.projectId, projectId), eq(projectWorkspaces.companyId, companyId))).limit(1);
  return !source;
}

export async function assertExecutionWorkspaceRecordAccess(
  db: Db | DbTransaction, actor: AuthorizationActor, companyId: string, workspaceId: string,
) {
  const [workspace] = await measureRunPhase("workspace.access.inventory", async () => db.select().from(executionWorkspaces).where(and(
    eq(executionWorkspaces.id, workspaceId), eq(executionWorkspaces.companyId, companyId),
    await measureRunPhase("workspace.access.privacy", () => executionWorkspaceReadSqlCondition(db, actor)),
  )));
  if (!workspace) throw forbidden("Task workspace access is no longer available");
  const retainedIssueIds = Object.keys(workspace.metadata?._issuePrivacySources ?? {});
  if (workspace.sourceIssueId) retainedIssueIds.push(workspace.sourceIssueId);
  const sources = await measureRunPhase("workspace.access.inventory", async () => db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, companyId),
    or(eq(issues.executionWorkspaceId, workspaceId), retainedIssueIds.length > 0
      ? inArray(sql`${issues.id}`, retainedIssueIds.map(id => canonicalExecutionUuid(sql`${id}::text`))) : undefined),
  )));
  const resources: Array<
    | { type: "project"; companyId: string; projectId: string }
    | { type: "company"; companyId: string }
    | { type: "issue"; companyId: string; issueId: string }
  > = [];
  if (workspace.projectId) resources.push({ type: "project", companyId, projectId: workspace.projectId });
  if (sources.length === 0 && !workspace.projectId) resources.push({ type: "company", companyId });
  for (const source of sources) resources.push({ type: "issue", companyId, issueId: source.id });
  const decisions = resources.length
    ? await measureRunPhase("workspace.access.authorization", () => authorizationService(db).decideReads(actor, resources))
    : [];
  let cursor = 0;
  if (workspace.projectId) {
    await assertProjectReadDecision(db, actor, companyId, workspace.projectId, decisions[cursor++]!);
  }
  const sourceIds = new Set(sources.map(source => source.id));
  if (retainedIssueIds.some(id => !sourceIds.has(id))) throw forbidden("Task workspace source is no longer accessible");
  if (sources.length === 0 && !workspace.projectId) {
    const decision = decisions[cursor++]!;
    if (!decision.allowed) throw forbidden("An unscoped workspace is outside this actor's authorization boundary");
  }
  for (let i = 0; i < sources.length; i += 1) {
    const decision = decisions[cursor + i]!;
    if (!decision.allowed) throw forbidden("Workspace record contains task data outside this actor's authorization boundary");
  }
}

/** Authorize this task's selected execution inputs without classifying disk contents. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export async function assertTaskWorkspaceExecutionAccess(
  db: Db | DbTransaction,
  actor: AuthorizationActor,
  companyId: string,
  input: {
    issueId: string;
    workspaceId?: string | null;
    projectWorkspaceId?: string | null;
    persistedSelection?: TaskWorkspaceSelection;
    /** Detached review task directories only require task ownership/project container checks. */
    detachedTaskDirectory?: boolean;
  },
) {
  return measureRunPhase("workspace.access.execution", async () => {
    if (actor.companyId && actor.companyId !== companyId) throw forbidden("Task workspace belongs to another company");
    const parsedSelection = input.persistedSelection !== undefined
      ? taskWorkspaceSelectionSchema.safeParse(input.persistedSelection) : null;
    const rawPrefetchedWorkspaceId = parsedSelection
      ? parsedSelection.success && parsedSelection.data.kind === "existing" ? parsedSelection.data.workspaceId : null
      : input.workspaceId ?? null;
    const prefetchedWorkspaceId = isUuid(rawPrefetchedWorkspaceId) ? rawPrefetchedWorkspaceId : null;

    const [[task], [agent], [run], [workspace]] = await Promise.all([
      measureRunPhase("workspace.access.task_read", async () => db.select({
        id: issues.id, companyId: issues.companyId, projectId: issues.projectId,
        executionPolicy: issues.executionPolicy, executionWorkspaceId: issues.executionWorkspaceId,
        projectWorkspaceId: issues.projectWorkspaceId, workspaceSelection: issues.workspaceSelection,
        workspacePendingSelection: issues.workspacePendingSelection, workspaceBindingRevision: issues.workspaceBindingRevision,
      }).from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, companyId)))),
      actor.type === "agent" && actor.agentId
        ? measureRunPhase("workspace.access.agent_read", async () => db.select({ id: agents.id, companyId: agents.companyId, permissions: agents.permissions })
          .from(agents).where(and(eq(agents.id, actor.agentId!), eq(agents.companyId, companyId))))
        : Promise.resolve([]),
      actor.runId
        ? measureRunPhase("workspace.access.run_read", async () => db.select(taskRepositoryRunColumns).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, actor.runId!), eq(heartbeatRuns.companyId, companyId))))
        : Promise.resolve([]),
      prefetchedWorkspaceId
        ? measureRunPhase("workspace.access.workspace_read", async () => db.select({
          id: executionWorkspaces.id, companyId: executionWorkspaces.companyId,
          sourceIssueId: executionWorkspaces.sourceIssueId,
          projectId: executionWorkspaces.projectId, projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
        }).from(executionWorkspaces).where(and(eq(executionWorkspaces.id, prefetchedWorkspaceId), eq(executionWorkspaces.companyId, companyId))))
        : Promise.resolve([]),
    ]);

    if (!task) throw forbidden("Task workspace task is unavailable");
    if (actor.type === "agent" && !agent) throw forbidden("Task workspace agent is unavailable");
    if ((actor.source === "agent_jwt" && !actor.runId) || (actor.runId && (!run
      || run.agentId !== actor.agentId || !runRetainsIssueIdentity(run, task.id)))) {
      throw forbidden("Task workspace run identity is unavailable");
    }
    if (run && !taskRepositoryResponsibleUserMatches(actor.onBehalfOfUserId, run.responsibleUserId)) {
      throw forbidden("Task workspace responsible user changed");
    }

    const preliminarySelection = parsedSelection?.success ? parsedSelection.data : undefined;
    const selectedSourceId = input.detachedTaskDirectory
      ? null
      : preliminarySelection
        ? preliminarySelection.kind === "configured_source" ? preliminarySelection.projectWorkspaceId : workspace?.projectWorkspaceId ?? null
        : input.projectWorkspaceId ?? workspace?.projectWorkspaceId ?? task.projectWorkspaceId;

    const [source] = isUuid(selectedSourceId) ? await measureRunPhase("workspace.access.source_read", async () => db.select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId })
      .from(projectWorkspaces).where(and(eq(projectWorkspaces.id, selectedSourceId), eq(projectWorkspaces.companyId, companyId)))) : [];

    const projectIds = [...new Set([task.projectId, workspace?.projectId, source?.projectId].filter((id): id is string => Boolean(id)))];
    const [decisions, selectedProjects] = await Promise.all([
      authorizationService(db).decideReads(
        actor,
        [
          { type: "issue", companyId, issueId: task.id },
          ...projectIds.map(projectId => ({ type: "project" as const, companyId, projectId })),
        ],
        {
          wrapDecision: (resource, runDecision) =>
            measureRunPhase(
              resource.type === "issue" ? "workspace.access.task_authorization" : "workspace.access.authorization",
              runDecision,
            ),
        },
      ),
      projectIds.length
        ? measureRunPhase("workspace.access.projects_read", async () => db.select({ id: projects.id, companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
          .from(projects).where(and(eq(projects.companyId, companyId), inArray(projects.id, projectIds))))
        : Promise.resolve([]),
    ]);

    const [issueDecision, ...projectDecisions] = decisions;
    if (!issueDecision?.allowed) {
      if (issueDecision?.reason === "deny_low_trust_boundary") {
        throw forbidden(issueDecision.explanation, { code: "low_trust_boundary_mismatch" });
      }
      if (issueDecision?.reason === "deny_policy_restricted") {
        // Match authorization's issue:read inputs (no workspaceSourceProject) so a
        // boundary on an external workspace source does not mask a missing-scope denial.
        const issueTrust = resolveCoreTrustPreset({ companyId, agent, issue: task,
          project: selectedProjects.find(project => project.id === task.projectId),
          run: run ? { companyId: run.companyId, executionPolicy: run.contextSnapshot?.executionPolicy } : null });
        if (issueTrust.kind === "denied") throw forbidden(issueTrust.detail, { code: issueTrust.reason });
      }
      throw forbidden(issueDecision?.explanation ?? "Access denied");
    }
    const selection = task.workspaceSelection?.selection;
    const pending = task.workspacePendingSelection;
    const pendingSelection = pending?.expectedBindingRevision === task.workspaceBindingRevision ? pending.intent.selection : undefined;
    const effectiveSelection = input.persistedSelection !== undefined
      ? taskWorkspaceSelectionSchema.parse(input.persistedSelection) : undefined;
    if (effectiveSelection && (input.workspaceId != null || input.projectWorkspaceId != null
      || (!isDeepStrictEqual(effectiveSelection, selection) && !isDeepStrictEqual(effectiveSelection, pendingSelection)))) {
      throw forbidden("Task workspace selection is not a current persisted intent");
    }
    const workspaceId = effectiveSelection
      ? effectiveSelection.kind === "existing" ? effectiveSelection.workspaceId : null
      : input.workspaceId;
    const allowedDetachedReviewWorkspace = Boolean(
      input.detachedTaskDirectory &&
      workspace &&
      workspace.sourceIssueId === task.id &&
      workspace.projectWorkspaceId === null,
    );
    if (workspaceId && (!workspace || (!allowedDetachedReviewWorkspace && task.executionWorkspaceId !== workspace.id
      && !(selection?.kind === "existing" && selection.workspaceId === workspace.id)
      && !(pendingSelection?.kind === "existing" && pendingSelection.workspaceId === workspace.id)))) {
      throw forbidden("Task workspace binding is unavailable", { code: "task_workspace_binding_unavailable" });
    }
    if (input.projectWorkspaceId && input.projectWorkspaceId !== task.projectWorkspaceId
      && input.projectWorkspaceId !== workspace?.projectWorkspaceId
      && !(selection?.kind === "configured_source" && selection.projectWorkspaceId === input.projectWorkspaceId)
      && !(pendingSelection?.kind === "configured_source" && pendingSelection.projectWorkspaceId === input.projectWorkspaceId)) {
      throw forbidden("Task workspace source binding is unavailable", { code: "task_workspace_binding_unavailable" });
    }
    if (selectedSourceId && !source) throw forbidden("Task workspace source is unavailable");
    if (selectedProjects.length !== projectIds.length) throw forbidden("Task workspace project is unavailable");
    for (let i = 0; i < projectIds.length; i += 1) {
      const projectId = projectIds[i]!;
      await assertProjectReadDecision(db, actor, companyId, projectId, projectDecisions[i]!, {
        // issue:read was authorized above; the containing project gives no files.
        taskContainerOnly: projectId === task.projectId && projectId !== workspace?.projectId && projectId !== source?.projectId,
      });
    }
    const sourceProjectId = source?.projectId ?? workspace?.projectId;
    const trust = resolveCoreTrustPreset({ companyId, agent, issue: task,
      project: selectedProjects.find(project => project.id === task.projectId),
      workspaceSourceProject: selectedProjects.find(project => project.id === sourceProjectId),
      run: run ? { companyId: run.companyId, executionPolicy: run.contextSnapshot?.executionPolicy } : null });
    if (trust.kind === "denied") throw forbidden(trust.detail, { code: trust.reason });
    await measureRunPhase("workspace.access.trust", () => assertSelectedWorkspaceTrust(db, { companyId, actor, issueId: task.id,
      sourceProjectId: sourceProjectId ?? null, sourceWorkspaceId: effectiveSelection ? workspace?.id ?? null : workspace?.id }));
    return { task, workspace, source };
  });
}

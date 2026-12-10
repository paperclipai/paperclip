import { and, eq, ne, or, sql } from "drizzle-orm";
import {
  heartbeatRuns,
  issues,
  projects,
  projectWorkspaces,
  type Db,
} from "@paperclipai/db";
import type { TaskWorkspaceIntent } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import {
  defaultIssueExecutionWorkspaceSettingsForProject,
  gateProjectExecutionWorkspacePolicy,
  parseProjectExecutionWorkspacePolicy,
} from "./execution-workspace-policy.js";
import { resolveProjectDefaultWorkspaceId } from "./project-default-workspace.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbReader = Db | DbTransaction;

export type ProjectDerivedWorkspaceBinding = {
  projectWorkspaceId: string | null;
  workspaceSelection: TaskWorkspaceIntent | null;
  executionWorkspaceSettings: Record<string, unknown> | null;
};

type ResolveSourceStrategyFn = (
  input: {
    companyId: string;
    assigneeAgentId?: string | null;
    assigneeAdapterOverrides?: unknown;
    executionWorkspaceSettings: unknown;
    executionWorkspacePolicy: unknown;
    sourceWorkspaceId: string;
    typedSelection: boolean;
    projectId: string;
    executionPolicy?: unknown;
  },
  reader: DbReader,
) => Promise<string>;

export async function isProjectDerivedWorkspaceBindingStale(
  tx: DbReader,
  input: {
    companyId: string;
    task: Pick<
      typeof issues.$inferSelect,
      | "projectId"
      | "executionWorkspaceId"
      | "projectWorkspaceId"
      | "workspaceSelection"
      | "workspacePendingSelection"
    >;
    previousProjectId?: string | null;
  },
): Promise<boolean> {
  const { task } = input;
  if (task.executionWorkspaceId != null || task.workspacePendingSelection != null) {
    return false;
  }
  const intent = task.workspaceSelection;
  if (intent != null) {
    if (intent.source !== "project" || intent.selection.kind !== "configured_source") {
      return false;
    }
    const [source] = await tx
      .select({ projectId: projectWorkspaces.projectId })
      .from(projectWorkspaces)
      .where(
        and(
          eq(projectWorkspaces.id, intent.selection.projectWorkspaceId),
          eq(projectWorkspaces.companyId, input.companyId),
        ),
      )
      .limit(1);
    return (source?.projectId ?? null) !== (task.projectId ?? null);
  }
  // Without a typed workspaceSelection, only reconcile on an explicit project
  // move when the stored projectWorkspaceId belonged to the previous project.
  if (input.previousProjectId === undefined || !task.projectWorkspaceId) {
    return false;
  }
  const [source] = await tx
    .select({ projectId: projectWorkspaces.projectId })
    .from(projectWorkspaces)
    .where(
      and(
        eq(projectWorkspaces.id, task.projectWorkspaceId),
        eq(projectWorkspaces.companyId, input.companyId),
      ),
    )
    .limit(1);
  if (!source) return false;
  return source.projectId === input.previousProjectId && source.projectId !== (task.projectId ?? null);
}

export async function deriveProjectDefaultWorkspaceBinding(
  tx: DbReader,
  input: {
    companyId: string;
    projectId: string | null;
    assigneeAgentId?: string | null;
    assigneeAdapterOverrides?: unknown;
    executionPolicy?: unknown;
    isolatedWorkspacesEnabled: boolean;
    existingExecutionWorkspaceSettings?: Record<string, unknown> | null;
    allowTrustDenial?: boolean;
    resolveSourceWorkspaceStrategy: ResolveSourceStrategyFn;
  },
): Promise<ProjectDerivedWorkspaceBinding> {
  if (!input.projectId) {
    return {
      projectWorkspaceId: null,
      workspaceSelection: null,
      executionWorkspaceSettings: null,
    };
  }
  const [project] = await tx
    .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)))
    .limit(1);
  const projectPolicy = parseProjectExecutionWorkspacePolicy(project?.executionWorkspacePolicy);
  const executionWorkspaceSettings =
    input.existingExecutionWorkspaceSettings !== undefined
      ? input.existingExecutionWorkspaceSettings
      : (defaultIssueExecutionWorkspaceSettingsForProject(
          gateProjectExecutionWorkspacePolicy(projectPolicy, input.isolatedWorkspacesEnabled),
        ) as Record<string, unknown> | null);
  const projectWorkspaceId = await resolveProjectDefaultWorkspaceId(tx, {
    companyId: input.companyId,
    projectId: input.projectId,
    policy: projectPolicy,
  });
  let workspaceSelection: TaskWorkspaceIntent | null = null;
  if (projectWorkspaceId && input.isolatedWorkspacesEnabled) {
    try {
      const sourceStrategy = await input.resolveSourceWorkspaceStrategy(
        {
          companyId: input.companyId,
          assigneeAgentId: input.assigneeAgentId,
          assigneeAdapterOverrides: input.assigneeAdapterOverrides,
          executionWorkspaceSettings,
          executionWorkspacePolicy: projectPolicy,
          sourceWorkspaceId: projectWorkspaceId,
          typedSelection: false,
          projectId: input.projectId,
          executionPolicy: input.executionPolicy,
        },
        tx,
      );
      if (sourceStrategy === "git_worktree") {
        workspaceSelection = {
          version: 1,
          source: "project",
          selection: {
            kind: "configured_source",
            projectWorkspaceId,
            mode: "managed_isolated",
          },
        };
      }
    } catch (error) {
      // On project moves, do not block moving a task to a project whose trust
      // boundary currently denies the assigned agent; execution access still
      // gates the run.
      if (!input.allowTrustDenial || !(error instanceof HttpError) || error.status !== 403) {
        throw error;
      }
    }
  }
  return {
    projectWorkspaceId,
    workspaceSelection,
    executionWorkspaceSettings,
  };
}

export async function hasActiveTaskWorkspaceRunHolder(
  tx: DbReader,
  input: {
    companyId: string;
    issueId: string;
    executionRunId?: string | null;
    excludeRunId?: string;
  },
): Promise<boolean> {
  const [holder] = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, input.companyId),
        eq(heartbeatRuns.status, "running"),
        input.excludeRunId ? ne(heartbeatRuns.id, input.excludeRunId) : undefined,
        or(
          eq(heartbeatRuns.issueId, input.issueId),
          eq(heartbeatRuns.nativeIssueId, input.issueId),
          sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${input.issueId}`,
          input.executionRunId ? eq(heartbeatRuns.id, input.executionRunId) : undefined,
        ),
      ),
    )
    .limit(1);
  return Boolean(holder);
}

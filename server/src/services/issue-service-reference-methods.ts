import type { Db } from "@paperclipai/db";
import { assertTaskReassignmentStorageCompatible } from "./task-assignee-storage-compatibility.js";
import { selectEffectiveRuntimeServicesForExecutionWorkspace, toExecutionWorkspace, toExecutionWorkspaceRuntimeService } from "./execution-workspaces.js";
import { deriveProjectCodebase, toProjectWorkspace } from "./projects.js";
import { selectCurrentRuntimeServiceRows } from "./workspace-runtime-read-model.js";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { agents, goals, executionWorkspaces, issueComments, issues, pluginManagedResources, plugins, projectGoals, projectWorkspaces, projects, workspaceRuntimeServices } from "@paperclipai/db";
import type { ExecutionWorkspace, IssueBlockerStalledWakeContext, ProjectExecutionWorkspacePolicy, ProjectGoalRef, ProjectManagedByPlugin, ProjectWorkspace, WorkspaceRuntimeService } from "@paperclipai/shared";
import { deriveProjectUrlKey, extractAgentMentionIds, extractProjectMentionIds } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { parseProjectExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import type { preparedStatement } from "./prepared-statements.js";

type Ctx = {
  db: Db;
  issueParentIdStatement: any;
  issueStalledDependenciesQuery: (...args: any[]) => any;
} & Record<string, any>;

export function createIssueReferenceServiceMethods(ctx: Ctx) {
  const { db, issueParentIdStatement, issueStalledDependenciesQuery } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    findMentionedAgents: async (companyId: string, body: string) => {
      const explicitAgentMentionIds = extractAgentMentionIds(body);
      if (explicitAgentMentionIds.length === 0) return [];

      const rows = await db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.companyId, companyId));
      const companyAgentIds = new Set(rows.map((agent) => agent.id));
      return explicitAgentMentionIds.filter((agentId) =>
        companyAgentIds.has(agentId),
      );
    },

    findMentionedProjectIds: async (
      issueId: string,
      opts?: {
        includeCommentBodies?: boolean;
        issue?: { companyId: string; title: string; description: string | null };
      },
    ) => {
      const issue = opts?.issue ?? await db
        .select({
          companyId: issues.companyId,
          title: issues.title,
          description: issues.description,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) return [];

      const mentionedIds = new Set<string>();
      for (const source of [issue.title, issue.description ?? ""]) {
        for (const projectId of extractProjectMentionIds(source)) {
          mentionedIds.add(projectId);
        }
      }

      if (opts?.includeCommentBodies !== false) {
        const comments = await db
          .select({ body: issueComments.body })
          .from(issueComments)
          .where(
            and(
              eq(issueComments.issueId, issueId),
              isNull(issueComments.deletedAt),
            ),
          );

        for (const comment of comments) {
          for (const projectId of extractProjectMentionIds(comment.body)) {
            mentionedIds.add(projectId);
          }
        }
      }

      if (mentionedIds.size === 0) return [];

      const rows = await db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.companyId, issue.companyId),
            inArray(projects.id, [...mentionedIds]),
          ),
        );
      const valid = new Set(rows.map((row) => row.id));
      return [...mentionedIds].filter((projectId) => valid.has(projectId));
    },

    getAncestors: async (issueId: string, known?: { parentId: string | null }) => {
      const raw: Array<{
        id: string;
        companyId: string;
        identifier: string | null;
        title: string;
        description: string | null;
        status: string;
        priority: string;
        assigneeAgentId: string | null;
        projectId: string | null;
        goalId: string | null;
      }> = [];
      const firstParentId = known
        ? known.parentId
        : await issueParentIdStatement(db)
          .execute({ issueId })
          .then((r: any) => r[0]?.parentId ?? null);
      if (firstParentId && firstParentId !== issueId) {
        const chain = await db.execute<{
          id: string;
          company_id: string;
          identifier: string | null;
          title: string;
          description: string | null;
          status: string;
          priority: string;
          assignee_agent_id: string | null;
          project_id: string | null;
          goal_id: string | null;
        }>(sql`
          with recursive chain as (
            select i.id, i.company_id, i.identifier, i.title, i.description, i.status, i.priority,
              i.assignee_agent_id, i.project_id, i.goal_id, i.parent_id,
              1 as depth, array[${issueId}::uuid, i.id] as path
            from ${issues} i
            where i.id = ${firstParentId}::uuid
            union all
            select p.id, p.company_id, p.identifier, p.title, p.description, p.status, p.priority,
              p.assignee_agent_id, p.project_id, p.goal_id, p.parent_id,
              chain.depth + 1, chain.path || p.id
            from chain
            join ${issues} p on p.id = chain.parent_id
            where chain.depth < 50 and not (p.id = any(chain.path))
          )
          select id, company_id, identifier, title, description, status, priority, assignee_agent_id, project_id, goal_id
          from chain
          order by depth
        `);
        for (const parent of chain) {
          raw.push({
            id: parent.id,
            companyId: parent.company_id,
            identifier: parent.identifier ?? null,
            title: parent.title,
            description: parent.description ?? null,
            status: parent.status,
            priority: parent.priority,
            assigneeAgentId: parent.assignee_agent_id ?? null,
            projectId: parent.project_id ?? null,
            goalId: parent.goal_id ?? null,
          });
        }
      }

      // Batch-fetch referenced projects and goals
      const projectIds = [
        ...new Set(
          raw.map((a) => a.projectId).filter((id): id is string => id != null),
        ),
      ];
      const goalIds = [
        ...new Set(
          raw.map((a) => a.goalId).filter((id): id is string => id != null),
        ),
      ];

      const projectMap = new Map<
        string,
        {
          id: string;
          name: string;
          description: string | null;
          status: string;
          goalId: string | null;
          workspaces: Array<{
            id: string;
            companyId: string;
            projectId: string;
            name: string;
            cwd: string | null;
            repoUrl: string | null;
            repoRef: string | null;
            metadata: Record<string, unknown> | null;
            isPrimary: boolean;
            createdAt: Date;
            updatedAt: Date;
          }>;
          primaryWorkspace: {
            id: string;
            companyId: string;
            projectId: string;
            name: string;
            cwd: string | null;
            repoUrl: string | null;
            repoRef: string | null;
            metadata: Record<string, unknown> | null;
            isPrimary: boolean;
            createdAt: Date;
            updatedAt: Date;
          } | null;
        }
      >();
      const goalMap = new Map<
        string,
        {
          id: string;
          title: string;
          description: string | null;
          level: string;
          status: string;
        }
      >();

      if (projectIds.length > 0) {
        const workspaceRows = await db
          .select()
          .from(projectWorkspaces)
          .where(inArray(projectWorkspaces.projectId, projectIds))
          .orderBy(
            desc(projectWorkspaces.isPrimary),
            asc(projectWorkspaces.createdAt),
            asc(projectWorkspaces.id),
          );
        const workspaceMap = new Map<
          string,
          Array<(typeof workspaceRows)[number]>
        >();
        for (const workspace of workspaceRows) {
          const existing = workspaceMap.get(workspace.projectId);
          if (existing) existing.push(workspace);
          else workspaceMap.set(workspace.projectId, [workspace]);
        }

        const rows = await db
          .select({
            id: projects.id,
            name: projects.name,
            description: projects.description,
            status: projects.status,
            goalId: projects.goalId,
          })
          .from(projects)
          .where(inArray(projects.id, projectIds));
        for (const r of rows) {
          const projectWorkspaceRows = workspaceMap.get(r.id) ?? [];
          const workspaces = projectWorkspaceRows.map((workspace) => ({
            id: workspace.id,
            companyId: workspace.companyId,
            projectId: workspace.projectId,
            name: workspace.name,
            cwd: workspace.cwd,
            repoUrl: workspace.repoUrl ?? null,
            repoRef: workspace.repoRef ?? null,
            metadata:
              (workspace.metadata as Record<string, unknown> | null) ?? null,
            isPrimary: workspace.isPrimary,
            createdAt: workspace.createdAt,
            updatedAt: workspace.updatedAt,
          }));
          const primaryWorkspace =
            workspaces.find((workspace) => workspace.isPrimary) ??
            workspaces[0] ??
            null;
          projectMap.set(r.id, {
            ...r,
            workspaces,
            primaryWorkspace,
          });
          // Also collect goalIds from projects
          if (r.goalId && !goalIds.includes(r.goalId)) goalIds.push(r.goalId);
        }
      }

      if (goalIds.length > 0) {
        const rows = await db
          .select({
            id: goals.id,
            companyId: goals.companyId,
            title: goals.title,
            description: goals.description,
            level: goals.level,
            status: goals.status,
          })
          .from(goals)
          .where(inArray(goals.id, goalIds));
        for (const r of rows) goalMap.set(`${r.companyId}:${r.id}`, r);
      }

      return raw.map(({ companyId: ancestorCompanyId, ...a }) => ({
        ...a,
        project: a.projectId ? (projectMap.get(a.projectId) ?? null) : null,
        goal: a.goalId ? (goalMap.get(`${ancestorCompanyId}:${a.goalId}`) ?? null) : null,
      }));
    },

    getIssueProjectAndGoal: async (issue: {
      companyId: string;
      projectId: string | null;
      goalId: string | null;
    }) => {
      const toDate = (value: string | Date): Date => (value instanceof Date ? value : new Date(value));
      const toNullableDate = (value: string | Date | null | undefined): Date | null =>
        value == null ? null : toDate(value);
      type GoalJsonRow = {
        id: string;
        company_id: string;
        title: string;
        description: string | null;
        level: string;
        status: string;
        parent_id: string | null;
        owner_agent_id: string | null;
        created_at: string | Date;
        updated_at: string | Date;
      };
      const mapGoal = (row: GoalJsonRow | null | undefined): typeof goals.$inferSelect | null => {
        if (!row) return null;
        return {
          id: row.id,
          companyId: row.company_id,
          title: row.title,
          description: row.description ?? null,
          level: row.level,
          status: row.status,
          parentId: row.parent_id ?? null,
          ownerAgentId: row.owner_agent_id ?? null,
          createdAt: toDate(row.created_at),
          updatedAt: toDate(row.updated_at),
        };
      };

      if (!issue.projectId) {
        const goalRows = await db.execute<{ goal_row: GoalJsonRow | null }>(
          issue.goalId
            ? sql`
                with resolved_goal as (
                  select row_to_json(g) as goal_row, 0 as prio
                  from ${goals} g
                  where g.id = ${issue.goalId}::uuid
                    and g.company_id = ${issue.companyId}::uuid
                  union all
                  select row_to_json(g) as goal_row, 1 as prio
                  from (
                    select g.*
                    from ${goals} g
                    where g.company_id = ${issue.companyId}::uuid
                      and g.level = 'company'
                    order by
                      case
                        when g.status = 'active' and g.parent_id is null then 0
                        when g.parent_id is null then 1
                        else 2
                      end asc,
                      g.created_at asc
                    limit 1
                  ) g
                )
                select goal_row from resolved_goal order by prio asc limit 1
              `
            : sql`
                select row_to_json(g) as goal_row
                from (
                  select g.*
                  from ${goals} g
                  where g.company_id = ${issue.companyId}::uuid
                    and g.level = 'company'
                  order by
                    case
                      when g.status = 'active' and g.parent_id is null then 0
                      when g.parent_id is null then 1
                      else 2
                    end asc,
                    g.created_at asc
                  limit 1
                ) g
              `,
        );
        return { project: null, goal: mapGoal(goalRows[0]?.goal_row) };
      }

      type ProjectJsonRow = {
        id: string;
        company_id: string;
        goal_id: string | null;
        name: string;
        description: string | null;
        visibility: string;
        owner_team_id: string | null;
        privacy_owner_user_id: string | null;
        personal_owner_user_id: string | null;
        status: string;
        lead_agent_id: string | null;
        decision_owner_user_id: string | null;
        target_date: string | null;
        color: string | null;
        icon: string | null;
        env: typeof projects.$inferSelect["env"];
        git_authorization_grant_id: string | null;
        git_authorized_by_user_id: string | null;
        pause_reason: string | null;
        paused_at: string | Date | null;
        execution_workspace_policy: Record<string, unknown> | null;
        archived_at: string | Date | null;
        created_at: string | Date;
        updated_at: string | Date;
      };
      type ProjectWorkspaceJsonRow = {
        id: string;
        company_id: string;
        project_id: string;
        name: string;
        source_type: string;
        cwd: string | null;
        repo_url: string | null;
        repo_ref: string | null;
        default_ref: string | null;
        visibility: string;
        setup_command: string | null;
        cleanup_command: string | null;
        remote_provider: string | null;
        remote_workspace_ref: string | null;
        shared_workspace_key: string | null;
        metadata: Record<string, unknown> | null;
        is_primary: boolean;
        created_at: string | Date;
        updated_at: string | Date;
      };
      type ManagedPluginJsonRow = {
        id: string;
        plugin_id: string;
        plugin_key: string;
        plugin_display_name: string | null;
        resource_kind: string;
        resource_key: string;
        defaults_json: Record<string, unknown> | null;
        created_at: string | Date;
        updated_at: string | Date;
      };

      const rows = await db.execute<{
        project_row: ProjectJsonRow | null;
        project_goals: ProjectGoalRef[] | null;
        project_workspaces: ProjectWorkspaceJsonRow[] | null;
        managed_by_plugin: ManagedPluginJsonRow | null;
        goal_row: GoalJsonRow | null;
      }>(sql`
        with proj as (
          select * from ${projects} where id = ${issue.projectId}::uuid
        ),
        proj_goals as (
          select pg.goal_id as id, g.title
          from ${projectGoals} pg
          inner join ${goals} g on g.id = pg.goal_id and g.company_id = ${issue.companyId}::uuid
          where pg.project_id = ${issue.projectId}::uuid
        ),
        proj_workspaces as (
          select *
          from ${projectWorkspaces}
          where project_id = ${issue.projectId}::uuid
          order by is_primary desc, created_at asc, id asc
        ),
        proj_managed as (
          select
            pmr.id,
            pmr.plugin_id,
            pmr.plugin_key,
            p.manifest_json->>'displayName' as plugin_display_name,
            pmr.resource_kind,
            pmr.resource_key,
            pmr.defaults_json,
            pmr.created_at,
            pmr.updated_at
          from ${pluginManagedResources} pmr
          inner join ${plugins} p on p.id = pmr.plugin_id
          where pmr.resource_kind = 'project'
            and pmr.resource_id = ${issue.projectId}::uuid
          limit 1
        ),
        resolved_goal as (
          select goal_row from (
            ${issue.goalId ? sql`
              select row_to_json(g) as goal_row, 1 as prio
              from ${goals} g
              where g.id = ${issue.goalId}::uuid
                and g.company_id = ${issue.companyId}::uuid
              union all
            ` : sql``}
            select row_to_json(g) as goal_row, 2 as prio
            from ${goals} g
            where g.id = coalesce((select goal_id from proj), (select id from proj_goals limit 1))
              and g.company_id = ${issue.companyId}::uuid
          ) candidates
          order by prio asc
          limit 1
        )
        select
          (select row_to_json(proj) from proj) as project_row,
          coalesce((select json_agg(row_to_json(proj_goals)) from proj_goals), '[]'::json) as project_goals,
          coalesce((select json_agg(row_to_json(proj_workspaces)) from proj_workspaces), '[]'::json) as project_workspaces,
          (select row_to_json(proj_managed) from proj_managed) as managed_by_plugin,
          (select goal_row from resolved_goal) as goal_row
      `);

      const record = rows[0];
      const goal = mapGoal(record?.goal_row);
      const proj = record?.project_row;
      if (!proj) {
        return { project: null, goal };
      }

      const projectGoalRefs: ProjectGoalRef[] = Array.isArray(record?.project_goals) ? record.project_goals : [];
      const workspaceRows = Array.isArray(record?.project_workspaces) ? record.project_workspaces : [];
      const workspaces: ProjectWorkspace[] = workspaceRows.map((ws) =>
        toProjectWorkspace({
          id: ws.id,
          companyId: ws.company_id,
          projectId: ws.project_id,
          name: ws.name,
          sourceType: ws.source_type,
          cwd: ws.cwd,
          repoUrl: ws.repo_url,
          repoRef: ws.repo_ref,
          defaultRef: ws.default_ref,
          visibility: ws.visibility,
          setupCommand: ws.setup_command,
          cleanupCommand: ws.cleanup_command,
          remoteProvider: ws.remote_provider,
          remoteWorkspaceRef: ws.remote_workspace_ref,
          sharedWorkspaceKey: ws.shared_workspace_key,
          metadata: ws.metadata,
          isPrimary: ws.is_primary,
          createdAt: toDate(ws.created_at),
          updatedAt: toDate(ws.updated_at),
        }),
      );
      const primaryWorkspace = workspaces.find((ws) => ws.isPrimary) ?? workspaces[0] ?? null;
      const codebase = deriveProjectCodebase({
        companyId: proj.company_id,
        projectId: proj.id,
        primaryWorkspace,
        fallbackWorkspaces: workspaces,
      });
      const managedRow = record?.managed_by_plugin ?? null;
      const managedByPlugin: ProjectManagedByPlugin | null = managedRow
        ? {
            id: managedRow.id,
            pluginId: managedRow.plugin_id,
            pluginKey: managedRow.plugin_key,
            pluginDisplayName: managedRow.plugin_display_name ?? managedRow.plugin_key,
            resourceKind: "project",
            resourceKey: managedRow.resource_key,
            defaultsJson: managedRow.defaults_json ?? {},
            createdAt: toDate(managedRow.created_at),
            updatedAt: toDate(managedRow.updated_at),
          }
        : null;

      return {
        project: {
          id: proj.id,
          companyId: proj.company_id,
          urlKey: deriveProjectUrlKey(proj.name, proj.id),
          goalId: proj.goal_id ?? null,
          goalIds: projectGoalRefs.map((entry) => entry.id),
          goals: projectGoalRefs,
          name: proj.name,
          description: proj.description ?? null,
          visibility: proj.visibility,
          ownerTeamId: proj.owner_team_id ?? null,
          privacyOwnerUserId: proj.privacy_owner_user_id ?? null,
          personalOwnerUserId: proj.personal_owner_user_id ?? null,
          status: proj.status,
          leadAgentId: proj.lead_agent_id ?? null,
          decisionOwnerUserId: proj.decision_owner_user_id ?? null,
          targetDate: proj.target_date ?? null,
          color: proj.color ?? null,
          icon: proj.icon ?? null,
          env: proj.env ?? null,
          gitAuthorizationGrantId: proj.git_authorization_grant_id ?? null,
          gitAuthorizedByUserId: proj.git_authorized_by_user_id ?? null,
          pauseReason: proj.pause_reason ?? null,
          pausedAt: toNullableDate(proj.paused_at),
          executionWorkspacePolicy: parseProjectExecutionWorkspacePolicy(proj.execution_workspace_policy) as ProjectExecutionWorkspacePolicy | null,
          codebase,
          workspaces,
          primaryWorkspace,
          managedByPlugin,
          taskCount: undefined as number | undefined,
          budget: undefined as null | undefined,
          archivedAt: toNullableDate(proj.archived_at),
          createdAt: toDate(proj.created_at),
          updatedAt: toDate(proj.updated_at),
        },
        goal,
      };
    },

    listIssueStalledDependencies: async (
      companyId: string,
      issueId: string,
    ): Promise<IssueBlockerStalledWakeContext[]> => {
      const rows = await db.execute<{
        action_id: string;
        kind: string;
        cause: string;
        status: string;
        owner_type: string;
        next_action: string | null;
        issue_id: string;
        identifier: string | null;
        title: string;
        issue_status: string;
        relation: "child" | "blocker";
      }>(issueStalledDependenciesQuery(companyId, issueId));
      return rows.map((row) => ({
        stalledIssueId: row.issue_id,
        stalledIssueIdentifier: row.identifier ?? null,
        stalledIssueTitle: row.title,
        stalledIssueStatus: row.issue_status,
        relation: row.relation,
        recoveryAction: {
          id: row.action_id,
          kind: row.kind,
          cause: row.cause,
          status: row.status,
          ownerType: row.owner_type,
          nextAction: row.next_action ?? "",
        },
      }));
    },

    getIssueExecutionWorkspace: async (
      companyId: string,
      executionWorkspaceId: string,
    ): Promise<ExecutionWorkspace | null> => {
      const toDate = (value: string | Date): Date => (value instanceof Date ? value : new Date(value));
      const toNullableDate = (value: string | Date | null | undefined): Date | null =>
        value == null ? null : toDate(value);

      type ExecutionWorkspaceJsonRow = {
        id: string;
        company_id: string;
        project_id: string | null;
        project_workspace_id: string | null;
        source_issue_id: string | null;
        mode: string;
        strategy_type: string;
        name: string;
        status: string;
        cwd: string | null;
        repo_url: string | null;
        base_ref: string | null;
        branch_name: string | null;
        provider_type: string;
        provider_ref: string | null;
        derived_from_execution_workspace_id: string | null;
        last_used_at: string | Date;
        opened_at: string | Date;
        closed_at: string | Date | null;
        cleanup_eligible_at: string | Date | null;
        cleanup_reason: string | null;
        metadata: Record<string, unknown> | null;
        created_at: string | Date;
        updated_at: string | Date;
      };
      type RuntimeServiceJsonRow = {
        id: string;
        company_id: string;
        project_id: string | null;
        project_workspace_id: string | null;
        execution_workspace_id: string | null;
        issue_id: string | null;
        scope_type: string;
        scope_id: string | null;
        service_name: string;
        status: string;
        lifecycle: string;
        reuse_key: string | null;
        command: string | null;
        cwd: string | null;
        port: number | null;
        url: string | null;
        provider: string;
        provider_ref: string | null;
        owner_agent_id: string | null;
        started_by_run_id: string | null;
        last_used_at: string | Date;
        started_at: string | Date;
        stopped_at: string | Date | null;
        stop_policy: Record<string, unknown> | null;
        exposure: WorkspaceRuntimeService["exposure"] | null;
        exposure_handle: string | null;
        backend_url: string | null;
        health_status: string;
        created_at: string | Date;
        updated_at: string | Date;
      };

      const rows = await db.execute<{
        workspace_row: ExecutionWorkspaceJsonRow | null;
        project_workspace_metadata: Record<string, unknown> | null;
        exec_runtime_services: RuntimeServiceJsonRow[] | null;
        proj_runtime_services: RuntimeServiceJsonRow[] | null;
      }>(sql`
        with ew as (
          select * from ${executionWorkspaces} where id = ${executionWorkspaceId}::uuid
        ),
        pw as (
          select pw.id, pw.metadata
          from ${projectWorkspaces} pw
          inner join ew on ew.project_workspace_id = pw.id
          where pw.company_id = ${companyId}::uuid
            and ew.company_id = ${companyId}::uuid
            and ew.mode = 'shared_workspace'
        ),
        exec_rs as (
          select wrs.*
          from ${workspaceRuntimeServices} wrs
          inner join ew on wrs.execution_workspace_id = ew.id
          where wrs.company_id = ${companyId}::uuid
            and ew.company_id = ${companyId}::uuid
          order by wrs.updated_at desc, wrs.created_at desc
        ),
        proj_rs as (
          select wrs.*
          from ${workspaceRuntimeServices} wrs
          inner join pw on wrs.project_workspace_id = pw.id
          where wrs.company_id = ${companyId}::uuid
            and wrs.scope_type = 'project_workspace'
          order by wrs.updated_at desc, wrs.created_at desc
        )
        select
          (select row_to_json(ew) from ew) as workspace_row,
          (select pw.metadata from pw limit 1) as project_workspace_metadata,
          coalesce((select json_agg(row_to_json(exec_rs)) from exec_rs), '[]'::json) as exec_runtime_services,
          coalesce((select json_agg(row_to_json(proj_rs)) from proj_rs), '[]'::json) as proj_runtime_services
      `);

      const record = rows[0];
      const ew = record?.workspace_row;
      if (!ew) return null;
      if (ew.company_id !== companyId) {
        throw forbidden("Task workspace access is no longer available");
      }

      const mapRuntimeRow = (row: RuntimeServiceJsonRow): typeof workspaceRuntimeServices.$inferSelect => ({
        id: row.id,
        companyId: row.company_id,
        projectId: row.project_id ?? null,
        projectWorkspaceId: row.project_workspace_id ?? null,
        executionWorkspaceId: row.execution_workspace_id ?? null,
        issueId: row.issue_id ?? null,
        scopeType: row.scope_type,
        scopeId: row.scope_id ?? null,
        serviceName: row.service_name,
        status: row.status,
        lifecycle: row.lifecycle,
        reuseKey: row.reuse_key ?? null,
        command: row.command ?? null,
        cwd: row.cwd ?? null,
        port: row.port ?? null,
        url: row.url ?? null,
        provider: row.provider,
        providerRef: row.provider_ref ?? null,
        ownerAgentId: row.owner_agent_id ?? null,
        startedByRunId: row.started_by_run_id ?? null,
        lastUsedAt: toDate(row.last_used_at),
        startedAt: toDate(row.started_at),
        stoppedAt: toNullableDate(row.stopped_at),
        stopPolicy: row.stop_policy ?? null,
        exposure: row.exposure ?? null,
        exposureHandle: row.exposure_handle ?? null,
        backendUrl: row.backend_url ?? null,
        healthStatus: row.health_status,
        createdAt: toDate(row.created_at),
        updatedAt: toDate(row.updated_at),
      });

      const workspaceRow: typeof executionWorkspaces.$inferSelect = {
        id: ew.id,
        companyId: ew.company_id,
        projectId: ew.project_id ?? null,
        projectWorkspaceId: ew.project_workspace_id ?? null,
        sourceIssueId: ew.source_issue_id ?? null,
        mode: ew.mode,
        strategyType: ew.strategy_type,
        name: ew.name,
        status: ew.status,
        cwd: ew.cwd ?? null,
        repoUrl: ew.repo_url ?? null,
        baseRef: ew.base_ref ?? null,
        branchName: ew.branch_name ?? null,
        providerType: ew.provider_type,
        providerRef: ew.provider_ref ?? null,
        derivedFromExecutionWorkspaceId: ew.derived_from_execution_workspace_id ?? null,
        lastUsedAt: toDate(ew.last_used_at),
        openedAt: toDate(ew.opened_at),
        closedAt: toNullableDate(ew.closed_at),
        cleanupEligibleAt: toNullableDate(ew.cleanup_eligible_at),
        cleanupReason: ew.cleanup_reason ?? null,
        metadata: ew.metadata ?? null,
        createdAt: toDate(ew.created_at),
        updatedAt: toDate(ew.updated_at),
      };

      const execRows = selectCurrentRuntimeServiceRows(
        (Array.isArray(record?.exec_runtime_services) ? record.exec_runtime_services : []).map(mapRuntimeRow),
      );
      const projRows = selectCurrentRuntimeServiceRows(
        (Array.isArray(record?.proj_runtime_services) ? record.proj_runtime_services : []).map(mapRuntimeRow),
      );
      const effectiveRows = selectEffectiveRuntimeServicesForExecutionWorkspace(
        workspaceRow,
        execRows,
        projRows,
        record?.project_workspace_metadata ?? null,
      );
      return toExecutionWorkspace(
        workspaceRow,
        effectiveRows.map(toExecutionWorkspaceRuntimeService),
      );
    },

    assertReassignmentStorageCompatible: (
      input: Parameters<typeof assertTaskReassignmentStorageCompatible>[1],
    ) => assertTaskReassignmentStorageCompatible(db, input),
  };
}

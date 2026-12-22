import { and, desc, eq, sql } from "drizzle-orm";
import {
  companyMemberships,
  connectionGrants,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  projects,
  projectWorkspaces,
  toolConnections,
  toolConnectionInstalls,
  type Db,
} from "@paperclipai/db";
import type { ProjectGitAuthorization } from "@paperclipai/shared";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { issueService } from "./issues.js";
import { assertSelectedWorkspaceTrust } from "./task-repository-acquisition.js";
import { forbidden, HttpError, notFound } from "../errors.js";
import { isGitHubHttpsRemoteUrl, resolveManagedGitHubCredential } from "./git-credentials.js";
import type { PluginHostCallRefusalReason } from "@paperclipai/plugin-sdk";
import {
  resolveGitHubOperationCredentials,
  resolveGitHubWorkspacePrepareCredentials,
} from "./github-operation-credentials.js";
import { loadProjectRepositoryVisibility, normalizeProjectRepositoryUrl, projectRepositoryIsPrivate } from "./project-repositories.js";
import { recordProjectLifecycleEvent } from "./resource-lifecycle-events.js";
import { persistActivity, publishActivity } from "./activity-log.js";
import { secretService } from "./secrets.js";
import { assertTaskWorkspaceExecutionAccess, assertTaskWorkspaceSourceProjectAccess } from "./task-workspace-access.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { isCurrentCloudOwnerInstanceAdmin, loadCurrentCloudOwnerAuthority, type CurrentCloudOwnerAuthority } from "./cloud-tenant-authority.js";

/**
 * A background refusal that only a person can clear by authorizing or reconnecting
 * the project's GitHub connection. A storage plugin reads the closed reason (not
 * this text) to stop waiting for storage that cannot be provisioned until then.
 */
function gitAuthorizationRequired(message: string) {
  return Object.assign(forbidden(message), { hostCallRefusalReason: "git_authorization_required" satisfies PluginHostCallRefusalReason });
}

function transientGitToken(token: string | undefined): string {
  if (!token || token.length > 4096 || /[\0\r\n]/.test(token) || token.startsWith("secret://")) {
    throw forbidden("GitHub credential unavailable");
  }
  return token;
}

type GitCredentialRequest = { companyId: string; projectId: string; workspaceId: string; expectedRepository?: string };

/** Consent is for this exact personal grant, independent of tasks and agent delegation. */
export function projectGitAuthorizationService(db: Db) {
  /**
   * A Runner task's preparation or resume reads the repositories of its own project and of the projects it
   * references. Each request rechecks that the run is active, that the project is the task's own or one it mentions,
   * and that the run's actor may read it, then uses the run's GitHub credential for that repository, as a local run's
   * referenced-project checkout does. Project consent stays with the project's own lifecycle and workspace operations.
   */
  async function resolveForTaskReference(input: GitCredentialRequest, task: { projectIds: string[]; runId: string; agentId: string }) {
    if (!task.projectIds.includes(input.projectId)) throw forbidden("Git credentials require a matching host project operation");
    const row = await project(input.companyId, input.projectId);
    const [workspace] = await db.select().from(projectWorkspaces).where(and(eq(projectWorkspaces.companyId, input.companyId),
      eq(projectWorkspaces.projectId, row.id), eq(projectWorkspaces.id, input.workspaceId)));
    if (!workspace?.repoUrl) throw forbidden("Git credentials require a configured project repository");
    const repo = normalizeProjectRepositoryUrl(workspace.repoUrl);
    if (input.expectedRepository && repo.fullName.toLowerCase() !== input.expectedRepository.toLowerCase())
      throw forbidden("Project repository changed before GitHub authorization");
    const [run] = await db.select({
      status: heartbeatRuns.status,
      issueId: heartbeatRuns.issueId,
      contextIssueId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'issueId'`,
      taskId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'taskId'`,
      responsibleUserId: heartbeatRuns.responsibleUserId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
    }).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, task.runId), eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, task.agentId)));
    const issueId = run?.issueId ?? run?.nativeIssueId ?? run?.contextIssueId ?? run?.taskId;
    const [issue] = typeof issueId === "string"
      ? await db.select({ projectId: issues.projectId }).from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.companyId, input.companyId)))
      : [];
    if (!run || run.status !== "running" || !issue || typeof issueId !== "string") throw forbidden("Active task run is unavailable");
    if (issue.projectId !== row.id &&
        !(await issueService(db).findMentionedProjectIds(issueId, { includeCommentBodies: true })).includes(row.id))
      throw forbidden("Project is not referenced by this task");
    const actor: AuthorizationActor = {
      type: "agent", source: "agent_jwt", companyId: input.companyId, agentId: task.agentId, runId: task.runId,
      onBehalfOfUserId: run.responsibleUserId === "local-board" ? null : run.responsibleUserId,
    };
    const decision = await authorizationService(db).decide({
      actor, action: "project:read", resource: { type: "project", companyId: input.companyId, projectId: row.id },
      scope: { projectId: row.id },
    }).catch(() => null);
    if (decision?.allowed !== true) throw forbidden("Project is not authorized for this run");
    // The source project's trust policy can change after admission; recheck it as referenced-repository attach does.
    await assertSelectedWorkspaceTrust(db, { companyId: input.companyId, actor, issueId, sourceProjectId: row.id });
    if (!(await projectRepositoryIsPrivate(db, input.companyId, workspace))) return null;
    const result = await resolveGitHubWorkspacePrepareCredentials(db, {
      companyId: input.companyId, runId: task.runId, agentId: task.agentId, remoteUrl: workspace.repoUrl,
    });
    if (result.status !== "available") throw forbidden(result.reason ?? "Run GitHub authorization unavailable");
    return transientGitToken(result.env.PAPERCLIP_GIT_TOKEN);
  }
  async function project(companyId: string, projectId: string, allowArchived = false) {
    const [row] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.companyId, companyId), eq(projects.id, projectId)));
    if (!row || (!allowArchived && row.archivedAt)) throw notFound("Active project not found");
    return row;
  }
  async function eligible(companyId: string, userId: string) {
    const [member] = await db
      .select()
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      );
    if (!member || member.membershipRole === "viewer") return [];
    const rows = await db
      .select({ grant: connectionGrants, connection: toolConnections })
      .from(connectionGrants)
      .innerJoin(
        toolConnections,
        and(eq(toolConnections.id, connectionGrants.connectionId), eq(toolConnections.companyId, companyId)),
      )
      .innerJoin(
        toolConnectionInstalls,
        and(
          eq(toolConnectionInstalls.connectionId, toolConnections.id),
          eq(toolConnectionInstalls.companyId, companyId),
          eq(toolConnectionInstalls.targetType, "company"),
          eq(toolConnectionInstalls.targetId, companyId),
        ),
      )
      .where(
        and(
          eq(connectionGrants.companyId, companyId),
          eq(connectionGrants.kind, "user"),
          eq(connectionGrants.subjectUserId, userId),
          eq(connectionGrants.status, "active"),
          eq(toolConnections.enabled, true),
          eq(toolConnections.status, "active"),
        ),
      );
    return rows.filter(
      ({ grant, connection }) =>
        (connection.config?.sourceTemplateKey === "github" ||
          connection.transportConfig?.sourceTemplateKey === "github") &&
        grant.providerTenant?.github?.repositoryCount &&
        grant.providerTenant.github.installationCount > 0,
    );
  }
  function consentActor(userId: string, originalActor?: AuthorizationActor): AuthorizationActor {
    const actor: AuthorizationActor = originalActor ?? { type: "board", userId,
      source: isCloudManagedInstance() ? "cloud_tenant" : "session", ignoreInstanceAdmin: true };
    if (actor.type !== "board" || actor.userId !== userId) throw forbidden("A person must choose their own GitHub connection");
    return actor;
  }
  async function loadConsentAuthority(userId: string, originalActor?: AuthorizationActor): Promise<CurrentCloudOwnerAuthority | null> {
    const actor = consentActor(userId, originalActor);
    if ((!isCloudManagedInstance() && actor.source !== "cloud_tenant") || actor.ignoreInstanceAdmin || actor.source === "mcp_oauth") return null;
    return loadCurrentCloudOwnerAuthority(userId);
  }
  async function currentConsentActor(userId: string, originalActor: AuthorizationActor | undefined,
    cloudAuthority: CurrentCloudOwnerAuthority | null): Promise<AuthorizationActor> {
    const actor = consentActor(userId, originalActor);
    if (!isCloudManagedInstance() && actor.source !== "cloud_tenant") return actor;
    const isInstanceAdmin = !actor.ignoreInstanceAdmin && actor.source !== "mcp_oauth" &&
      await isCurrentCloudOwnerInstanceAdmin(db, userId, cloudAuthority);
    return { ...actor, source: actor.source === "local_implicit" ? "session" : actor.source,
      isInstanceAdmin, ignoreInstanceAdmin: !isInstanceAdmin };
  }
  async function options(companyId: string, userId: string): Promise<ProjectGitAuthorization["options"]> {
    return (await eligible(companyId, userId)).map(({ grant, connection }) => ({
      grantId: grant.id, connectionName: connection.name, login: grant.providerTenant!.github!.login,
      repositoryIds: grant.providerTenant!.github!.repositories?.map(repo => repo.id) ?? [],
    }));
  }
  async function read(companyId: string, projectId: string, userId: string): Promise<ProjectGitAuthorization> {
    const [row, own, sources, isPrivateRepository] = await Promise.all([
      project(companyId, projectId, true),
      eligible(companyId, userId),
      db.select().from(projectWorkspaces)
        .where(and(eq(projectWorkspaces.companyId, companyId), eq(projectWorkspaces.projectId, projectId))),
      loadProjectRepositoryVisibility(db, companyId),
    ]);
    const githubSources = sources
      .filter((source): source is typeof source & { repoUrl: string } =>
        Boolean(source.repoUrl && isGitHubHttpsRemoteUrl(source.repoUrl)))
      .map((source) => ({
        source,
        name: normalizeProjectRepositoryUrl(source.repoUrl).fullName.toLowerCase(),
      }));
    const [selected, visibilityResults] = await Promise.all([
      row.gitAuthorizedByUserId && row.gitAuthorizationGrantId
        ? (row.gitAuthorizedByUserId === userId ? Promise.resolve(own) : eligible(companyId, row.gitAuthorizedByUserId))
            .then((grants) => grants.find(({ grant }) => grant.id === row.gitAuthorizationGrantId))
        : Promise.resolve(undefined),
      Promise.all(
        githubSources.map(async ({ source, name }) => {
          let isPrivate = true;
          try { isPrivate = await isPrivateRepository(source); }
          catch (error) { if (!(error instanceof HttpError) || error.status !== 422) throw error; }
          return { name, isPrivate };
        }),
      ),
    ]);
    const sourceNames = new Set(visibilityResults.map((entry) => entry.name));
    const privateNames = visibilityResults.filter((entry) => entry.isPrivate).map((entry) => entry.name);
    const visibleIds = new Set(own.flatMap(({ grant }) => grant.providerTenant?.github?.repositories?.map(repo => repo.id) ?? []));
    return { grantId: row.gitAuthorizationGrantId, authorizedByUserId: row.gitAuthorizedByUserId,
      authorizedRepositoryIds: selected?.grant.providerTenant?.github?.repositories
        ?.filter(repo => visibleIds.has(repo.id) || sourceNames.has(repo.fullName.toLowerCase())).map(repo => repo.id) ?? [],
      options: own.filter(({ grant }) => {
        const names = new Set(grant.providerTenant?.github?.repositories?.map(repo => repo.fullName.toLowerCase()));
        return privateNames.every(name => names.has(name));
      })
        .map(({ grant, connection }) => ({ grantId: grant.id, connectionName: connection.name,
          login: grant.providerTenant!.github!.login, repositoryIds: grant.providerTenant?.github?.repositories?.map(repo => repo.id) ?? [] })) };
  }
  async function setInTransaction(companyId: string, projectId: string, userId: string, grantId: string | null) {
    const [row] = await db.select().from(projects)
      .where(and(eq(projects.companyId, companyId), eq(projects.id, projectId))).for("update");
    if (!row || (row.archivedAt && grantId)) throw notFound("Active project not found");
    const selected = grantId ? (await eligible(companyId, userId)).find(({ grant }) => grant.id === grantId) : null;
    if (grantId && !selected) throw forbidden("Select your own active company-installed GitHub authorization");
    if (selected) {
      const sources = await db.select().from(projectWorkspaces)
        .where(and(eq(projectWorkspaces.companyId, companyId), eq(projectWorkspaces.projectId, projectId)));
      const isPrivateRepository = await loadProjectRepositoryVisibility(db, companyId, { bypassDiscoveryCache: true });
      const names = new Set(selected.grant.providerTenant?.github?.repositories?.map(repo => repo.fullName.toLowerCase()));
      for (const source of sources) {
        if (!source.repoUrl || !isGitHubHttpsRemoteUrl(source.repoUrl) || !await isPrivateRepository(source)) continue;
        const repo = normalizeProjectRepositoryUrl(source.repoUrl);
        if (!names.has(repo.fullName.toLowerCase()))
          throw forbidden("Project GitHub authorization does not include this repository; refresh Connector access");
      }
    }
    await db.update(projects).set({ gitAuthorizationGrantId: grantId,
      gitAuthorizedByUserId: grantId ? userId : null, updatedAt: new Date() }).where(eq(projects.id, row.id));
    await recordProjectLifecycleEvent(db, companyId, projectId);
    const { publication } = await persistActivity(db, { companyId, actorType: "user", actorId: userId,
      action: grantId ? "project.git_authorized" : "project.git_authorization_revoked",
      entityType: "project", entityId: projectId, details: { grantId } });
    return publication;
  }
  async function requiresAuthorization(companyId: string, projectId: string) {
    const row = await project(companyId, projectId);
    const selected = row.gitAuthorizedByUserId && row.gitAuthorizationGrantId
      ? (await eligible(companyId, row.gitAuthorizedByUserId)).find(({ grant }) => grant.id === row.gitAuthorizationGrantId) : null;
    const sources = await db.select().from(projectWorkspaces)
      .where(and(eq(projectWorkspaces.companyId, companyId), eq(projectWorkspaces.projectId, projectId)));
    const isPrivateRepository = await loadProjectRepositoryVisibility(db, companyId, { bypassDiscoveryCache: true });
    const names = new Set(selected?.grant.providerTenant?.github?.repositories?.map(repo => repo.fullName.toLowerCase()));
    for (const source of sources) {
      if (!source.repoUrl || !isGitHubHttpsRemoteUrl(source.repoUrl) || !await isPrivateRepository(source)) continue;
      const repo = normalizeProjectRepositoryUrl(source.repoUrl);
      if (!names.has(repo.fullName.toLowerCase())) return true;
    }
    return false;
  }
  return {
    read, options, setInTransaction, requiresAuthorization, loadConsentAuthority,
    async assertRequestAllowed(companyId: string, issueId: string, projectId: string,
      actor: { agentId?: string | null; runId?: string | null; userId?: string | null; systemId?: string | null; authorizationActor?: AuthorizationActor }) {
      await project(companyId, projectId);
      if (actor.systemId === "system:project-git-authorization") return;
      if (actor.agentId && actor.runId) {
        const [run] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId }).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, actor.runId), eq(heartbeatRuns.companyId, companyId),
            eq(heartbeatRuns.agentId, actor.agentId), eq(heartbeatRuns.status, "running"),
            sql`${boundRunIssueIdSql()} = ${issueId}`));
        if (!run) throw forbidden("A current task run is required to request repository access");
        await assertTaskWorkspaceSourceProjectAccess(db, { type: "agent", source: "agent_jwt", companyId,
          agentId: actor.agentId, runId: actor.runId, onBehalfOfUserId: run.responsibleUserId }, companyId, projectId);
        return;
      }
      if (!actor.userId || actor.agentId) throw forbidden("Repository access request is unavailable");
      const cloudAuthority = await loadConsentAuthority(actor.userId, actor.authorizationActor);
      const decision = await authorizationService(db).decide({ actor: await currentConsentActor(actor.userId, actor.authorizationActor, cloudAuthority), action: "project:read",
        resource: { type: "project", companyId, projectId } });
      if (!decision.allowed) throw forbidden(decision.explanation);
    },
    async hasAcceptedPreparationAuthorization(companyId: string, issueId: string, run: { status: string; errorCode: string | null; resultJson?: unknown }) {
      const result = run.resultJson as Record<string, unknown> | null;
      const configuration = result?.configurationIncomplete as Record<string, unknown> | undefined;
      const preparation = result?.executionRecovery as Record<string, unknown> | undefined;
      if (preparation?.kind !== "bootstrap" || preparation.providerWorkStarted !== false || run.status !== "failed" || run.errorCode !== "configuration_incomplete" ||
        configuration?.reason !== "project_git_authorization_required" || typeof configuration.projectId !== "string" ||
        typeof configuration.interactionId !== "string") return false;
      const [accepted] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
        eq(issueThreadInteractions.id, configuration.interactionId), eq(issueThreadInteractions.companyId, companyId),
        eq(issueThreadInteractions.issueId, issueId), eq(issueThreadInteractions.kind, "request_confirmation"),
        eq(issueThreadInteractions.status, "accepted"),
        sql`${issueThreadInteractions.payload}->'projectGitAuthorization'->>'projectId' = ${configuration.projectId}`,
      )).limit(1);
      if (!accepted) return false;
      try { return !await requiresAuthorization(companyId, configuration.projectId); }
      catch (error) { if (error instanceof HttpError && (error.status === 404 || error.status === 422)) return false; throw error; }
    },
    async resolvePreparationBlock(companyId: string, issueId: string, projectId: string) {
      const [latest] = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode, resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), sql`${boundRunIssueIdSql()} = ${issueId}`))
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
      const configuration = latest?.resultJson?.configurationIncomplete as Record<string, unknown> | undefined;
      if (latest?.status !== "failed" || latest.errorCode !== "configuration_incomplete" ||
        configuration?.reason !== "project_git_authorization_required" || configuration.projectId !== projectId) return false;
      const recovery = issueRecoveryActionService(db);
      const active = await recovery.getActiveForIssue(companyId, issueId);
      if (!active || active.kind !== "configuration_validation" || active.cause !== "configuration_incomplete" ||
        active.evidence.latestRunId !== latest.id) return false;
      return Boolean(await recovery.resolveActiveForIssue({ companyId, sourceIssueId: issueId, actionId: active.id,
        status: "resolved", outcome: "restored", resolutionNote: "The project editor authorized GitHub access. Resume workspace preparation." }));
    },
    async authorizeInteraction(companyId: string, projectId: string, userId: string, grantId: string,
      originalActor: AuthorizationActor | undefined, cloudAuthority: CurrentCloudOwnerAuthority | null) {
      const currentActor = await currentConsentActor(userId, originalActor, cloudAuthority);
      for (const action of ["project:read", "project:write_workspace"] as const) {
        const decision = await authorizationService(db).decide({ actor: currentActor, action,
          resource: { type: action === "project:write_workspace" ? "issue" : "project", companyId, projectId, assigneeAgentId: null }, scope: { projectId, assigneeAgentId: null } });
        if (!decision.allowed) throw forbidden(decision.explanation);
      }
      return setInTransaction(companyId, projectId, userId, grantId);
    },
    async set(companyId: string, projectId: string, userId: string, grantId: string | null) {
      const publication = await db.transaction(tx => projectGitAuthorizationService(tx as unknown as Db)
        .setInTransaction(companyId, projectId, userId, grantId));
      publishActivity(publication);
      return read(companyId, projectId, userId);
    },
    async resolve(
      input: GitCredentialRequest,
      scope?: {
        projectId: string;
        workspaceId?: string;
        runId?: string;
        agentId?: string;
        operation?: "prepare" | "inspect" | "remove";
      },
      task?: { projectIds: string[]; runId: string; agentId: string },
    ) {
      if (!scope && task) return resolveForTaskReference(input, task);
      if (
        !scope ||
        scope.projectId !== input.projectId ||
        (scope.workspaceId && scope.workspaceId !== input.workspaceId)
      )
        throw forbidden("Git credentials require a matching host project operation");
      const cleanup = scope.workspaceId === input.workspaceId && !scope.runId && !scope.agentId &&
        (scope.operation === "inspect" || scope.operation === "remove");
      const row = await project(input.companyId, input.projectId, cleanup);
      const [workspace] = await db
        .select()
        .from(projectWorkspaces)
        .where(
          and(
            eq(projectWorkspaces.companyId, input.companyId),
            eq(projectWorkspaces.projectId, input.projectId),
            eq(projectWorkspaces.id, input.workspaceId),
          ),
        );
      if (!workspace?.repoUrl) throw forbidden("Git credentials require a configured project repository");
      const repo = normalizeProjectRepositoryUrl(workspace.repoUrl);
      if (input.expectedRepository && repo.fullName.toLowerCase() !== input.expectedRepository.toLowerCase())
        throw forbidden("Project repository changed before GitHub authorization");
      const isPrivate = await projectRepositoryIsPrivate(db, input.companyId, workspace);
      if (scope.runId || scope.agentId) {
        if (!scope.runId || !scope.agentId) throw forbidden("Incomplete foreground Git identity");
        const [run] = await db
          .select({
            status: heartbeatRuns.status,
            issueId: heartbeatRuns.issueId,
            contextIssueId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'issueId'`,
            taskId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'taskId'`,
            responsibleUserId: heartbeatRuns.responsibleUserId,
            nativeIssueId: heartbeatRuns.nativeIssueId,
          })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.id, scope.runId),
              eq(heartbeatRuns.companyId, input.companyId),
              eq(heartbeatRuns.agentId, scope.agentId),
            ),
          );
        const issueId = run?.issueId ?? run?.nativeIssueId ?? run?.contextIssueId ?? run?.taskId;
        const [issue] =
          typeof issueId === "string"
            ? await db
                .select({ executionWorkspaceId: issues.executionWorkspaceId })
                .from(issues)
                .where(and(eq(issues.id, issueId), eq(issues.companyId, input.companyId)))
            : [];
        if (!run || run.status !== "running" || !issue || typeof issueId !== "string")
          throw forbidden("Active task run is unavailable");
        await assertTaskWorkspaceExecutionAccess(db, {
          type: "agent", source: "agent_jwt", companyId: input.companyId,
          agentId: scope.agentId, runId: scope.runId,
          onBehalfOfUserId: run.responsibleUserId === "local-board" ? null : run.responsibleUserId,
        }, input.companyId, {
          issueId, workspaceId: issue.executionWorkspaceId, projectWorkspaceId: workspace.id,
        });
        if (!isPrivate) return null;
        const result = scope.operation === "prepare"
          ? await resolveGitHubWorkspacePrepareCredentials(db, {
              companyId: input.companyId,
              runId: scope.runId,
              agentId: scope.agentId,
              remoteUrl: workspace.repoUrl,
            })
          : await resolveGitHubOperationCredentials(db, {
              companyId: input.companyId,
              runId: scope.runId,
              agentId: scope.agentId,
            });
        if (result.status !== "available") throw forbidden(result.reason ?? "Run GitHub authorization unavailable");
        return transientGitToken(result.env.PAPERCLIP_GIT_TOKEN);
      }
      if (!isPrivate) return null;
      if (!row.gitAuthorizationGrantId)
        throw gitAuthorizationRequired("Authorize this project's GitHub connection before provisioning private repositories");
      const selected =
        row.gitAuthorizedByUserId &&
        (await eligible(input.companyId, row.gitAuthorizedByUserId)).find(
          ({ grant }) => grant.id === row.gitAuthorizationGrantId,
        );
      if (!row.gitAuthorizedByUserId || !selected)
        throw gitAuthorizationRequired("Project GitHub authorization is unavailable; reconnect or select an authorization");
      const cloud = isCloudManagedInstance();
      const isInstanceAdmin = cloud && await isCurrentCloudOwnerInstanceAdmin(db, row.gitAuthorizedByUserId,
        await loadCurrentCloudOwnerAuthority(row.gitAuthorizedByUserId));
      await assertTaskWorkspaceSourceProjectAccess(db, {
        type: "board", source: cloud ? "cloud_tenant" : "session", userId: row.gitAuthorizedByUserId, isInstanceAdmin,
      }, input.companyId, row.id);
      if (resolveCoreTrustPreset({ companyId: input.companyId, workspaceSourceProject: row }).kind !== "standard")
        throw forbidden("GitHub credentials are not available to low-trust or unverified projects");
      // Project consent follows this connection's repository access, including future project sources.
      if (
        !selected.grant.providerTenant?.github?.repositories?.some(
          (r) => r.fullName.toLowerCase() === repo.fullName.toLowerCase(),
        )
      ) {
        throw gitAuthorizationRequired("Project GitHub authorization does not include this repository; refresh Connector access");
      }
      const resolved = await resolveManagedGitHubCredential(db, secretService(db), input.companyId, {
        responsibleUserId: row.gitAuthorizedByUserId,
        explicitGrantId: row.gitAuthorizationGrantId,
        allowStandingDelegation: false,
      });
      // A failed lookup leaves the authorization valid, so the caller may retry; only
      // a missing or unusable credential needs a person to reconnect.
      if (!resolved.credential && resolved.temporary)
        throw forbidden("Project GitHub credential is temporarily unavailable; retry shortly");
      if (!resolved.credential || resolved.credential.grantId !== row.gitAuthorizationGrantId)
        throw gitAuthorizationRequired("Project GitHub credential unavailable; reconnect the selected authorization");
      return transientGitToken(resolved.credential.token);
    },
  };
}

import { projectEnvironmentOptions } from "../services/project-environments.js";
import { listProtectedEnvironmentKeyHolders, protectedEnvironmentKeyWarnings } from "../services/protected-environment-keys.js";
import { projectGitAuthorizationService } from "../services/project-git-authorization.js";
import { skillAccessRequestContext } from "../services/skill-access.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import multer from "multer";
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { activityLog, executionWorkspaces, heartbeatRuns } from "@paperclipai/db";
import type { StorageService } from "../storage/types.js";
import {
  formatAttachmentSize,
  isAllowedContentType,
  MAX_ATTACHMENT_BYTES,
  normalizeUploadAttachmentContentType,
} from "../attachment-types.js";
import { HttpError } from "../errors.js";
import {
  attachmentUploadSpoolLimiter,
  createDiskSpoolMulterStorage,
  type SpooledUploadedFile,
} from "../services/upload-spool.js";
import type { RecordUploadSpoolLease } from "../services/record-upload-spool-limiter.js";
import {
  attachProjectContextInTransaction,
  getProjectContextFileByAssetId,
  listProjectContext,
  listProjectContextPage,
  removeProjectContextFolder,
  removeProjectContextItem,
} from "../services/project-context.js";
import { requireDeletionApproval } from "../services/agent-deletion-approval.js";
import { projectToolContext } from "../services/project-tool-context.js";
import { withIndependentWorkspaceSourceLocks } from "../services/workspace-source-lock.js";
import { museExternalAgents, withExternalExecutionAdmission } from "../modules/external-agents/index.js";
import { parseNativeExecutionInput } from "../vendor/paperclip-runner/index.js";
import { persistActivity, publishActivity, type ActivityPublication } from "../services/activity-log.js";
import { z } from "zod";
import { normalizeProjectRepositoryUrl, resolveProjectRepositorySelection } from "../services/project-repositories.js";
import { toolAccessService } from "../services/tool-access.js";
import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { agents, authUsers, companyMemberships, instanceUserRoles, issues, projectAccessMembers, projectContextItems, projects, teamMembers, teams } from "@paperclipai/db";
import {
  autoUnassignLowTrustAssignees,
  findPrivateSubtreeIssueIdsForProjects,
  isAgentPositivelyLowTrust,
  teamContainsStandardTrustAgents,
} from "../services/low-trust-privacy.js";
import {
  addProjectAccessMemberSchema,
  createProjectSchema,
  projectContextInputSchema,
  projectDiscoverySchema,
  type ProjectContextInput,
  type ProjectDiscoveryPage,
  createProjectWorkspaceSchema,
  deriveProjectUrlKey,
  findWorkspaceCommandDefinition,
  isUuidLike,
  matchWorkspaceRuntimeServiceToCommand,
  normalizeProjectUrlKey,
  updateProjectSchema,
  projectChatTimelineQuerySchema,
  createProjectChatMessageSchema,
  updateProjectWorkspaceSchema,
  workspaceRuntimeControlTargetSchema,
} from "@paperclipai/shared";
import type { ProjectStatus, WorkspaceRuntimeDesiredState, WorkspaceRuntimeServiceStateMap } from "@paperclipai/shared";
import { issueReadSqlCondition } from "../services/authorization.js";
import { getConversationByAgentRefWithReadState, withConversationReadState } from "../services/agent-chat-read-state.js";
import { issueService } from "../services/issues.js";
import { listProjectChatTasks, listProjectChatTimeline, postProjectChatMessage, type ProjectChatCursor } from "../services/project-chat.js";
import { trackProjectCreated } from "@paperclipai/shared/telemetry";
import { validate } from "../middleware/validate.js";
import { accessService, heartbeatService, projectService, logActivity, teamService, workspaceOperationService } from "../services/index.js";
import { assetService } from "../services/assets.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { externalObjectService } from "../services/external-objects.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { assertManagedSandboxAllowsHostWorkspaceCommand, assertManagedSandboxAllowsHostWorkspaceFolder } from "../services/managed-sandbox-host-floor.js";
import { assertBoard, assertBoardOrAgent, assertCompanyAccess, boardAccessRequired, getAccessibleResource, getActorInfo } from "./authz.js";
import { assertStandardTrustAgent, isStandardTrustRequest } from "./agent-person-authz.js";
import { canActorReadPrivateAgent, isDirectSubordinateAgent } from "../services/agent-privacy.js";
import { resolveActorResponsibleUserIds } from "../services/authorization-read-scope.js";
import { ensureProjectAccessMember, type ProjectRow } from "../services/projects.js";
import {
  createProjectChatTasksTiming,
  createProjectListTiming,
  createProjectReadTiming,
  type ProjectReadTiming,
} from "../services/project-read-timing.js";
import {
  buildWorkspaceRuntimeDesiredStatePatch,
  listConfiguredRuntimeServiceEntries,
  runWorkspaceJobForControl,
  startRuntimeServicesForWorkspaceControl,
  stopRuntimeServicesForExecutionWorkspace,
  stopRuntimeServicesForProjectWorkspace,
} from "../services/workspace-runtime.js";
import {
  assertNoAgentHostWorkspaceCommandMutation,
  collectProjectExecutionWorkspaceCommandPaths,
  collectProjectWorkspaceCommandPaths,
} from "./workspace-command-authz.js";
import { assertCanManageProjectWorkspaceRuntimeServices } from "./workspace-runtime-service-authz.js";
import { getTelemetryClient } from "../telemetry.js";
import { appendWithCap } from "../adapters/utils.js";
import { secretService } from "../services/secrets.js";

const WORKSPACE_CONTROL_OUTPUT_MAX_CHARS = 256 * 1024;
const SHARED_WORKSPACE_STOP_AND_RESTART_ACTIONS = new Set(["stop", "restart"]);
const PROJECT_DELETION_CLAIM_TTL_MS = 60_000;
const PROJECT_DELETION_CLAIM_RENEW_MS = 10_000;
const PROJECT_DELETION_DRAIN_STATUSES = [
  "queued", "scheduled_retry", "running", "succeeded", "interrupted", "failed", "cancelled", "timed_out",
];

function parseProjectChatCursor(raw: string): ProjectChatCursor {
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof value?.at !== "string" || !Number.isFinite(Date.parse(value.at)) || !z.uuid().safeParse(value?.id).success) {
      throw new Error();
    }
    return { at: value.at, id: value.id };
  } catch {
    throw badRequest("Invalid project chat cursor");
  }
}

export function projectRoutes(db: Db, storage?: StorageService) {
  const router = Router();
  router.use(skillAccessRequestContext);
  const svc = projectService(db);
  const heartbeat = heartbeatService(db);
  const assetsSvc = assetService(db);

  async function repositoryViewer(req: Request) {
    if (req.actor.type === "board") return { userId: req.actor.userId ?? null, localTrusted: req.actor.source === "local_implicit" };
    const context = await projectToolContext(db, req.actor);
    if (!context.userId) throw forbidden("Repository access requires a responsible user");
    return context;
  }

  async function selectedRepositories(req: Request, companyId: string, ids: string[], existing: import("@paperclipai/shared").ProjectWorkspace[] = []) {
    const viewer = await repositoryViewer(req);
    if (!ids.length) return [];
    const available = await toolAccessService(db).listProjectRepositories(companyId, viewer.userId, viewer.localTrusted);
    return resolveProjectRepositorySelection(ids, available.repositories, existing);
  }
  const access = accessService(db);
  const secretsSvc = secretService(db);
  const workspaceOperations = workspaceOperationService(db);
  const instanceSettings = instanceSettingsService(db);
  const externalObjectsSvc = externalObjectService(db);
  const strictSecretsMode = process.env.PAPERCLIP_SECRETS_STRICT_MODE === "true";

  /**
   * Managed-sandbox-only policy (`enableManagedSandboxOnly`): a project
   * workspace `cwd` is an absolute path on the execution host. When the policy
   * is on every agent runs in the platform-managed environment, so there is no
   * host for a user to point at and a write that carries a path is refused
   * rather than stored and silently ignored. This is the floor behind the
   * hidden UI field, and it applies to every actor, mirroring how
   * `assertNoAgentHostWorkspaceCommandMutation` floors host-executed commands
   * on these same routes.
   *
   * `cwd: null` still passes: clearing a stale path is exactly what an instance
   * that just turned the policy on needs to do. The settings read only happens
   * when the payload actually carries a path.
   */
  async function assertNoManagedSandboxWorkspacePath(workspacePatch: unknown) {
    await assertManagedSandboxAllowsHostWorkspaceFolder(instanceSettings, workspacePatch);
  }

  async function stopProjectDeletionActivity(
    project: Awaited<ReturnType<typeof svc.getById>>,
    reopening: boolean,
  ) {
    if (!project) return;

    const issueRunRefs = await db
      .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.projectId, project.id));
    const referencedRunIds = Array.from(
      new Set(
        issueRunRefs.flatMap((row) => [row.checkoutRunId, row.executionRunId]).filter(Boolean),
      ),
    ) as string[];
    const referencedActiveRuns =
      referencedRunIds.length > 0
        ? await db
            .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
            .from(heartbeatRuns)
            .where(
              and(
                inArray(heartbeatRuns.id, referencedRunIds),
                inArray(
                  heartbeatRuns.status,
                  project.status === "deleting" ? PROJECT_DELETION_DRAIN_STATUSES : ["queued", "running"],
                ),
              ),
            )
        : [];
    const contextualActiveRuns = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, project.companyId),
        inArray(
          heartbeatRuns.status,
          project.status === "deleting" ? PROJECT_DELETION_DRAIN_STATUSES : ["queued", "running"],
        ),
        sql`${heartbeatRuns.contextSnapshot} ->> 'projectId' = ${project.id}`,
      ));

    const candidateRuns = [...referencedActiveRuns, ...contextualActiveRuns];
    const cancellableStatuses = reopening ? ["queued", "running", "scheduled_retry"] : ["queued", "running"];
    const activeRunIds = new Set(candidateRuns.filter((run) => cancellableStatuses.includes(run.status)).map((run) => run.id));
    const drainRunIds = new Set(candidateRuns.map((run) => run.id));
    for (const runId of activeRunIds) {
      await heartbeat.cancelRun(runId, reopening
        ? "Cancelled while recovering the project from interrupted deletion"
        : "Cancelled because the project was deleted");
    }
    for (const workspace of project.workspaces) {
      await stopRuntimeServicesForProjectWorkspace({
        db,
        projectWorkspaceId: workspace.id,
      });
    }
    const projectExecutionWorkspaces = await db
      .select({ id: executionWorkspaces.id, cwd: executionWorkspaces.cwd })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.projectId, project.id));
    for (const workspace of projectExecutionWorkspaces) {
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      });
    }
    for (const runId of drainRunIds) {
      await heartbeat.waitForRunExecutionDrain(runId, { timeoutMs: 30_000 });
    }
  }

  /**
   * PAP-749 task 1d: the project's decision owner gets this project's ownerless
   * Needs You cards, so only a board user may choose them, and they must be an
   * active member of the company. `null` clears it; agents cannot change it.
   */
  async function assertProjectDecisionOwner(
    req: Request,
    companyId: string,
    decisionOwnerUserId: unknown,
    current: string | null = null,
  ) {
    if (decisionOwnerUserId === undefined || decisionOwnerUserId === current) return;
    if (req.actor.type !== "board") throw forbidden("Only board users can set a project's decision owner");
    if (typeof decisionOwnerUserId !== "string") return;
    const membership = await access.getMembership(companyId, "user", decisionOwnerUserId);
    if (membership?.status !== "active") {
      throw unprocessable("Project decision owner must be an active member of this company");
    }
  }

  async function resolveCompanyIdForProjectReference(req: Request) {
    const companyIdQuery = req.query.companyId;
    const requestedCompanyId =
      typeof companyIdQuery === "string" && companyIdQuery.trim().length > 0
        ? companyIdQuery.trim()
        : null;
    if (requestedCompanyId) {
      assertCompanyAccess(req, requestedCompanyId);
      return requestedCompanyId;
    }
    if (req.actor.type === "agent" && req.actor.companyId) {
      return req.actor.companyId;
    }
    return null;
  }

  const verifiedReadableProjectByRequest = new WeakMap<Request, { id: string; companyId: string }>();
  const resolvedProjectRowByRequest = new WeakMap<Request, ProjectRow>();
  const projectReadTimingByRequest = new WeakMap<Request, ProjectReadTiming>();

  function isFullProjectRow(candidate: unknown): candidate is ProjectRow {
    if (!candidate || typeof candidate !== "object") return false;
    const row = candidate as Record<string, unknown>;
    return (
      typeof row.id === "string" &&
      typeof row.companyId === "string" &&
      typeof row.name === "string" &&
      typeof row.status === "string" &&
      typeof row.visibility === "string" &&
      row.createdAt instanceof Date
    );
  }

  function isProjectDetailGetRequest(req: Request): boolean {
    return req.method === "GET" && /^\/projects\/[^/]+\/?$/.test(req.path);
  }

  async function normalizeProjectReference(req: Request, rawId: string, timing?: ProjectReadTiming) {
    if (isUuidLike(rawId)) return rawId;
    const companyId = await resolveCompanyIdForProjectReference(req);
    if (!companyId) return rawId;
    const urlKey = normalizeProjectUrlKey(rawId);
    if (!urlKey) return rawId;
    const loadCandidates = async (): Promise<Array<{ id: string; companyId: string; name: string }>> =>
      typeof svc.listUrlKeyCandidates === "function"
        ? svc.listUrlKeyCandidates(companyId, urlKey)
        : svc
            .list(companyId, { includeArchived: true })
            .then((rows) => rows.filter((project) => deriveProjectUrlKey(project.name, project.id) === urlKey));
    const candidateProjects = timing ? await timing.time("resolve", loadCandidates) : await loadCandidates();
    const matches = timing
      ? await timing.time("access", () => filterProjectsForActor(req, candidateProjects))
      : await filterProjectsForActor(req, candidateProjects);
    if (matches.length > 1) {
      throw conflict("Project shortname is ambiguous in this company. Use the project ID.");
    }
    if (matches.length === 1) {
      const match = matches[0]!;
      verifiedReadableProjectByRequest.set(req, { id: match.id, companyId });
      if (isFullProjectRow(match)) {
        resolvedProjectRowByRequest.set(req, match);
      }
      return match.id;
    }
    return rawId;
  }

  async function loadAccessibleProjectRow(req: Request, res: Response, id: string) {
    const preloadedRow = resolvedProjectRowByRequest.get(req);
    if (preloadedRow && preloadedRow.id === id) {
      return getAccessibleResource(req, res, preloadedRow, "Project not found");
    }
    if (typeof svc.getRowById === "function") {
      const row = isUuidLike(id) ? await svc.getRowById(id) : null;
      return getAccessibleResource(req, res, row, "Project not found");
    }
    return getAccessibleResource(req, res, svc.getById(id), "Project not found");
  }

  async function filterProjectsWithBoardDecision<T extends { id: string; companyId: string; visibility?: string }>(
    req: Request,
    companyId: string,
    rows: T[],
    boardReadDecision: { allowed?: boolean; reason?: string } | null | undefined,
  ): Promise<T[]> {
    if (!boardReadDecision?.allowed) {
      return filterProjectsForActor(req, rows);
    }
    const bypassesProjectPrivacy = boardReadDecision.reason === "allow_local_board";
    const projectsNeedingPerProjectCheck = rows.filter(
      (project) =>
        typeof project.id !== "string" ||
        typeof project.companyId !== "string" ||
        project.companyId !== companyId ||
        (!bypassesProjectPrivacy && project.visibility !== "open"),
    );
    if (projectsNeedingPerProjectCheck.length === 0) {
      return rows;
    }
    const allowedCheckedProjects = await filterProjectsForActor(req, projectsNeedingPerProjectCheck);
    const allowedCheckedSet = new Set(allowedCheckedProjects);
    const needsCheckSet = new Set(projectsNeedingPerProjectCheck);
    return rows.filter((project) => !needsCheckSet.has(project) || allowedCheckedSet.has(project));
  }

  async function assertProjectReadAllowed(
    req: Request,
    res: Response,
    project: { id: string; companyId: string; ownerTeamId?: string | null },
  ) {
    const verified = verifiedReadableProjectByRequest.get(req);
    if (verified && verified.id === project.id && verified.companyId === project.companyId) {
      return true;
    }
    const decision = await access.decide({
      actor: req.actor,
      action: "project:read",
      resource: { type: "project", companyId: project.companyId, projectId: project.id },
    });
    if (decision.allowed) return true;
    res.status(404).json({ error: "Project not found" });
    return false;
  }

  function assertAgentCanMutateProjects(req: Request, companyId: string) {
    return assertStandardTrustAgent(
      db,
      req,
      companyId,
      "Low-trust agents cannot create, modify, or delete projects",
    );
  }

  async function assertProjectWorkspaceWriteAllowed(req: Request, res: Response, project: { id: string; companyId: string }) {
    const assigneeAgentId = req.actor.type === "agent" ? req.actor.agentId ?? null : null;
    const decision = await access.decide({ actor: req.actor, action: "project:write_workspace",
      resource: { type: "issue", companyId: project.companyId, projectId: project.id, assigneeAgentId },
      scope: { projectId: project.id, assigneeAgentId } });
    if (decision.allowed) return true;
    res.status(403).json({ error: decision.explanation });
    return false;
  }

  async function canUserManageProjectPrivacy(
    userId: string,
    project: {
      companyId: string;
      privacyOwnerUserId?: string | null;
      personalOwnerUserId?: string | null;
      ownerTeamId?: string | null;
    },
    options?: { ignoreInstanceAdmin?: boolean; source?: string },
  ): Promise<boolean> {
    if (userId === project.privacyOwnerUserId || userId === project.personalOwnerUserId) return true;
    const instanceAdmin =
      options?.source !== "cloud_tenant" &&
      !options?.ignoreInstanceAdmin &&
      (await db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
        .limit(1)
        .then((rows) => rows.length > 0));
    if (instanceAdmin) return true;
    const membership = await db
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, project.companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .limit(1);
    if (["owner", "admin"].includes(membership[0]?.role ?? "")) return true;
    if (project.ownerTeamId) {
      const teamLead = await db
        .select({ id: teamMembers.id })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, project.companyId),
            eq(teamMembers.teamId, project.ownerTeamId),
            eq(teamMembers.subjectType, "user"),
            eq(teamMembers.subjectId, userId),
            eq(teamMembers.role, "lead"),
          ),
        )
        .limit(1);
      if (teamLead.length > 0) return true;
    }
    return false;
  }

  async function assertCanManageProjectPrivacy(
    req: Request,
    res: Response,
    project: {
      companyId: string;
      privacyOwnerUserId?: string | null;
      personalOwnerUserId?: string | null;
      ownerTeamId?: string | null;
    },
    options?: { allowSubordinateAgentDelegation?: boolean },
  ) {
    const actor = req.actor;
    if (actor.type === "board" && actor.userId) {
      if (actor.source === "local_implicit" || actor.isInstanceAdmin) return true;
      if (
        await canUserManageProjectPrivacy(actor.userId, project, {
          ignoreInstanceAdmin: actor.ignoreInstanceAdmin || actor.isInstanceAdmin === false,
          source: actor.source,
        })
      ) {
        return true;
      }
    } else if (options?.allowSubordinateAgentDelegation && actor.type === "agent" && actor.agentId) {
      const responsibleUserIds = resolveActorResponsibleUserIds(actor);
      if (responsibleUserIds.length > 0) {
        const checks = await Promise.all(
          responsibleUserIds.map((userId) =>
            canUserManageProjectPrivacy(userId, project, {
              ignoreInstanceAdmin: actor.ignoreInstanceAdmin,
            }),
          ),
        );
        if (checks.every(Boolean)) return true;
      }
    }
    res.status(403).json({ error: "Only the project privacy owner, team lead, or an administrator can change project access" });
    return false;
  }

  async function addActorAsPrivateProjectPrincipal(req: Request, project: { id: string; companyId: string; privacyOwnerUserId?: string | null; personalOwnerUserId?: string | null }, dbOrTx: Db = db) {
    const ownerUserId = project.privacyOwnerUserId ?? project.personalOwnerUserId;
    if (ownerUserId) await ensureProjectAccessMember(dbOrTx, {
      companyId: project.companyId, projectId: project.id, subjectType: "user", subjectId: ownerUserId,
    });
    if (req.actor.type === "board" && req.actor.userId) {
      await ensureProjectAccessMember(dbOrTx, {
        companyId: project.companyId,
        projectId: project.id,
        subjectType: "user",
        subjectId: req.actor.userId,
      });
      return;
    }
    if (req.actor.type === "agent" && req.actor.agentId) {
      if (req.actor.onBehalfOfUserId) {
        await ensureProjectAccessMember(dbOrTx, {
          companyId: project.companyId,
          projectId: project.id,
          subjectType: "user",
          subjectId: req.actor.onBehalfOfUserId,
        });
      }
      await ensureProjectAccessMember(dbOrTx, {
        companyId: project.companyId,
        projectId: project.id,
        subjectType: "agent",
        subjectId: req.actor.agentId,
      });
    }
  }

  async function enrichProjectAccessMembers(rows: Array<typeof projectAccessMembers.$inferSelect>) {
    const agentIds = rows.filter((row) => row.subjectType === "agent").map((row) => row.subjectId);
    const userIds = rows.filter((row) => row.subjectType === "user").map((row) => row.subjectId);
    const teamIds = rows.filter((row) => row.subjectType === "team").map((row) => row.subjectId);
    const [agentRows, userRows, teamRows] = await Promise.all([
      agentIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, agentIds)),
      userIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: authUsers.id, name: authUsers.name, email: authUsers.email, image: authUsers.image })
            .from(authUsers)
            .where(inArray(authUsers.id, userIds)),
      teamIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: teams.id, name: teams.name }).from(teams).where(inArray(teams.id, teamIds)),
    ]);
    const agentsById = new Map(agentRows.map((row) => [row.id, row]));
    const usersById = new Map(userRows.map((row) => [row.id, row]));
    const teamsById = new Map(teamRows.map((row) => [row.id, row]));
    return rows.map((row) => {
      const agent = row.subjectType === "agent" ? agentsById.get(row.subjectId) : null;
      const user = row.subjectType === "user" ? usersById.get(row.subjectId) : null;
      const team = row.subjectType === "team" ? teamsById.get(row.subjectId) : null;
      return {
        ...row,
        subjectDisplayName: agent?.name ?? user?.name ?? user?.email ?? team?.name ?? null,
        subjectAvatarUrl: user?.image ?? null,
      };
    });
  }

  async function assertRuntimeManageAllowed(req: Request, res: Response, companyId: string) {
    const decision = await access.decide({
      actor: req.actor,
      action: "runtime:manage",
      resource: { type: "company", companyId },
    });
    if (decision.allowed) return true;
    res.status(403).json({ error: "Runtime service control is outside this actor's authorization boundary" });
    return false;
  }

  async function filterProjectsForActor<T extends { id: string; companyId: string }>(req: Request, rows: T[]) {
    if (rows.length === 0) return [];
    const resources = rows.map((project) => ({
      type: "project" as const,
      companyId: project.companyId,
      projectId: project.id,
    }));
    const decisions = typeof access.decideReads === "function"
      ? await access.decideReads(req.actor, resources)
      : await Promise.all(
          resources.map((resource) =>
            access.decide({
              actor: req.actor,
              action: "project:read",
              resource,
            }),
          ),
        );
    return rows.filter((_, index) => decisions[index]?.allowed);
  }

  router.param("id", async (req, _res, next, rawId) => {
    try {
      if (
        req.method === "DELETE" && req.route?.path === "/projects/:id" &&
        (req.query.deleteFiles === "true" || req.query.deleteFiles === "1")
      ) {
        assertBoard(req);
      }
        const timing = isProjectDetailGetRequest(req)
        ? createProjectReadTiming({ lookupKind: isUuidLike(rawId) ? "uuid" : "slug" })
        : undefined;
      if (timing) projectReadTimingByRequest.set(req, timing);
      req.params.id = await normalizeProjectReference(req, rawId, timing);
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get("/companies/:companyId/project-repositories", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const refresh = req.query.refresh === "true" || req.query.refresh === "1";
    if (refresh) {
      assertBoard(req);
    }
    const viewer = await repositoryViewer(req);
    res.json(
      refresh
        ? await toolAccessService(db).listProjectRepositories(companyId, viewer.userId, viewer.localTrusted, { refresh: true })
        : await toolAccessService(db).listProjectRepositories(companyId, viewer.userId, viewer.localTrusted),
    );
  });

  router.get("/companies/:companyId/project-git-authorizations", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!req.actor.userId) throw forbidden("A signed-in user is required");
    res.json(await projectGitAuthorizationService(db).options(companyId, req.actor.userId));
  });

  router.get("/projects/:id/git-authorization", async (req, res) => {
    assertBoard(req);
    const project = await loadAccessibleProjectRow(req, res, req.params.id as string);
    if (!project || !(await assertProjectReadAllowed(req, res, project))) return;
    if (!req.actor.userId) throw forbidden("A signed-in user is required");
    res.json(await projectGitAuthorizationService(db).read(project.companyId, project.id, req.actor.userId));
  });

  router.put("/projects/:id/git-authorization", validate(z.object({ grantId: z.string().uuid().nullable() }).strict()), async (req, res) => {
    assertBoard(req);
    const project = await loadAccessibleProjectRow(req, res, req.params.id as string);
    if (!project || !(await assertProjectReadAllowed(req, res, project)) || !(await assertProjectWorkspaceWriteAllowed(req, res, project))) return;
    if (!req.actor.userId) throw forbidden("A signed-in user is required");
    res.json(await projectGitAuthorizationService(db).set(project.companyId, project.id, req.actor.userId, req.body.grantId));
  });

  router.put("/projects/:id/repositories", validate(z.object({ repositoryIds: z.array(z.string().regex(/^\d+$/)), gitAuthorizationGrantId: z.string().uuid().optional(), defaultRepositoryId: z.string().regex(/^\d+$/).optional(), repositoryRefs: z.record(z.string().regex(/^\d+$/), z.string().trim().max(255)).optional() }).strict()), async (req, res) => {
    assertBoard(req);
    const defaultRepositoryId: string | undefined = req.body.defaultRepositoryId;
    const repositoryRefs: Record<string, string> | undefined = req.body.repositoryRefs;
    if (defaultRepositoryId && !req.body.repositoryIds.includes(defaultRepositoryId)) throw badRequest("defaultRepositoryId must be one of repositoryIds");
    if (repositoryRefs && Object.keys(repositoryRefs).some((id) => !req.body.repositoryIds.includes(id))) {
      throw badRequest("repositoryRefs keys must be included in repositoryIds");
    }
    const project = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Project not found");
    if (!project) return;
    if (!(await assertProjectReadAllowed(req, res, project))) return;
    if (!(await assertProjectWorkspaceWriteAllowed(req, res, project))) return;
    const repositories = await selectedRepositories(req, project.companyId, req.body.repositoryIds, project.workspaces);
    const result = await db.transaction(async tx => {
      const updated = await projectService(tx as unknown as Db).replaceRepositories(project.id, repositories, defaultRepositoryId, repositoryRefs);
      const publication = req.body.gitAuthorizationGrantId
        ? await projectGitAuthorizationService(tx as unknown as Db).setInTransaction(project.companyId, project.id,
          req.actor.userId!, req.body.gitAuthorizationGrantId) : null;
      return { updated, publication };
    });
    if (result.publication) publishActivity(result.publication);
    const updated = result.updated;
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: project.companyId, actorType: actor.actorType, actorId: actor.actorId,
      action: "project.repositories_updated", entityType: "project", entityId: project.id,
      details: { repositoryIds: repositories.map((repo) => repo.id), ...(defaultRepositoryId ? { defaultRepositoryId } : {}), ...(repositoryRefs ? { repositoryRefs } : {}) },
    });
    res.json(updated);
  });

  router.get("/companies/:companyId/projects", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const includeArchived = req.query.includeArchived === "true";
    const view = req.query.view === "summary" ? "summary" : "full";
    const timing = createProjectListTiming({ view });
    await timing.run(async () => {
      if (view === "summary") {
        const page = projectDiscoverySchema.extend({ limit: z.coerce.number().int().min(1).max(50).default(50) }).parse({
          limit: req.query.limit, cursor: req.query.cursor,
        });
        const [candidateIds, boardReadDecision] = await Promise.all([
          timing.time("candidates", () => access.projectDiscoveryCandidateIds(req.actor, companyId)),
          req.actor.type === "board"
            ? timing.time("decide", () =>
                access.decide({
                  actor: req.actor,
                  action: "project:read",
                  resource: { type: "company", companyId },
                }),
              )
            : Promise.resolve(null),
        ]);
        const visible: ProjectDiscoveryPage["projects"] = [];
        let cursor = page.cursor;
        while (visible.length <= page.limit) {
          const batch = (await timing.time("list", () =>
            svc.listSummaries(companyId, { limit: 51, cursor, includeArchived, candidateIds }),
          )) as Array<ProjectDiscoveryPage["projects"][number] & { visibility?: string }>;
          const batchWithCompany = batch.map((project) => ({ ...project, companyId }));
          const allowed = await timing.time("filter", () =>
            req.actor.type === "board"
              ? filterProjectsWithBoardDecision(req, companyId, batchWithCompany, boardReadDecision)
              : filterProjectsForActor(req, batchWithCompany),
          );
          visible.push(
            ...allowed.map(({ companyId: _companyId, visibility: _visibility, ...project }) => project),
          );
          if (batch.length < 51) break;
          cursor = batch.at(-1)!.id;
        }
        const selected = visible.slice(0, page.limit);
        timing.setAttributes({ "paperclip.project_list.count": selected.length });
        res.setHeader("Server-Timing", timing.header());
        res.json({ projects: selected, nextCursor: visible.length > page.limit ? selected.at(-1)!.id : null } satisfies ProjectDiscoveryPage);
        return;
      }
      if (req.actor.type === "board") {
        const [listedProjects, boardReadDecision] = await Promise.all([
          timing.time("list", () => svc.list(companyId, { includeArchived })),
          timing.time("decide", () =>
            access.decide({
              actor: req.actor,
              action: "project:read",
              resource: { type: "company", companyId },
            }),
          ),
        ]);
        const bypassesProjectPrivacy =
          boardReadDecision?.reason === "allow_local_board";
        if (boardReadDecision?.allowed) {
          const projectsNeedingPerProjectCheck = listedProjects.filter(
            (project) =>
              typeof project.id !== "string" ||
              typeof project.companyId !== "string" ||
              project.companyId !== companyId ||
              (!bypassesProjectPrivacy && project.visibility !== "open"),
          );
          if (projectsNeedingPerProjectCheck.length === 0) {
            timing.setAttributes({ "paperclip.project_list.count": listedProjects.length });
            res.setHeader("Server-Timing", timing.header());
            res.json(listedProjects);
            return;
          }
        }
        const filteredProjects = await timing.time("filter", () =>
          filterProjectsWithBoardDecision(req, companyId, listedProjects, boardReadDecision),
        );
        timing.setAttributes({ "paperclip.project_list.count": filteredProjects.length });
        res.setHeader("Server-Timing", timing.header());
        res.json(filteredProjects);
        return;
      }
      const [result, standardTrust] = await Promise.all([
        timing.time("list", () => svc.list(companyId, { includeArchived })),
        timing.time("trust", () => isStandardTrustRequest(db, req, companyId)),
      ]);
      const visible = await timing.time("filter", () => filterProjectsForActor(req, result));
      const payload = standardTrust
        ? visible
        : visible.map((project) => ({ ...project, goalId: null, goalIds: [], goals: [] }));
      timing.setAttributes({ "paperclip.project_list.count": payload.length });
      res.setHeader("Server-Timing", timing.header());
      res.json(payload);
    });
  });

  router.get("/projects/:id", async (req, res) => {
    const id = req.params.id as string;
    const timing =
      projectReadTimingByRequest.get(req) ??
      createProjectReadTiming({ lookupKind: isUuidLike(id) ? "uuid" : "slug" });
    const sendServerTiming = () => {
      if (!res.headersSent) {
        res.setHeader("Server-Timing", timing.header());
      }
    };
    const checkStandardTrust = (companyId: string) =>
      req.actor.type === "agent"
        ? timing.time("trust", () => isStandardTrustRequest(db, req, companyId))
        : Promise.resolve(true);

    const preloadedRow = resolvedProjectRowByRequest.get(req);
    const canHydrateRow = typeof svc.hydrateRow === "function";
    const canLoadRow = typeof svc.getRowById === "function";

    if (preloadedRow && preloadedRow.id === id && canHydrateRow) {
      const accessibleRow = await getAccessibleResource(req, res, preloadedRow, "Project not found");
      if (!accessibleRow) return;
      const [project, readAllowed, standardTrust] = await Promise.all([
        timing.time(
          "hydrate",
          () => svc.hydrateRow(accessibleRow, { observeSubphase: timing.subphase }),
          { "paperclip.project_read.preloaded_row": true, "paperclip.project_read.found": true },
        ),
        assertProjectReadAllowed(req, res, accessibleRow),
        checkStandardTrust(accessibleRow.companyId),
      ]);
      if (!readAllowed) return;
      sendServerTiming();
      res.json(
        standardTrust
          ? project
          : { ...project, goalId: null, goalIds: [], goals: [] },
      );
      return;
    }

    if (canLoadRow && canHydrateRow) {
      const row = isUuidLike(id)
        ? await timing.time("resolve", () => svc.getRowById(id), {
            "paperclip.project_read.preloaded_row": false,
          })
        : null;
      const accessibleRow = await getAccessibleResource(req, res, row, "Project not found");
      if (!accessibleRow) return;
      const alreadyVerified = verifiedReadableProjectByRequest.get(req);
      const checkReadAllowed = () =>
        alreadyVerified && alreadyVerified.id === accessibleRow.id && alreadyVerified.companyId === accessibleRow.companyId
          ? Promise.resolve(true)
          : timing.time("access", () => assertProjectReadAllowed(req, res, accessibleRow));
      const [project, readAllowed, standardTrust] = await Promise.all([
        timing.time(
          "hydrate",
          () => svc.hydrateRow(accessibleRow, { observeSubphase: timing.subphase }),
          { "paperclip.project_read.preloaded_row": false, "paperclip.project_read.found": true },
        ),
        checkReadAllowed(),
        checkStandardTrust(accessibleRow.companyId),
      ]);
      if (!readAllowed) return;
      sendServerTiming();
      res.json(
        standardTrust
          ? project
          : { ...project, goalId: null, goalIds: [], goals: [] },
      );
      return;
    }

    const project = await getAccessibleResource(
      req,
      res,
      timing.time("resolve", () => svc.getById(id)),
      "Project not found",
    );
    if (!project) return;
    const alreadyVerified = verifiedReadableProjectByRequest.get(req);
    const [readAllowed, standardTrust] = await Promise.all([
      alreadyVerified && alreadyVerified.id === project.id && alreadyVerified.companyId === project.companyId
        ? Promise.resolve(true)
        : timing.time("access", () => assertProjectReadAllowed(req, res, project)),
      checkStandardTrust(project.companyId),
    ]);
    if (!readAllowed) return;
    sendServerTiming();
    res.json(
      standardTrust
        ? project
        : { ...project, goalId: null, goalIds: [], goals: [] },
    );
  });

  router.get("/projects/:id/external-object-summary", async (req, res) => {
    const id = req.params.id as string;
    const project = await loadAccessibleProjectRow(req, res, id);
    if (!project) return;
    if (!(await assertProjectReadAllowed(req, res, project))) return;
    const summary = await externalObjectsSvc.getProjectSummary(project.id);
    res.json(summary);
  });

  async function getProjectChatAccess(req: Request, res: Response) {
    assertBoard(req);
    const userId = req.actor.userId;
    if (!userId) throw forbidden("User context required");
    const project = await loadAccessibleProjectRow(req, res, req.params.id as string);
    if (!project || !(await assertProjectReadAllowed(req, res, project))) return null;
    return { project, userId };
  }

  async function resolveProjectChat(req: Request, res: Response) {
    const chat = await getProjectChatAccess(req, res);
    if (!chat) return null;
    const resolved = await getConversationByAgentRefWithReadState(db, {
      companyId: chat.project.companyId,
      userId: chat.userId,
      agentRef: req.params.agentRef as string,
      readCondition: await issueReadSqlCondition(db, req.actor),
      projectId: chat.project.id,
    });
    if (resolved.status === "ambiguous") throw conflict("Agent reference is ambiguous");
    if (resolved.status === "not_found") throw notFound("Agent not found");
    if (resolved.conversation && !resolved.readable) throw notFound("Agent not found");
    return { ...chat, resolved };
  }

  router.get("/projects/:id/chats/:agentRef", async (req, res) => {
    const chat = await resolveProjectChat(req, res);
    if (chat) res.json(chat.resolved.conversation);
  });

  router.post("/projects/:id/chats/:agentRef", async (req, res) => {
    const chat = await resolveProjectChat(req, res);
    if (!chat) return;
    const { project, userId, resolved } = chat;
    const [agent] = await db.select({
      id: agents.id, companyId: agents.companyId, visibility: agents.visibility,
      privacyOwnerUserId: agents.privacyOwnerUserId, ownerTeamId: agents.ownerTeamId, createdByUserId: agents.createdByUserId,
    }).from(agents).where(and(eq(agents.id, resolved.agent.id), eq(agents.companyId, project.companyId)));
    if (!agent || !(await canActorReadPrivateAgent(db, req.actor, agent))) throw notFound("Agent not found");
    if (resolved.conversation) {
      res.json(resolved.conversation);
      return;
    }
    if (project.archivedAt) throw conflict("This project is archived. Restore it to continue the chat.");
    const issue = await issueService(db).create(project.companyId, {
      title: `Chat with ${resolved.agent.name}`, generateConversationTitle: true, assigneeAgentId: agent.id,
      conversationAgentId: agent.id, conversationUserId: userId, conversationProjectId: project.id, projectId: project.id,
      conversationState: "waiting", status: "in_review", createdByUserId: userId,
    });
    await logActivity(db, { companyId: project.companyId, actorType: "user", actorId: userId,
      action: "issue.conversation_opened", entityType: "issue", entityId: issue.id,
      details: { agentId: agent.id, conversationProjectId: project.id } });
    res.json((await withConversationReadState(db, project.companyId, userId, [issue]))[0]);
  });

  router.get("/projects/:id/chat-timeline", async (req, res) => {
    const chat = await getProjectChatAccess(req, res);
    if (!chat) return;
    const query = projectChatTimelineQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid project chat timeline filters");
    const cursor = query.data.cursor ? parseProjectChatCursor(query.data.cursor) : null;
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await listProjectChatTimeline(db, {
      companyId: chat.project.companyId, projectId: chat.project.id, actor: req.actor, cursor, limit: query.data.limit,
    }));
  });

  router.post("/projects/:id/chat-messages", validate(createProjectChatMessageSchema), async (req, res) => {
    const chat = await getProjectChatAccess(req, res);
    if (!chat) return;
    res.status(201).json(await postProjectChatMessage(db, {
      companyId: chat.project.companyId, projectId: chat.project.id, userId: chat.userId, ...req.body,
    }));
  });

  router.get("/projects/:id/chat-tasks", async (req, res) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("User context required");
    const userId = req.actor.userId;
    const id = req.params.id as string;
    const hasRawCursor = typeof req.query.cursor === "string" && req.query.cursor.length > 0;
    const hasRawSearch = typeof req.query.q === "string" && req.query.q.trim().length > 0;
    const timing = createProjectChatTasksTiming({
      hasCursor: hasRawCursor,
      hasSearch: hasRawSearch,
    });
    await timing.run(async () => {
      const project = await timing.time("access", async () => {
        const loaded = await loadAccessibleProjectRow(req, res, id);
        if (!loaded) return null;
        if (!(await assertProjectReadAllowed(req, res, loaded))) return null;
        return loaded;
      });
      if (!project) return;
      const query = z.object({
        companyId: z.string().uuid().optional(),
        cursor: z.string().max(1000).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
        q: z.string().max(200).optional(),
      }).strict().safeParse(req.query);
      if (!query.success) throw badRequest("Invalid project chat task filters");
      if (query.data.companyId && query.data.companyId !== project.companyId) {
        res.status(404).json({ error: "Project not found" });
        return;
      }
      const cursor = query.data.cursor ? parseProjectChatCursor(query.data.cursor) : null;
      const response = await listProjectChatTasks(db, {
        companyId: project.companyId,
        projectId: project.id,
        actor: req.actor,
        userId,
        cursor,
        limit: query.data.limit ?? 50,
        search: query.data.q ?? "",
        timing,
      });
      res.setHeader("Server-Timing", timing.header());
      res.json(response);
    });
  });

  router.get("/companies/:companyId/project-environments", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await projectEnvironmentOptions(db, companyId, {
      userId: req.actor.type === "board" ? req.actor.userId : req.actor.onBehalfOfUserId,
      agentId: req.actor.type === "agent" ? req.actor.agentId : null,
    }));
  });

  router.post("/companies/:companyId/projects", validate(createProjectSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    await assertAgentCanMutateProjects(req, companyId);
    type CreateProjectPayload = Parameters<typeof svc.create>[1] & {
      workspace?: Parameters<typeof svc.createWorkspace>[1];
      repositoryIds?: string[];
      environmentId?: string;
      expectedStorageProviderPluginId?: string | null;
    };

    const { workspace, repositoryIds, defaultRepositoryId, repositoryRefs, repositoryUrls, idempotencyKey, environmentId, expectedStorageProviderPluginId, gitAuthorizationGrantId, context, ...projectData } = req.body as CreateProjectPayload & { idempotencyKey?: string; defaultRepositoryId?: string; repositoryRefs?: Record<string, string>; repositoryUrls?: string[]; gitAuthorizationGrantId?: string; context?: ProjectContextInput };
    if (gitAuthorizationGrantId) {
      assertBoard(req);
      if (!req.actor.userId) throw forbidden("A signed-in user must authorize project GitHub access");
    }
    const receiptOnly = req.get("X-Paperclip-Receipt-Only") === "true";
    if (receiptOnly && !idempotencyKey) throw unprocessable("Project receipt recovery requires an idempotency key");
    projectData.privacyOwnerUserId = req.actor.type === "board" ? req.actor.userId ?? null : req.actor.type === "agent" ? req.actor.onBehalfOfUserId ?? null : null;
    const runContext = req.actor.type === "agent" && req.actor.source === "agent_jwt" && req.actor.runId
      ? await projectToolContext(db, req.actor, true) : null;
    await assertProjectDecisionOwner(req, companyId, projectData.decisionOwnerUserId);
    if (req.actor.type === "agent") {
      if (projectData.env !== undefined) {
        throw forbidden("Agents cannot configure project environment variables");
      }
      if (projectData.executionWorkspacePolicy?.authorizationPolicy !== undefined) {
        throw forbidden("Agents cannot configure project workspace authorization policies");
      }
    }
    assertNoAgentHostWorkspaceCommandMutation(
      req,
      [
        ...collectProjectExecutionWorkspaceCommandPaths(projectData.executionWorkspacePolicy),
        ...collectProjectWorkspaceCommandPaths(workspace, "workspace"),
      ],
    );
    await assertNoManagedSandboxWorkspacePath(workspace);
    if (projectData.env !== undefined) {
      projectData.env = await secretsSvc.normalizeEnvBindingsForPersistence(
        companyId,
        projectData.env,
        { strictMode: strictSecretsMode, fieldPath: "env", actor: req.actor },
      );
    }
    const configurationWarnings = projectData.env !== undefined
      ? protectedEnvironmentKeyWarnings(await listProtectedEnvironmentKeyHolders(db), projectData.env, "env") : [];
    if (workspace && (repositoryIds || repositoryUrls)) throw unprocessable("Use either workspace or repositoryIds/repositoryUrls when creating a project");
    const urlRepositories = (repositoryUrls ?? []).map(normalizeProjectRepositoryUrl);
    const repositories = repositoryIds ? await selectedRepositories(req, companyId, repositoryIds) : null;
    const actor = getActorInfo(req);
    const fingerprint = createHash("sha256").update(JSON.stringify({ projectData, workspace, repositoryIds, ...(defaultRepositoryId ? { defaultRepositoryId } : {}), ...(repositoryRefs ? { repositoryRefs } : {}), repositoryUrls, environmentId, expectedStorageProviderPluginId, ...(gitAuthorizationGrantId ? { gitAuthorizationGrantId } : {}), ...(context ? { context } : {}) })).digest("hex");
    const receiptKey = idempotencyKey ? `project:${companyId}:${actor.actorId}:${runContext?.issue.id ?? "board"}:${idempotencyKey}` : null;
    const result = await db.transaction(async (tx) => {
      if (receiptKey) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${receiptKey}, 0))`);
      }
      const museActor = runContext && req.actor.type === "agent" && req.actor.authorizingUserId ? req.actor : null;
      if (museActor) {
        const { companyId: actorCompanyId, agentId, runId, authorizingUserId } = museActor;
        if (!actorCompanyId || !agentId || !runId) throw forbidden("Muse native tool authority is unavailable");
        // The receipt lock can wait too. Keep current authority behind every
        // admission wait and ahead of both receipt replay and project creation.
        await withExternalExecutionAdmission(tx, actorCompanyId, agentId, runId, async () => {
          const current = await projectToolContext(tx as unknown as Db, museActor, true, "Project", { includeExecutionInput: true });
          try {
            const execution = parseNativeExecutionInput(current.run.runnerProfileJson?.nativeExecutionInput);
            const broker = museExternalAgents(db);
            if (current.run.runtimeMode !== "native" || execution.schema !== "paperclip.native-execution-input.v8"
              || execution.binding.companyId !== actorCompanyId || execution.binding.agentId !== agentId
              || execution.binding.runId !== runId || execution.binding.issueId !== current.issue.id
              || await broker.authorizingUserIdForBinding(execution.provider.binding, { database: tx as unknown as Db }) !== authorizingUserId) {
              throw new Error("Muse internal tool authority mismatch");
            }
            await broker.assertRunAuthority(execution, tx as unknown as Db);
          } catch {
            throw forbidden("Muse native tool authority is unavailable");
          }
        });
      }
      if (receiptOnly && runContext && !museActor) await projectToolContext(tx as unknown as Db, req.actor, true);
      if (receiptKey) {
        const [prior] = await tx.select().from(activityLog).where(and(
          eq(activityLog.companyId, companyId), eq(activityLog.action, "project.created"),
          sql`${activityLog.details}->>'idempotencyKey' = ${receiptKey}`,
        )).limit(1);
        if (prior) {
          if (prior.details?.fingerprint !== fingerprint) throw conflict("Project idempotency key was used with different inputs");
          const project = await projectService(tx as unknown as Db).getById(prior.entityId);
          if (!project) throw conflict("Previously created project is no longer available");
          return { project, publication: null, gitPublication: null, contextActivityPublications: [] as ActivityPublication[], duplicate: true };
        }
      }
      if (receiptOnly) return null;
      if (runContext && !museActor) await projectToolContext(tx as unknown as Db, req.actor, true);
      const service = projectService(tx as unknown as Db);
      const environment = {
        environmentId,
        expectedStorageProviderPluginId,
        userId: req.actor.type === "board" ? req.actor.userId : req.actor.onBehalfOfUserId,
        agentId: req.actor.type === "agent" ? req.actor.agentId : null,
        actor: req.actor,
      };
      const project = repositories && repositories.length > 0
        ? await service.createWithRepositories(companyId, projectData, repositories, environment, { defaultRepositoryId, repositoryRefs })
        : await service.create(companyId, projectData, environment);
      if (project.visibility === "private" && (!project.ownerTeamId || req.actor.type === "agent")) {
        await addActorAsPrivateProjectPrincipal(req, project, tx as unknown as Db);
      }
      const attachedUrls = new Set((repositories ?? []).map(repo => repo.url.toLowerCase()));
      const registeredUrls: typeof urlRepositories = [];
      for (const repo of urlRepositories) {
        if (attachedUrls.has(repo.url.toLowerCase())) continue;
        attachedUrls.add(repo.url.toLowerCase());
        await service.createWorkspace(project.id, { name: repo.fullName, repoUrl: repo.url });
        registeredUrls.push(repo);
      }
      const createdWorkspace = workspace ? await service.createWorkspace(project.id, workspace) : null;
      if (workspace && !createdWorkspace) throw unprocessable("Invalid project workspace payload");
      if (project.env) await secretsSvc.syncEnvBindingsForTarget?.(
        companyId, { targetType: "project", targetId: project.id }, project.env, { db: tx },
      );
      const gitPublication = gitAuthorizationGrantId ? await projectGitAuthorizationService(tx as unknown as Db)
        .setInTransaction(companyId, project.id, req.actor.userId!, gitAuthorizationGrantId) : null;
      const contextActivityPublications: ActivityPublication[] = [];
      const contextSummary = context
        ? await attachProjectContextInTransaction(tx as unknown as Db, {
            companyId,
            projectId: project.id,
            actor: req.actor,
            createdByUserId: actor.actorType === "user" ? actor.actorId : req.actor.onBehalfOfUserId ?? null,
            createdByAgentId: actor.agentId ?? null,
            actorInfo: actor,
            postCommitActivityPublications: contextActivityPublications,
            context,
          })
        : null;
      const hydrated =
        registeredUrls.length > 0 || createdWorkspace !== null || Boolean(gitAuthorizationGrantId)
          ? await service.getById(project.id)
          : project;
      const activity = await persistActivity(tx as unknown as Db, {
        companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
        runId: actor.runId, issueId: runContext?.issue.id,
        action: "project.created", entityType: "project", entityId: project.id,
        details: {
          name: project.name, description: project.description, icon: project.icon,
          sourceIssueId: runContext?.issue.id ?? null,
          repositories: [...(repositories ?? []).map(repo => ({ id: repo.id, name: repo.fullName, url: repo.url })), ...registeredUrls.map(repo => ({ id: repo.url, name: repo.fullName, url: repo.url })),
            ...(createdWorkspace?.repoUrl ? [{ id: createdWorkspace.id, name: createdWorkspace.name, url: createdWorkspace.repoUrl }] : []),
          ],
          workspaceId: createdWorkspace?.id ?? null,
          envKeys: project.env ? Object.keys(project.env).sort() : [],
          ...(contextSummary ? { context: contextSummary } : {}),
          ...(receiptKey ? { idempotencyKey: receiptKey, fingerprint } : {}),
        },
      });
      return { project: hydrated ?? project, publication: activity.publication, gitPublication, contextActivityPublications, duplicate: false };
    });
    if (!result) { res.status(204).end(); return; }
    if (result.publication) publishActivity(result.publication);
    if (result.gitPublication) publishActivity(result.gitPublication);
    for (const publication of result.contextActivityPublications ?? []) {
      publishActivity(publication);
    }
    if (result.duplicate) { res.status(200).json(result.project); return; }
    const telemetryClient = getTelemetryClient();
    if (telemetryClient) {
      trackProjectCreated(telemetryClient);
    }
    res.status(result.duplicate ? 200 : 201).json({ ...result.project, ...(configurationWarnings.length ? { configurationWarnings } : {}) });
  });

  router.patch("/projects/:id", validate(updateProjectSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    await assertAgentCanMutateProjects(req, existing.companyId);
    const requestedStatus = req.body.status;
    if (existing.status === "deleting" && requestedStatus !== undefined) {
      assertBoard(req);
      if (!(await assertProjectWorkspaceWriteAllowed(req, res, existing))) return;
      if (Object.keys(req.body).length !== 1) {
        throw conflict("Change the project status separately to reopen it after interrupted deletion.");
      }
      // A recovery must leave the fenced state before releasing its claim.
      if (requestedStatus === "deleting") {
        throw conflict("Choose a non-deleting status to reopen the project.");
      }
      await resolveProjectDeletion(req, res, existing, false, requestedStatus);
      return;
    }
    const body = { ...req.body };
    if (
      body.visibility !== undefined ||
      (body.ownerTeamId !== undefined && body.ownerTeamId !== (existing.ownerTeamId ?? null))
    ) {
      if (!(await assertCanManageProjectPrivacy(req, res, existing))) return;
    }
    if (body.visibility === "private") await addActorAsPrivateProjectPrincipal(req, existing);
    if (req.actor.type === "agent") {
      if (body.env !== undefined) {
        throw forbidden("Agents cannot configure project environment variables");
      }
      if (body.executionWorkspacePolicy !== undefined) {
        const nextPolicy =
          body.executionWorkspacePolicy && typeof body.executionWorkspacePolicy === "object" && !Array.isArray(body.executionWorkspacePolicy)
            ? (body.executionWorkspacePolicy as unknown as Record<string, unknown>)
            : null;
        const existingPolicy =
          existing.executionWorkspacePolicy && typeof existing.executionWorkspacePolicy === "object" && !Array.isArray(existing.executionWorkspacePolicy)
            ? (existing.executionWorkspacePolicy as unknown as Record<string, unknown>)
            : null;
        const nextAuth = nextPolicy?.authorizationPolicy;
        const existingAuth = existingPolicy?.authorizationPolicy;
        const mutatesAuthPolicy = nextAuth !== undefined
          ? !isDeepStrictEqual(nextAuth, existingAuth)
          : existingAuth !== undefined && existingAuth !== null;
        if (mutatesAuthPolicy) {
          throw forbidden("Agents cannot configure project workspace authorization policies");
        }
      }
    }
    assertNoAgentHostWorkspaceCommandMutation(
      req,
      collectProjectExecutionWorkspaceCommandPaths(body.executionWorkspacePolicy),
    );
    await assertProjectDecisionOwner(req, existing.companyId, body.decisionOwnerUserId, existing.decisionOwnerUserId ?? null);
    if (typeof body.archivedAt === "string") {
      body.archivedAt = new Date(body.archivedAt);
    }
    if (body.env !== undefined) {
      body.env = await secretsSvc.normalizeEnvBindingsForPersistence(existing.companyId, body.env, {
        strictMode: strictSecretsMode,
        fieldPath: "env",
        actor: req.actor,
      });
    }
    const configurationWarnings = body.env !== undefined
      ? protectedEnvironmentKeyWarnings(await listProtectedEnvironmentKeyHolders(db), body.env, "env") : [];
    const ownerTeamChanged =
      body.ownerTeamId !== undefined && body.ownerTeamId !== (existing.ownerTeamId ?? null);
    const nextVisibility = body.visibility ?? existing.visibility;
    const becomingOpen = existing.visibility === "private" && nextVisibility === "open";
    const settingOwnerTeamOnPrivateProject =
      ownerTeamChanged && nextVisibility === "private" && typeof body.ownerTeamId === "string" && body.ownerTeamId.length > 0;
    const updateOpts =
      req.actor.type === "agent" || ownerTeamChanged
        ? {
            ...(req.actor.type === "agent" ? { preserveAuthorizationPolicy: true } : {}),
            ...(ownerTeamChanged ? { actor: req.actor } : {}),
          }
        : undefined;
    const actor = getActorInfo(req);
    const needsTransaction = body.env !== undefined || becomingOpen || settingOwnerTeamOnPrivateProject;
    const project = !needsTransaction
      ? (updateOpts ? await svc.update(id, body, updateOpts) : await svc.update(id, body))
      : await db.transaction(async (tx) => {
        if (settingOwnerTeamOnPrivateProject) {
          // Lock the team row FOR UPDATE before mutating the project or checking
          // team membership (lock order: agents -> teams -> projects -> issues)
          // so concurrent addTeamMember / trust-preset changes serialize cleanly.
          await tx
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.companyId, existing.companyId), eq(teams.id, body.ownerTeamId as string)))
            .for("update");
        }
        const updated = updateOpts
          ? await projectService(tx as unknown as Db).update(id, body, updateOpts)
          : await projectService(tx as unknown as Db).update(id, body);
        if (updated && body.env !== undefined) await secretsSvc.syncEnvBindingsForTarget?.(
          updated.companyId, { targetType: "project", targetId: updated.id }, updated.env, { db: tx },
        );
        if (updated && becomingOpen) {
          // Opening a private project only exposes tasks whose own visibility is
          // open and that do not inherit a private ancestor task boundary.
          const openedIssues = await tx
            .select({ id: issues.id })
            .from(issues)
            .where(
              and(
                eq(issues.companyId, updated.companyId),
                eq(issues.projectId, updated.id),
                eq(issues.visibility, "open"),
                isNull(issues.privacyRootIssueId),
              ),
            );
          const affectedIssueIds = openedIssues.map((row) => row.id);
          if (affectedIssueIds.length > 0) {
            await autoUnassignLowTrustAssignees(
              tx,
              updated.companyId,
              affectedIssueIds,
              {
                actorType: actor.actorType,
                actorId: actor.actorId,
                agentId: actor.agentId,
                runId: actor.runId,
                agentApiKeyId: actor.agentApiKeyId,
                reason: "project_visibility_opened",
              },
            );
          }
        } else if (
          updated &&
          settingOwnerTeamOnPrivateProject &&
          (await teamContainsStandardTrustAgents(tx, updated.companyId, [body.ownerTeamId as string]))
        ) {
          const affectedIssueIds = await findPrivateSubtreeIssueIdsForProjects(
            tx,
            updated.companyId,
            [updated.id],
          );
          if (affectedIssueIds.length > 0) {
            await autoUnassignLowTrustAssignees(
              tx,
              updated.companyId,
              affectedIssueIds,
              {
                actorType: actor.actorType,
                actorId: actor.actorId,
                agentId: actor.agentId,
                runId: actor.runId,
                agentApiKeyId: actor.agentApiKeyId,
                reason: "project_owner_team_standard_agents",
              },
            );
          }
        }
        return updated;
      });
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.updated",
      entityType: "project",
      entityId: project.id,
      details: {
        changedKeys: Object.keys(req.body).sort(),
        envKeys:
          body.env && typeof body.env === "object" && !Array.isArray(body.env)
            ? Object.keys(body.env as Record<string, unknown>).sort()
            : undefined,
      },
    });

    res.json({ ...project, ...(configurationWarnings.length ? { configurationWarnings } : {}) });
  });

  router.get("/projects/:id/access-members", async (req, res) => {
    const id = req.params.id as string;
    const project = await loadAccessibleProjectRow(req, res, id);
    if (!project || !(await assertProjectReadAllowed(req, res, project))) return;
    const rows = await db
      .select()
      .from(projectAccessMembers)
      .where(and(eq(projectAccessMembers.companyId, project.companyId), eq(projectAccessMembers.projectId, project.id)));
    res.json(await enrichProjectAccessMembers(rows));
  });

  router.post("/projects/:id/access-members", validate(addProjectAccessMemberSchema), async (req, res) => {
    assertBoardOrAgent(req);
    const id = req.params.id as string;
    const project = await loadAccessibleProjectRow(req, res, id);
    if (!project || !(await assertProjectReadAllowed(req, res, project))) return;
    const subjectType = req.body.subjectType as "user" | "agent" | "team";
    const subjectId = req.body.subjectId as string;
    if (req.actor.type === "agent") {
      await assertAgentCanMutateProjects(req, project.companyId);
      if (subjectType !== "agent") {
        throw boardAccessRequired(req);
      }
      if (!(await isDirectSubordinateAgent(db, project.companyId, req.actor.agentId, subjectId))) {
        res.status(403).json({ error: "Agents can only add subordinate agents they manage to a private project" });
        return;
      }
    }
    if (!(await assertCanManageProjectPrivacy(req, res, project, { allowSubordinateAgentDelegation: req.actor.type === "agent" }))) return;
    const subjectExists = subjectType === "agent"
      ? await db.select({ id: agents.id }).from(agents)
          .where(and(eq(agents.id, subjectId), eq(agents.companyId, project.companyId)))
          .then((rows) => rows.length > 0)
      : subjectType === "team"
        ? await db.select({ id: teams.id }).from(teams)
            .where(and(eq(teams.id, subjectId), eq(teams.companyId, project.companyId), isNull(teams.archivedAt)))
            .then((rows) => rows.length > 0)
        : await db.select({ id: companyMemberships.id }).from(companyMemberships)
            .where(and(
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, subjectId),
              eq(companyMemberships.companyId, project.companyId),
              eq(companyMemberships.status, "active"),
            ))
            .then((rows) => rows.length > 0);
    if (!subjectExists) {
      res.status(422).json({ error: "Project access member must belong to this company" });
      return;
    }
    if (subjectType === "team") {
      await teamService(db).assertTeamGrantAllowed({
        companyId: project.companyId,
        teamId: subjectId,
        actor: req.actor,
        target: { resourceType: "project", resourceId: project.id },
      });
    }
    const actor = getActorInfo(req);
    await db.transaction(async (tx) => {
      if (subjectType === "team") {
        // Lock team row FOR UPDATE before inserting access member or checking
        // team membership (lock order: agents -> teams -> projects -> issues)
        // so concurrent addTeamMember / trust-preset changes serialize cleanly.
        await tx
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.companyId, project.companyId), eq(teams.id, subjectId)))
          .for("update");
      }
      await ensureProjectAccessMember(tx as unknown as Db, {
        companyId: project.companyId,
        projectId: project.id,
        subjectType,
        subjectId,
      });
      const addingStandardTrustToPrivateProject =
        project.visibility === "private" &&
        ((subjectType === "agent" && !(await isAgentPositivelyLowTrust(tx, project.companyId, subjectId))) ||
          (subjectType === "team" && (await teamContainsStandardTrustAgents(tx, project.companyId, [subjectId]))));
      if (addingStandardTrustToPrivateProject) {
        const affectedIssueIds = await findPrivateSubtreeIssueIdsForProjects(
          tx,
          project.companyId,
          [project.id],
        );
        if (affectedIssueIds.length > 0) {
          await autoUnassignLowTrustAssignees(
            tx,
            project.companyId,
            affectedIssueIds,
            {
              actorType: actor.actorType,
              actorId: actor.actorId,
              agentId: actor.agentId,
              runId: actor.runId,
              agentApiKeyId: actor.agentApiKeyId,
              reason:
                subjectType === "team"
                  ? "project_access_team_standard_agents"
                  : "project_access_member_added",
            },
          );
        }
      }
    });
    const rows = await db.select().from(projectAccessMembers).where(and(
      eq(projectAccessMembers.projectId, project.id),
      eq(projectAccessMembers.subjectType, subjectType),
      eq(projectAccessMembers.subjectId, subjectId),
    ));
    const [member] = await enrichProjectAccessMembers(rows);
    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.access_member_added",
      entityType: "project",
      entityId: project.id,
      details: { subjectType, subjectId },
    });
    res.status(201).json(member);
  });

  router.delete("/projects/:id/access-members/:memberId", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const project = await loadAccessibleProjectRow(req, res, id);
    if (!project || !(await assertProjectReadAllowed(req, res, project))) return;
    if (!(await assertCanManageProjectPrivacy(req, res, project))) return;
    const member = await db.select().from(projectAccessMembers).where(and(
      eq(projectAccessMembers.id, req.params.memberId as string),
      eq(projectAccessMembers.companyId, project.companyId),
      eq(projectAccessMembers.projectId, project.id),
    )).then((rows) => rows[0] ?? null);
    if (!member) {
      res.status(404).json({ error: "Project access member not found" });
      return;
    }
    if (member.subjectType === "user" && [project.personalOwnerUserId, project.privacyOwnerUserId].includes(member.subjectId)) {
      res.status(422).json({ error: "The project privacy owner cannot be removed" });
      return;
    }
    await db.delete(projectAccessMembers).where(eq(projectAccessMembers.id, member.id));
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.access_member_removed",
      entityType: "project",
      entityId: project.id,
      details: { subjectType: member.subjectType, subjectId: member.subjectId },
    });
    res.json(member);
  });

  router.get("/projects/:id/workspaces", async (req, res) => {
    const id = req.params.id as string;
    const existing = await loadAccessibleProjectRow(req, res, id);
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    const workspaces = await svc.listWorkspaces(existing.id);
    res.json(workspaces);
  });

  router.post("/projects/:id/workspaces", validate(createProjectWorkspaceSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    if (!(await assertProjectWorkspaceWriteAllowed(req, res, existing))) return;
    assertNoAgentHostWorkspaceCommandMutation(
      req,
      collectProjectWorkspaceCommandPaths(req.body),
    );
    await assertNoManagedSandboxWorkspacePath(req.body);
    const workspace = await svc.createWorkspace(id, req.body);
    if (!workspace) {
      res.status(422).json({ error: "Invalid project workspace payload" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.workspace_created",
      entityType: "project",
      entityId: id,
      details: {
        workspaceId: workspace.id,
        name: workspace.name,
        cwd: workspace.cwd,
        isPrimary: workspace.isPrimary,
      },
    });

    res.status(201).json(workspace);
  });

  router.patch(
    "/projects/:id/workspaces/:workspaceId",
    validate(updateProjectWorkspaceSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const workspaceId = req.params.workspaceId as string;
      const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
      if (!existing) return;
      if (!(await assertProjectReadAllowed(req, res, existing))) return;
    if (!(await assertProjectWorkspaceWriteAllowed(req, res, existing))) return;
      assertNoAgentHostWorkspaceCommandMutation(
        req,
        collectProjectWorkspaceCommandPaths(req.body),
      );
      await assertNoManagedSandboxWorkspacePath(req.body);
      const workspaceExists = (await svc.listWorkspaces(id)).some((workspace) => workspace.id === workspaceId);
      if (!workspaceExists) {
        res.status(404).json({ error: "Project workspace not found" });
        return;
      }
      const workspace = await svc.updateWorkspace(id, workspaceId, req.body);
      if (!workspace) {
        res.status(422).json({ error: "Invalid project workspace payload" });
        return;
      }

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: existing.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        action: "project.workspace_updated",
        entityType: "project",
        entityId: id,
        details: {
          workspaceId: workspace.id,
          changedKeys: Object.keys(req.body).sort(),
        },
      });

      res.json(workspace);
    },
  );

  async function handleProjectWorkspaceRuntimeCommand(req: Request, res: Response) {
    const id = req.params.id as string;
    const workspaceId = req.params.workspaceId as string;
    const action = String(req.params.action ?? "").trim().toLowerCase();
    if (action !== "start" && action !== "stop" && action !== "restart" && action !== "run") {
      res.status(404).json({ error: "Workspace command action not found" });
      return;
    }

    const project = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!project) return;
    if (!(await assertProjectReadAllowed(req, res, project))) return;

    const workspace = project.workspaces.find((entry) => entry.id === workspaceId) ?? null;
    if (!workspace) {
      res.status(404).json({ error: "Project workspace not found" });
      return;
    }
    if (!(await assertRuntimeManageAllowed(req, res, project.companyId))) return;

    await assertManagedSandboxAllowsHostWorkspaceCommand(instanceSettings, action);

    const isSharedWorkspace = Boolean(workspace.sharedWorkspaceKey);
    if (
      req.actor.type === "agent"
      && isSharedWorkspace
      && SHARED_WORKSPACE_STOP_AND_RESTART_ACTIONS.has(action)
    ) {
      throw forbidden("Missing permission to manage workspace runtime services");
    }

    await assertCanManageProjectWorkspaceRuntimeServices(db, req, {
      companyId: project.companyId,
      projectWorkspaceId: workspace.id,
    });
    if ((action === "start" || action === "restart") && project.status === "deleting") {
      throw conflict("Project is being deleted; workspace runtime services cannot start.", {
        code: "project_deleting",
        projectId: project.id,
      });
    }

    const workspaceCwd = workspace.cwd;
    if (!workspaceCwd) {
      res.status(422).json({ error: "Project workspace needs a local path before Paperclip can run workspace commands" });
      return;
    }

    const runtimeConfig = workspace.runtimeConfig?.workspaceRuntime ?? null;
    const target = req.body as { workspaceCommandId?: string | null; runtimeServiceId?: string | null; serviceIndex?: number | null };
    const configuredServices = runtimeConfig ? listConfiguredRuntimeServiceEntries({ workspaceRuntime: runtimeConfig }) : [];
    const workspaceCommand = runtimeConfig
      ? findWorkspaceCommandDefinition(runtimeConfig, target.workspaceCommandId ?? null)
      : null;
    if (target.workspaceCommandId && !workspaceCommand) {
      res.status(404).json({ error: "Workspace command not found for this project workspace" });
      return;
    }
    if (target.runtimeServiceId && !(workspace.runtimeServices ?? []).some((service) => service.id === target.runtimeServiceId)) {
      res.status(404).json({ error: "Runtime service not found for this project workspace" });
      return;
    }
    const matchedRuntimeService =
      workspaceCommand?.kind === "service" && !target.runtimeServiceId
        ? matchWorkspaceRuntimeServiceToCommand(workspaceCommand, workspace.runtimeServices ?? [])
        : null;
    const selectedRuntimeServiceId = target.runtimeServiceId ?? matchedRuntimeService?.id ?? null;
    const selectedServiceIndex =
      workspaceCommand?.kind === "service"
        ? workspaceCommand.serviceIndex
        : target.serviceIndex ?? null;
    if (
      selectedServiceIndex !== undefined
      && selectedServiceIndex !== null
      && (selectedServiceIndex < 0 || selectedServiceIndex >= configuredServices.length)
    ) {
      res.status(422).json({ error: "Selected runtime service is not defined in this project workspace runtime config" });
      return;
    }
    if (workspaceCommand?.kind === "job" && action !== "run") {
      res.status(422).json({ error: `Workspace job "${workspaceCommand.name}" can only be run` });
      return;
    }
    if (workspaceCommand?.kind === "service" && action === "run") {
      res.status(422).json({ error: `Workspace service "${workspaceCommand.name}" should be started or restarted, not run` });
      return;
    }
    if (action === "run" && !workspaceCommand) {
      res.status(422).json({ error: "Select a workspace job to run" });
      return;
    }
    if ((action === "start" || action === "restart") && !runtimeConfig) {
      res.status(422).json({ error: "Project workspace has no workspace command configuration" });
      return;
    }

    const actor = getActorInfo(req);
    const recorder = workspaceOperations.createRecorder({ companyId: project.companyId });
    let runtimeServiceCount = workspace.runtimeServices?.length ?? 0;
    let stdout = "";
    let stderr = "";

    const operation = await recorder.recordOperation({
      phase: action === "stop" ? "workspace_teardown" : "workspace_provision",
      command: workspaceCommand?.command ?? `workspace command ${action}`,
      cwd: workspace.cwd,
      metadata: {
        action,
        projectId: project.id,
        projectWorkspaceId: workspace.id,
        workspaceCommandId: workspaceCommand?.id ?? target.workspaceCommandId ?? null,
        workspaceCommandKind: workspaceCommand?.kind ?? null,
        workspaceCommandName: workspaceCommand?.name ?? null,
        runtimeServiceId: selectedRuntimeServiceId,
        serviceIndex: selectedServiceIndex,
      },
      run: async () => {
        if (action === "run") {
          if (!workspaceCommand || workspaceCommand.kind !== "job") {
            throw new Error("Workspace job selection is required");
          }
          return await runWorkspaceJobForControl({
            actor: {
              id: actor.agentId ?? null,
              name: actor.actorType === "user" ? "User" : "Agent",
              companyId: project.companyId,
            },
            issue: null,
            workspace: {
              baseCwd: workspaceCwd,
              source: "project_primary",
              projectId: project.id,
              workspaceId: workspace.id,
              repoUrl: workspace.repoUrl,
              repoRef: workspace.repoRef,
              strategy: "project_primary",
              cwd: workspaceCwd,
              branchName: workspace.defaultRef ?? workspace.repoRef ?? null,
              worktreePath: null,
              warnings: [],
              created: false,
              branchCreatedByRuntime: false,
            },
            command: workspaceCommand.rawConfig,
            adapterEnv: {},
            recorder,
            metadata: {
              action,
              projectId: project.id,
              projectWorkspaceId: workspace.id,
              workspaceCommandId: workspaceCommand.id,
            },
          }).then((nestedOperation) => ({
            status: "succeeded" as const,
            exitCode: 0,
            metadata: {
              nestedOperationId: nestedOperation?.id ?? null,
              runtimeServiceCount,
            },
          }));
        }

        const onLog = async (stream: "stdout" | "stderr", chunk: string) => {
          if (stream === "stdout") stdout = appendWithCap(stdout, chunk, WORKSPACE_CONTROL_OUTPUT_MAX_CHARS);
          else stderr = appendWithCap(stderr, chunk, WORKSPACE_CONTROL_OUTPUT_MAX_CHARS);
        };

        if (action === "stop" || action === "restart") {
          await stopRuntimeServicesForProjectWorkspace({
            db,
            projectWorkspaceId: workspace.id,
            runtimeServiceId: selectedRuntimeServiceId,
          });
        }

        if (action === "start" || action === "restart") {
          const startedServices = await startRuntimeServicesForWorkspaceControl({
            db,
            actor: {
              id: actor.agentId ?? null,
              name: actor.actorType === "user" ? "User" : "Agent",
              companyId: project.companyId,
            },
            issue: null,
            workspace: {
              baseCwd: workspaceCwd,
              source: "project_primary",
              projectId: project.id,
              workspaceId: workspace.id,
              repoUrl: workspace.repoUrl,
              repoRef: workspace.repoRef,
              strategy: "project_primary",
              cwd: workspaceCwd,
              branchName: workspace.defaultRef ?? workspace.repoRef ?? null,
              worktreePath: null,
              warnings: [],
              created: false,
              branchCreatedByRuntime: false,
            },
            config: { workspaceRuntime: runtimeConfig },
            adapterEnv: {},
            onLog,
            serviceIndex: selectedServiceIndex,
            runtimeServiceId: selectedRuntimeServiceId,
          });
          runtimeServiceCount = startedServices.length;
        } else {
          runtimeServiceCount = selectedRuntimeServiceId ? Math.max(0, (workspace.runtimeServices?.length ?? 1) - 1) : 0;
        }

        const currentDesiredState: WorkspaceRuntimeDesiredState =
          workspace.runtimeConfig?.desiredState
          ?? ((workspace.runtimeServices ?? []).some((service) =>
            service.status === "provisioning" || service.status === "starting" || service.status === "running"
          )
            ? "running"
            : "stopped");
        const nextRuntimeState: {
          desiredState: WorkspaceRuntimeDesiredState;
          serviceStates: WorkspaceRuntimeServiceStateMap | null | undefined;
        } = selectedRuntimeServiceId && (selectedServiceIndex === undefined || selectedServiceIndex === null)
          ? {
              desiredState: currentDesiredState,
              serviceStates: workspace.runtimeConfig?.serviceStates ?? null,
            }
          : buildWorkspaceRuntimeDesiredStatePatch({
              config: { workspaceRuntime: runtimeConfig },
              currentDesiredState,
              currentServiceStates: workspace.runtimeConfig?.serviceStates ?? null,
              action,
              serviceIndex: selectedServiceIndex,
            });
        await svc.updateWorkspace(project.id, workspace.id, {
          runtimeConfig: {
            desiredState: nextRuntimeState.desiredState,
            serviceStates: nextRuntimeState.serviceStates,
          },
        });

        return {
          status: "succeeded",
          stdout,
          stderr,
          system:
            action === "stop"
              ? "Stopped project workspace runtime services.\nThis does not pause issue work or held wake scheduling."
              : action === "restart"
                ? "Restarted project workspace runtime services.\nThis does not pause issue work or held wake scheduling."
                : "Started project workspace runtime services.\n",
          metadata: {
            runtimeServiceCount,
            workspaceCommandId: workspaceCommand?.id ?? target.workspaceCommandId ?? null,
            runtimeServiceId: selectedRuntimeServiceId,
            serviceIndex: selectedServiceIndex,
          },
        };
      },
    });

    const updatedWorkspace = (await svc.listWorkspaces(project.id)).find((entry) => entry.id === workspace.id) ?? workspace;

    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: `project.workspace_runtime_${action}`,
      entityType: "project",
      entityId: project.id,
      details: {
        projectWorkspaceId: workspace.id,
        runtimeServiceCount,
        workspaceCommandId: workspaceCommand?.id ?? target.workspaceCommandId ?? null,
        workspaceCommandKind: workspaceCommand?.kind ?? null,
        workspaceCommandName: workspaceCommand?.name ?? null,
        runtimeServiceId: selectedRuntimeServiceId,
        serviceIndex: selectedServiceIndex,
      },
    });

    res.json({
      workspace: updatedWorkspace,
      operation,
    });
  }

  router.post("/projects/:id/workspaces/:workspaceId/runtime-services/:action", validate(workspaceRuntimeControlTargetSchema), handleProjectWorkspaceRuntimeCommand);
  router.post("/projects/:id/workspaces/:workspaceId/runtime-commands/:action", validate(workspaceRuntimeControlTargetSchema), handleProjectWorkspaceRuntimeCommand);

  router.delete("/projects/:id/workspaces/:workspaceId", async (req, res) => {
    const id = req.params.id as string;
    const workspaceId = req.params.workspaceId as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    if (!(await assertProjectWorkspaceWriteAllowed(req, res, existing))) return;
    await requireDeletionApproval(db, req.actor, async () => {
      const workspace = (await svc.listWorkspaces(id)).find((candidate) => candidate.id === workspaceId);
      return workspace ? { companyId: existing.companyId, kind: "project workspace", id: workspace.id, name: workspace.name } : null;
    });
    const workspace = await svc.removeWorkspace(id, workspaceId);
    if (!workspace) {
      res.status(404).json({ error: "Project workspace not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.workspace_deleted",
      entityType: "project",
      entityId: id,
      details: {
        workspaceId: workspace.id,
        name: workspace.name,
      },
    });

    res.json(workspace);
  });

  async function handleProjectContextMultipartUpload(
    req: Request,
    res: Response,
    companyId: string,
    namespace: string,
  ) {
    if (!storage) {
      res.status(503).json({ error: "File storage is not configured" });
      return null;
    }
    let spoolLease: RecordUploadSpoolLease;
    try {
      spoolLease = attachmentUploadSpoolLimiter.acquire(
        companyId,
        req.header("x-paperclip-spool-lease"),
      );
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) {
        res.setHeader("Retry-After", "5");
        res.status(429).json({ error: err.message, code: "upload_spool_busy" });
        return null;
      }
      throw err;
    }

    let tempDir: string | null = null;
    try {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-project-context-upload-"));
      const upload = multer({
        storage: createDiskSpoolMulterStorage(tempDir, spoolLease),
        limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 },
      });
      try {
        await new Promise<void>((resolve, reject) => {
          upload.single("file")(req, res, (err: unknown) => {
            if (err) reject(err);
            else resolve();
          });
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 429) {
          res.setHeader("Retry-After", "5");
          res.status(429).json({ error: err.message, code: "upload_spool_busy" });
          return null;
        }
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            res.status(422).json({
              error: `File is larger than the ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} limit`,
            });
            return null;
          }
          res.status(400).json({ error: err.message });
          return null;
        }
        throw err;
      }

      const file = (req as Request & { file?: SpooledUploadedFile }).file;
      if (!file) {
        res.status(400).json({ error: "Missing file field 'file'" });
        return null;
      }
      const contentType = normalizeUploadAttachmentContentType({
        contentType: file.mimetype,
        originalFilename: file.originalname,
        isAllowedContentType,
        inferCommonExtensions: true,
      });
      if (!isAllowedContentType(contentType)) {
        res.status(422).json({ error: `Unsupported file type: ${contentType || "unknown"}` });
        return null;
      }
      if (file.size <= 0) {
        res.status(422).json({ error: "File is empty" });
        return null;
      }

      const actor = getActorInfo(req);
      const stored = await storage.putFile({
        companyId,
        namespace,
        originalFilename: file.originalname || null,
        contentType,
        body: createReadStream(file.path),
        byteSize: file.size,
        sha256: file.sha256!,
        sourceFile: file.path,
      });

      const asset = await assetsSvc.create(companyId, {
        provider: stored.provider,
        objectKey: stored.objectKey,
        contentType: stored.contentType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        originalFilename: stored.originalFilename,
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : req.actor.onBehalfOfUserId ?? null,
      });

      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "asset.created",
        entityType: "asset",
        entityId: asset.id,
        details: {
          contentType: asset.contentType,
          byteSize: asset.byteSize,
        },
      });

      const relativePath =
        typeof (req.body as Record<string, unknown> | undefined)?.relativePath === "string"
          ? ((req.body as Record<string, unknown>).relativePath as string)
          : null;

      return { asset, relativePath };
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      spoolLease.release();
    }
  }

  router.post("/companies/:companyId/project-context/uploads", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    await assertAgentCanMutateProjects(req, companyId);
    const uploaded = await handleProjectContextMultipartUpload(req, res, companyId, "assets/projects/drafts");
    if (!uploaded) return;
    const { asset } = uploaded;
    res.status(201).json({
      assetId: asset.id,
      originalFilename: asset.originalFilename,
      contentType: asset.contentType,
      byteSize: asset.byteSize,
      sha256: asset.sha256,
      contentPath: `/api/assets/${asset.id}/content`,
    });
  });

  router.get("/projects/:id/context", async (req, res) => {
    const id = req.params.id as string;
    const existing = await loadAccessibleProjectRow(req, res, id);
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    const view = typeof req.query.view === "string" ? req.query.view : undefined;
    if (view !== undefined && view !== "paged") {
      res.status(400).json({ error: "view must be 'paged' when provided" });
      return;
    }
    if (view === "paged") {
      const limit =
        typeof req.query.limit === "string" && /^\d+$/.test(req.query.limit)
          ? Number.parseInt(req.query.limit, 10)
          : 50;
      const offset =
        typeof req.query.offset === "string" && /^\d+$/.test(req.query.offset)
          ? Number.parseInt(req.query.offset, 10)
          : 0;
      res.json(
        await listProjectContextPage(db, existing.companyId, existing.id, req.actor, {
          limit,
          offset,
        }),
      );
      return;
    }
    res.json(await listProjectContext(db, existing.companyId, existing.id, req.actor));
  });

  router.post("/projects/:id/context/files", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    await assertAgentCanMutateProjects(req, existing.companyId);

    const uploaded = await handleProjectContextMultipartUpload(
      req,
      res,
      existing.companyId,
      `assets/projects/${existing.id}`,
    );
    if (!uploaded) return;
    const { asset, relativePath } = uploaded;
    const actor = getActorInfo(req);
    await db.transaction(async (tx) => {
      await attachProjectContextInTransaction(tx as unknown as Db, {
        companyId: existing.companyId,
        projectId: existing.id,
        actor: req.actor,
        createdByUserId: actor.actorType === "user" ? actor.actorId : req.actor.onBehalfOfUserId ?? null,
        createdByAgentId: actor.agentId ?? null,
        context: {
          fileUploads: [{ assetId: asset.id, relativePath, title: asset.originalFilename }],
        },
      });
    });

    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.context_added",
      entityType: "project",
      entityId: existing.id,
      details: { kind: "file", assetId: asset.id },
    });

    const created = await getProjectContextFileByAssetId(db, existing.companyId, existing.id, asset.id);
    if (!created) {
      res.status(500).json({ error: "Failed to load uploaded project context file" });
      return;
    }
    res.status(201).json(created);
  });

  router.post("/projects/:id/context/links", validate(projectContextInputSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    await assertAgentCanMutateProjects(req, existing.companyId);

    const actor = getActorInfo(req);
    const contextActivityPublications: ActivityPublication[] = [];
    const summary = await db.transaction(async (tx) =>
      attachProjectContextInTransaction(tx as unknown as Db, {
        companyId: existing.companyId,
        projectId: existing.id,
        actor: req.actor,
        createdByUserId: actor.actorType === "user" ? actor.actorId : req.actor.onBehalfOfUserId ?? null,
        createdByAgentId: actor.agentId ?? null,
        actorInfo: actor,
        postCommitActivityPublications: contextActivityPublications,
        context: req.body as ProjectContextInput,
      }),
    );
    for (const publication of contextActivityPublications) {
      publishActivity(publication);
    }

    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.context_added",
      entityType: "project",
      entityId: existing.id,
      details: summary,
    });

    res.json(await listProjectContext(db, existing.companyId, existing.id, req.actor));
  });

  router.delete("/projects/:id/context/folders", async (req, res) => {
    const id = req.params.id as string;
    const rawFolder = typeof req.query.folder === "string" ? req.query.folder : "";
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    await assertAgentCanMutateProjects(req, existing.companyId);

    await requireDeletionApproval(db, req.actor, async () => rawFolder.trim()
      ? { companyId: existing.companyId, kind: "project folder", id: `${existing.id}/${rawFolder.trim()}`, name: rawFolder,
        details: "The folder and all files in it are deleted. You cannot undo a delete." }
      : null);
    const removed = await removeProjectContextFolder(db, existing.companyId, existing.id, rawFolder);
    if (!removed) {
      res.status(400).json({ error: "Valid folder name is required" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.context_removed",
      entityType: "project",
      entityId: existing.id,
      details: { folder: removed.folder, deletedCount: removed.deletedCount },
    });

    res.json({ folder: removed.folder, removed: true, deletedCount: removed.deletedCount });
  });

  router.delete("/projects/:id/context/:itemId", async (req, res) => {
    const id = req.params.id as string;
    const itemId = req.params.itemId as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    await assertAgentCanMutateProjects(req, existing.companyId);
    if (!isUuidLike(itemId)) {
      res.status(404).json({ error: "Project context item not found" });
      return;
    }

    await requireDeletionApproval(db, req.actor, async () => {
      const [item] = await db.select({ id: projectContextItems.id, title: projectContextItems.title }).from(projectContextItems).where(and(
        eq(projectContextItems.companyId, existing.companyId), eq(projectContextItems.projectId, existing.id), eq(projectContextItems.id, itemId)));
      return item ? { companyId: existing.companyId, kind: "project item", id: item.id, name: item.title } : null;
    });
    const deleted = await removeProjectContextItem(db, existing.companyId, existing.id, itemId);
    if (!deleted) {
      res.status(404).json({ error: "Project context item not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project.context_removed",
      entityType: "project",
      entityId: existing.id,
      details: { itemId: deleted.id, kind: deleted.kind },
    });

    res.json({ id: deleted.id, removed: true });
  });

  router.delete("/projects/:id", async (req, res) => {
    const deleteFiles = req.query.deleteFiles === "true" || req.query.deleteFiles === "1";
    if (deleteFiles) assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Project not found");
    if (!existing) return;
    if (!(await assertProjectReadAllowed(req, res, existing))) return;
    if (deleteFiles && !(await assertProjectWorkspaceWriteAllowed(req, res, existing))) return;
    await assertAgentCanMutateProjects(req, existing.companyId);
    const confirmationInteractionId = await requireDeletionApproval(db, req.actor, {
      companyId: existing.companyId, kind: "project", id: existing.id, name: existing.name,
      details: "The project and its settings are deleted. You cannot undo a delete; archiving a project can be undone.",
    });
    await resolveProjectDeletion(req, res, existing, deleteFiles, undefined, confirmationInteractionId);
  });

  async function resolveProjectDeletion(
    req: Request,
    res: Response,
    existing: NonNullable<Awaited<ReturnType<typeof svc.getById>>>,
    deleteFiles: boolean,
    reopenStatus?: ProjectStatus,
    confirmationInteractionId?: string | null,
  ) {
    let deletionClaimToken: string | null = null;
    let claimLost = false;
    let renewal: ReturnType<typeof setInterval> | null = null;
    let renewalInFlight: Promise<void> | null = null;
    if (reopenStatus || deleteFiles || existing.status === "deleting") {
      if (!reopenStatus) await svc.assertDeletionAllowed(existing);
      const claimToken = randomUUID();
      deletionClaimToken = claimToken;
      // A starting service can need the main pool to persist its result.
      const claimed = await withIndependentWorkspaceSourceLocks(db, {
        companyId: existing.companyId,
        projectIds: [existing.id],
      }, async (tx) => {
        await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, existing.id)).for("update");
        if (!reopenStatus) await svc.assertDeletionAllowed(existing, tx);
        return tx
          .update(projects)
          .set({
            status: "deleting",
            deletionClaimToken: claimToken,
            deletionClaimExpiresAt: new Date(Date.now() + PROJECT_DELETION_CLAIM_TTL_MS),
            updatedAt: new Date(),
          })
          .where(and(
            eq(projects.id, existing.id),
            eq(projects.companyId, existing.companyId),
            reopenStatus ? eq(projects.status, "deleting") : undefined,
            or(
              isNull(projects.deletionClaimToken),
              isNull(projects.deletionClaimExpiresAt),
              lt(projects.deletionClaimExpiresAt, new Date()),
            ),
          ))
          .returning({ id: projects.id });
      });
      if (claimed.length === 0) {
        res.status(409).json({ error: "Project deletion is already in progress." });
        return;
      }
      renewal = setInterval(() => {
        if (renewalInFlight) return;
        renewalInFlight = db
          .update(projects)
          .set({ deletionClaimExpiresAt: new Date(Date.now() + PROJECT_DELETION_CLAIM_TTL_MS) })
          .where(and(
            eq(projects.id, existing.id),
            eq(projects.deletionClaimToken, claimToken),
            gt(projects.deletionClaimExpiresAt, new Date()),
          ))
          .returning({ id: projects.id })
          .then((rows) => { if (rows.length === 0) claimLost = true; })
          .catch(() => { claimLost = true; })
          .finally(() => { renewalInFlight = null; });
      }, PROJECT_DELETION_CLAIM_RENEW_MS);
      renewal.unref?.();
      try {
        await stopProjectDeletionActivity(
          await svc.getById(existing.id),
          reopenStatus !== undefined,
        );
        await renewalInFlight;
        const stillClaimed = await db
          .select({ id: projects.id, expiresAt: projects.deletionClaimExpiresAt })
          .from(projects)
          .where(and(eq(projects.id, existing.id), eq(projects.deletionClaimToken, claimToken)))
          .limit(1);
        if (
          claimLost ||
          stillClaimed.length === 0 ||
          !stillClaimed[0].expiresAt ||
          stillClaimed[0].expiresAt.getTime() <= Date.now()
        ) {
          clearInterval(renewal);
          await renewalInFlight;
          await db
            .update(projects)
            .set({ deletionClaimToken: null, deletionClaimExpiresAt: null })
            .where(and(eq(projects.id, existing.id), eq(projects.deletionClaimToken, claimToken)));
          res.status(409).json({
            error: reopenStatus
              ? "Project recovery claim expired. Retry changing the project status."
              : "Project deletion claim expired. Retry the deletion.",
          });
          return;
        }
      } catch (err) {
        clearInterval(renewal);
        await renewalInFlight;
        await db
          .update(projects)
          .set({ deletionClaimToken: null, deletionClaimExpiresAt: null })
          .where(and(eq(projects.id, existing.id), eq(projects.deletionClaimToken, deletionClaimToken)));
        if (err instanceof Error && err.message.startsWith("Timed out waiting for heartbeat run ")) {
          res.status(409).json({
            error: reopenStatus
              ? "Project activity is still stopping. Retry changing the project status after its active runs stop."
              : "Project activity is still stopping. The project remains fenced; retry the deletion after its active runs stop.",
          });
          return;
        }
        throw err;
      }
    }
    let project;
    try {
      project = reopenStatus && deletionClaimToken
        ? await svc.reopenAfterDeletionDrain(existing, reopenStatus, deletionClaimToken)
        : await svc.remove(existing.id, { deleteFiles, deletionClaimToken });
    } catch (err) {
      if (renewal) clearInterval(renewal);
      await renewalInFlight;
      if (deletionClaimToken) {
        await db
          .update(projects)
          .set({ deletionClaimToken: null, deletionClaimExpiresAt: null })
          .where(and(eq(projects.id, existing.id), eq(projects.deletionClaimToken, deletionClaimToken)));
      }
      throw err;
    }
    await renewalInFlight;
    if (renewal) clearInterval(renewal);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: reopenStatus ? "project.updated" : "project.deleted",
      ...(reopenStatus ? { details: { changedKeys: ["status"] } } : {}),
      entityType: "project",
      entityId: project.id,
      ...(confirmationInteractionId ? { runId: actor.runId, details: { confirmationInteractionId } } : {}),
    });

    res.json(project);
  }

  return router;
}

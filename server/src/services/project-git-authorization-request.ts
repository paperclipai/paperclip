import { and, eq, sql } from "drizzle-orm";
import { heartbeatRuns, issueThreadInteractions, projects, type Db } from "@paperclipai/db";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { forbidden, notFound } from "../errors.js";
import { ConfigurationIncompleteFailure } from "./configuration-incomplete.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { projectGitAuthorizationService } from "./project-git-authorization.js";
import { assertTaskWorkspaceSourceProjectAccess } from "./task-workspace-access.js";

export async function requestProjectGitAuthorization(db: Db, input: {
  companyId: string; issueId: string; projectId: string; agentId: string; runId: string;
  idempotencyKey?: string;
}) {
  const [run] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId, status: heartbeatRuns.status })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId), sql`${boundRunIssueIdSql()} = ${input.issueId}`));
  if (!run || run.status !== "running") throw forbidden("A current task run is required to request repository access");
  await assertTaskWorkspaceSourceProjectAccess(db, { type: "agent", source: "agent_jwt", companyId: input.companyId,
    agentId: input.agentId, runId: input.runId, onBehalfOfUserId: run.responsibleUserId }, input.companyId, input.projectId);
  const [project] = await db.select({ name: projects.name }).from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)));
  if (!project) throw notFound("Project not found");
  const [pending] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, input.companyId), eq(issueThreadInteractions.issueId, input.issueId),
    eq(issueThreadInteractions.kind, "request_confirmation"), eq(issueThreadInteractions.status, "pending"),
    sql`${issueThreadInteractions.payload}->'projectGitAuthorization'->>'projectId' = ${input.projectId}`)).limit(1);
  const interactions = issueThreadInteractionService(db);
  if (pending) {
    const existing = await interactions.getById(pending.id);
    if (existing?.status === "pending") return existing;
  }
  return interactions.create({ id: input.issueId, companyId: input.companyId }, {
    kind: "request_confirmation", resolverPolicy: "human_only", continuationPolicy: "wake_assignee_on_accept",
    sourceRunId: input.runId, idempotencyKey: input.idempotencyKey ?? `project-git:${input.projectId}:${input.runId}`,
    title: `Choose GitHub access for ${project.name}`,
    payload: { version: 1, prompt: "Choose your GitHub connection so Paperclip can prepare this project's private repositories and continue this task.",
      acceptLabel: "Authorize and continue", rejectLabel: "Decline", supersedeOnUserComment: false,
      projectGitAuthorization: { version: 1, projectId: input.projectId } },
  }, { systemId: "system:project-git-authorization" }, { supersedePendingSiblingInteractions: false });
}

export async function ensureProjectGitAuthorization(db: Db, input: Parameters<typeof requestProjectGitAuthorization>[1]) {
  if (!await projectGitAuthorizationService(db).requiresAuthorization(input.companyId, input.projectId)) return;
  const interaction = await requestProjectGitAuthorization(db, input);
  throw new ConfigurationIncompleteFailure("Choose a GitHub connection to prepare this project's private repositories. Work will resume after authorization.", {
    configurationIncomplete: { reason: "project_git_authorization_required", projectId: input.projectId,
      issueId: input.issueId, companyId: input.companyId, interactionId: interaction?.id,
      fingerprint: `project-git:${input.projectId}`, missingBindings: [] },
  });
}

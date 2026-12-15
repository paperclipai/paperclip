import { and, eq } from "drizzle-orm";
import {
  agents, chatConversations, chatDeliveries, chatEndpointResources, chatEndpoints,
  chatGitHubConfigurations, chatMessageLinks, heartbeatRuns, issues, projects, type Db,
} from "@paperclipai/db";
import type { GitHubAutomaticEventContext } from "@paperclipai/shared";
import { conflict, forbidden } from "../../../errors.js";
import { githubChatPrincipalAccess } from "../../chat-github-access.js";
import { githubAutomaticAdmission } from "../../chat-github-events.js";
import { effectiveGitHubReviewPolicy } from "../../chat-github-review-policy.js";
import { boundRunIssueId } from "../../run-task-binding.js";
import { isIssueWithinLowTrustBoundary, resolveCoreTrustPreset } from "../../trust-preset-resolver.js";
import { chatRunSourceMessageId } from "../run-origin.js";

export type GitHubToolSession = {
  companyId: string;
  agentId: string | null;
  issueId: string | null;
  runId: string | null;
};

/** The authority and source binding shared by GitHub tools and native completion. */
export async function resolveGitHubToolScope(db: Db, session: GitHubToolSession, publishing = false) {
  if (!session.agentId || !session.issueId || !session.runId)
    throw forbidden(
      "GitHub bot tools require an active assigned-agent task run",
    );
  const [run] = await db
    .select()
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, session.runId),
        eq(heartbeatRuns.companyId, session.companyId),
        eq(heartbeatRuns.agentId, session.agentId),
      ),
    );
  const taskId = run ? boundRunIssueId(run) : null;
  if (
    !run ||
    taskId !== session.issueId ||
    (!publishing && run.status !== "running") ||
    (publishing && !["running", "succeeded"].includes(run.status))
  )
    throw forbidden("This task run is no longer authorized");
  const commentId = await chatRunSourceMessageId(db, run, { allowLegacyWakeComment: true, provider: "github" });
  const [source] =
    typeof commentId === "string"
      ? await db
          .select({
            conversation: chatConversations,
            delivery: chatDeliveries,
            endpoint: chatEndpoints,
            resource: chatEndpointResources,
            config: chatGitHubConfigurations,
          })
          .from(chatMessageLinks)
          .innerJoin(chatDeliveries, and(
            eq(chatDeliveries.id, chatMessageLinks.deliveryId),
            eq(chatDeliveries.companyId, chatMessageLinks.companyId),
            eq(chatDeliveries.endpointId, chatMessageLinks.endpointId),
            eq(chatDeliveries.conversationId, chatMessageLinks.conversationId),
          ))
          .innerJoin(chatConversations, and(
            eq(chatConversations.id, chatMessageLinks.conversationId),
            eq(chatConversations.companyId, chatMessageLinks.companyId),
            eq(chatConversations.endpointId, chatMessageLinks.endpointId),
          ))
          .innerJoin(chatEndpoints, and(
            eq(chatEndpoints.id, chatConversations.endpointId),
            eq(chatEndpoints.companyId, chatConversations.companyId),
          ))
          .innerJoin(chatEndpointResources, and(
            eq(chatEndpointResources.id, chatConversations.resourceId),
            eq(chatEndpointResources.companyId, chatConversations.companyId),
            eq(chatEndpointResources.endpointId, chatConversations.endpointId),
          ))
          .innerJoin(chatGitHubConfigurations, and(
            eq(chatGitHubConfigurations.endpointId, chatEndpoints.id),
            eq(chatGitHubConfigurations.companyId, chatEndpoints.companyId),
          ))
          .where(
            and(
              eq(chatMessageLinks.companyId, session.companyId),
              eq(chatMessageLinks.commentId, commentId),
              eq(chatMessageLinks.direction, "inbound"),
              eq(chatConversations.issueId, session.issueId),
              eq(chatEndpoints.assignedAgentId, session.agentId),
              eq(chatEndpoints.provider, "github"),
            ),
          )
      : [];
  if (
    !source ||
    !source.delivery.principalId ||
    !source.config.configuration.toolsEnabled ||
    !["active", "verifying"].includes(source.endpoint.status) ||
    !source.resource.enabled ||
    source.resource.availability !== "available"
  )
    throw forbidden(
      "This run has no active GitHub bot capability for its conversation",
    );
  const access = await githubChatPrincipalAccess(
    db,
    source.endpoint,
    source.delivery.principalId,
  );
  if (!access?.allowed)
    throw forbidden("The initiating GitHub person is no longer authorized");
  const automatic = (source.delivery.normalizedEvent.githubAutomatic ?? source.delivery.normalizedEvent.githubIssue) as
    { context: GitHubAutomaticEventContext } | undefined;
  if (
    automatic &&
    !(await githubAutomaticAdmission(db, source.endpoint, automatic.context))
      ?.allowed
  )
    throw forbidden("Automatic GitHub task authority is no longer available");
  const repositoryId = String(
    source.resource.metadata?.providerRepositoryId ?? "",
  );
  const repository = source.resource.providerResourceId;
  if (
    !/^[1-9][0-9]*$/.test(repositoryId) ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
  )
    throw conflict(
      "Refresh the bot's repository access before using its tools",
    );
  const match =
    /^github:([^:]+):(?:(issue):)?([1-9][0-9]*)(?::rc:([1-9][0-9]*))?$/.exec(
      source.conversation.externalThreadId,
    );
  if (!match || match[1]!.toLowerCase() !== repository.toLowerCase())
    throw forbidden("Invalid task repository binding");
  const [agent] = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.companyId, session.companyId),
        eq(agents.id, session.agentId),
      ),
    );
  const [issue] = await db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.companyId, session.companyId),
        eq(issues.id, session.issueId),
      ),
    );
  if (!agent || !issue || issue.assigneeAgentId !== agent.id)
    throw forbidden("The assigned agent changed");
  const [project] = issue.projectId
    ? await db
        .select()
        .from(projects)
        .where(
          and(
            eq(projects.companyId, session.companyId),
            eq(projects.id, issue.projectId),
          ),
        )
    : [];
  const trust = resolveCoreTrustPreset({
    companyId: session.companyId,
    agent,
    issue,
    project,
    run: {
      companyId: session.companyId,
      executionPolicy: run.contextSnapshot?.executionPolicy,
    },
  });
  if (trust.kind === "denied")
    throw forbidden("The agent's trust policy is incomplete");
  // The caller's task/run binding is fixed; never export credentials. Review
  // submissions are governed output, not authority to mutate other tasks.
  if (
    trust.kind === "low_trust_review" &&
    (!(trust.boundary.allowedToolClasses ?? []).includes("github.pr.read") ||
      !isIssueWithinLowTrustBoundary(trust.boundary, issue))
  )
    throw forbidden(
      "The low-trust boundary does not permit GitHub review tools",
    );
  return {
    ...source,
    run,
    agent,
    issue,
    access,
    repositoryId,
    repository,
    number: Number(match[3]),
    isIssue: !!match[2],
    replyId: match[4] ?? null,
    policy: effectiveGitHubReviewPolicy(
      source.config.configuration,
      repositoryId,
    ),
  };
}

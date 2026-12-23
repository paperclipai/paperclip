import type { EndpointRow, DbOrTransaction } from "../runtime-types.js";
import { chatConversationColumnsWithoutGuidance } from "../conversation-columns.js";
import { boundRunIssueId } from "../../run-task-binding.js";
import type { createChatCredentials } from "../credentials.js";

import { slackSearchActionToken } from "../../connectors/slack-search-context.js";
import { slackAuthorizationRevision } from "../../connectors/slack-revision.js";

import { instanceSettingsService } from "../../instance-settings.js";
import { registerSlackTaskAuthority, slackRunOrigin, type SlackTaskBinding } from "../../connectors/slack-authority.js";
import { measureRunPhase } from "../../execution-preparation-timing.js";
import { measureRunTransaction } from "../../execution-transaction-timing.js";

import {
  createHash,
} from "node:crypto";
import {
  and,
  eq,
  isNull,
  ne,
  sql,
} from "drizzle-orm";

import type { Db } from "@paperclipai/db";

import {
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatMessageLinks,
  companyMemberships,
  issueComments,
  issues,
} from "@paperclipai/db";

import {
  forbidden,
} from "../../../errors.js";

type SlackTaskAuthorityRegistrationOptions = {
  authorizeInboundWakeup: (tx: DbOrTransaction, action: typeof chatActions.$inferSelect) => Promise<{
    issue: typeof issues.$inferSelect;
    delivery: typeof chatDeliveries.$inferSelect;
    endpoint: EndpointRow;
    conversation: typeof chatConversations.$inferSelect;
  }>;
  resolveCredentials: ReturnType<typeof createChatCredentials>["resolveCredentials"];
};

export function createSlackTaskAuthorityRegistration(db: Db, options: SlackTaskAuthorityRegistrationOptions) {
  const { authorizeInboundWakeup, resolveCredentials } = options;


  const authorize = async (binding: SlackTaskBinding, includeRevision = false) => {
    if (!(await measureRunPhase("connectors.slack.settings", () => instanceSettingsService(db).getExperimental())).enableChatConnectors)
      throw forbidden("Chat connectors are disabled", { code: "slack_chat_connectors_disabled" });
    const identity = await measureRunPhase("connectors.slack.identity", () => slackRunOrigin(db, binding));
    const run = identity.run;
    if (boundRunIssueId(run) !== binding.issueId || !run.responsibleUserId)
      throw forbidden("Slack tools require the bound task and an accepted linked user", { code: "slack_task_binding_required" });
    const resolved = await measureRunTransaction(db, "connectors.slack.authority", async (tx) => {
      const [action] = await tx.select().from(chatActions).where(and(
        eq(chatActions.companyId, binding.companyId),
        eq(chatActions.kind, "inbound_wakeup"),
        sql`${chatActions.payload}->>'issueId' = ${binding.issueId}`,
        sql`${chatActions.payload}->>'agentId' = ${binding.agentId}`,
        identity.sourceMessageId
          ? sql`${chatActions.payload}->>'commentId' = ${identity.sourceMessageId}`
          : eq(chatActions.id, run.wakeupRequestId ?? "00000000-0000-0000-0000-000000000000"),
      )).limit(1);
      if (!action) {
        // Ordinary tasks and routines use their accepted responsible user, never
        // an earlier Slack sender or the connection owner's credentials.
        const [messageRows, externalRows, endpoints, issueRows, memberRows] = await Promise.all([
          identity.sourceMessageId
            ? tx.select().from(issueComments).where(and(
                eq(issueComments.companyId, binding.companyId),
                eq(issueComments.issueId, binding.issueId),
                eq(issueComments.id, identity.sourceMessageId),
                isNull(issueComments.deletedAt),
              ))
            : Promise.resolve([]),
          identity.sourceMessageId
            ? tx.select({ id: chatMessageLinks.id }).from(chatMessageLinks).where(and(
                eq(chatMessageLinks.companyId, binding.companyId),
                eq(chatMessageLinks.commentId, identity.sourceMessageId),
                eq(chatMessageLinks.direction, "inbound"),
              )).limit(1)
            : Promise.resolve([]),
          tx.select().from(chatEndpoints).where(and(
            eq(chatEndpoints.companyId, binding.companyId), eq(chatEndpoints.provider, "slack"),
            eq(chatEndpoints.assignedAgentId, binding.agentId), eq(chatEndpoints.status, "active"),
            ...(binding.endpointId ? [eq(chatEndpoints.id, binding.endpointId)] : []),
          )).for("no key update"),
          tx.select().from(issues).where(and(
            eq(issues.companyId, binding.companyId),
            eq(issues.id, binding.issueId),
            eq(issues.assigneeAgentId, binding.agentId),
          )),
          tx.select().from(companyMemberships).where(and(
            eq(companyMemberships.companyId, binding.companyId), eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, run.responsibleUserId!), eq(companyMemberships.status, "active"),
            ne(companyMemberships.membershipRole, "viewer"),
          )),
        ]);
        const [message] = messageRows;
        if (identity.sourceMessageId && (!message || message.authorType !== "user" || message.authorUserId !== run.responsibleUserId))
          throw forbidden("Slack tools require the current task requester's identity", { code: "slack_requester_mismatch" });
        // An external participant may not acquire unrelated bot connections by
        // falling back to ordinary-task access after source admission fails.
        if (identity.sourceMessageId && externalRows.length > 0)
          throw forbidden("External messages require their originating Slack connection", { code: "slack_origin_connection_required" });
        if (endpoints.length !== 1) throw forbidden("Select an active Slack connection assigned to this agent", { code: "slack_connection_not_assigned" });
        const endpoint = endpoints[0]!;
        const [issue] = issueRows;
        if (!issue) throw forbidden("Slack tools require a task assigned to this agent", { code: "slack_task_not_assigned" });
        const [member] = memberRows;
        if (!member) throw forbidden("The responsible user must be an active company operator", { code: "slack_operator_required" });
        const [links, conversations] = await Promise.all([
          tx.select({ principal: chatExternalPrincipals }).from(chatIdentityLinks)
            .innerJoin(chatExternalPrincipals, and(eq(chatExternalPrincipals.id, chatIdentityLinks.principalId), eq(chatExternalPrincipals.companyId, binding.companyId)))
            .where(and(eq(chatIdentityLinks.companyId, binding.companyId), eq(chatIdentityLinks.endpointId, endpoint.id),
              eq(chatIdentityLinks.paperclipUserId, run.responsibleUserId!), eq(chatIdentityLinks.status, "linked"),
              eq(chatExternalPrincipals.provider, "slack"), eq(chatExternalPrincipals.providerAccountId, endpoint.providerAccountId!), eq(chatExternalPrincipals.isBot, false))),
          // A Board message changes who is directing the work, not the privacy
          // of context already present in its linked Slack conversation.
          tx.select(chatConversationColumnsWithoutGuidance).from(chatConversations).where(and(
            eq(chatConversations.companyId, binding.companyId), eq(chatConversations.endpointId, endpoint.id),
            eq(chatConversations.issueId, binding.issueId),
          )).limit(2),
        ]);
        if (links.length !== 1) throw forbidden("Link your Slack account to this connection before using it from tasks or routines", { code: "slack_account_not_linked" });
        if (conversations.length > 1) throw forbidden("The task's Slack conversation boundary is ambiguous", { code: "slack_conversation_ambiguous" });
        return { endpoint, issue, conversation: conversations[0] ? { ...conversations[0], communicationGuidance: null } : null, delivery: null, principalId: links[0]!.principal.id, slackUserId: links[0]!.principal.externalId };
      }
      if (action.payload.requestedByActorType !== "user" || action.payload.requestedByActorId !== run.responsibleUserId ||
          (binding.endpointId && action.endpointId !== binding.endpointId))
        throw forbidden("Slack tools require a verified linked Slack request", { code: "slack_request_unverified" });
      // This standalone resolver does not own the scheduler's issue lock. Use
      // the ingress lock order (endpoint, then issue) so a normal webhook or
      // endpoint update cannot turn tool setup into a NOWAIT failure. The
      // scheduler retains its nonblocking check when it owns the issue first.
      await tx.select({ id: chatEndpoints.id }).from(chatEndpoints).where(and(
        eq(chatEndpoints.companyId, binding.companyId),
        eq(chatEndpoints.id, action.endpointId),
      )).for("no key update");
      const source = await authorizeInboundWakeup(tx, action);
      if (source.endpoint.provider !== "slack") throw forbidden("This is not a Slack task", { code: "slack_task_required" });
      const [principal] = await tx.select().from(chatExternalPrincipals).where(and(
        eq(chatExternalPrincipals.companyId, binding.companyId),
        eq(chatExternalPrincipals.id, action.principalId!),
        eq(chatExternalPrincipals.provider, "slack"),
        eq(chatExternalPrincipals.providerAccountId, source.endpoint.providerAccountId!),
        eq(chatExternalPrincipals.isBot, false),
      ));
      if (!principal) throw forbidden("Slack sender is no longer available", { code: "slack_sender_unavailable" });
      return { ...source, principalId: principal.id, slackUserId: principal.externalId };
    });
    const [credentials, revisionDigest] = await Promise.all([
      measureRunPhase("connectors.slack.credentials", () => resolveCredentials(resolved.endpoint, db, ["botToken"])),
      includeRevision
        ? measureRunPhase("connectors.slack.revision", () => slackAuthorizationRevision(
            db,
            binding.companyId,
            resolved.endpoint.id,
            resolved.endpoint.connectionId,
            binding.agentId,
            run.responsibleUserId!,
            { issueId: binding.issueId, projectId: resolved.issue.projectId ?? null },
          ))
        : Promise.resolve(undefined),
    ]);
    if (!credentials.botToken) throw forbidden("Slack bot credential is unavailable", { code: "slack_bot_credential_unavailable" });
    return {
      authority: {
        endpoint: resolved.endpoint, issueId: binding.issueId, conversation: resolved.conversation,
        principalId: resolved.principalId, slackUserId: resolved.slackUserId,
        userId: run.responsibleUserId, deliveryId: resolved.delivery?.id ?? null,
        identityContextId: identity.context?.id ?? null,
        workMode: resolved.issue.workMode,
        botToken: credentials.botToken,
      },
      revisionDigest,
      searchActionToken: () => resolved.delivery ? slackSearchActionToken(db, resolved.endpoint.id, resolved.endpoint.providerAccountId!, resolved.slackUserId, String((resolved.delivery.normalizedEvent.message as Record<string, unknown> | undefined)?.providerMessageId ?? "")) : null,
    };
  };
  const unregisterSlackTaskAuthority = registerSlackTaskAuthority(db, async (binding) => {
    const resolved = await authorize(binding, true);
    const authority = resolved.authority;
    return {
      ...authority,
      revision: createHash("sha256").update(JSON.stringify([
        authority.endpoint.status, authority.endpoint.allowDirectMessages, authority.conversation?.sessionGeneration ?? null,
        authority.userId, authority.botToken,
        resolved.revisionDigest,
      ])).digest("hex"),
      searchActionToken: resolved.searchActionToken(),
    };
  }, async binding => (await authorize(binding, false)).authority);
  return { unregisterSlackTaskAuthority };
}

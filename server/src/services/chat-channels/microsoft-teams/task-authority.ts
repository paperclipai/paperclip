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
  type Db,
} from "@paperclipai/db";
import { microsoftTeamsCredentialIdSchema } from "@paperclipai/shared";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { forbidden } from "../../../errors.js";
import { normalizeMicrosoftTeamsCredentialIds } from "../../chat-teams-credentials.js";
import {
  isMicrosoftTeamsBotEnabled,
  microsoftTeamsRunOrigin,
  registerMicrosoftTeamsTaskAuthority,
  type MicrosoftTeamsTaskBinding,
} from "../../connectors/microsoft-teams-authority.js";
import {
  computeMicrosoftTeamsAuthorityRevisionHash,
  microsoftTeamsAuthorizationRevision,
} from "../../connectors/microsoft-teams-revision.js";
import { measureRunPhase } from "../../execution-preparation-timing.js";
import { measureRunTransaction } from "../../execution-transaction-timing.js";
import { instanceSettingsService } from "../../instance-settings.js";
import { boundRunIssueId } from "../../run-task-binding.js";
import { chatConversationColumnsWithoutGuidance } from "../conversation-columns.js";
import type { createChatCredentials } from "../credentials.js";
import type { DbOrTransaction, EndpointRow } from "../runtime-types.js";

type MicrosoftTeamsTaskAuthorityRegistrationOptions = {
  authorizeInboundWakeup: (
    tx: DbOrTransaction,
    action: typeof chatActions.$inferSelect,
  ) => Promise<{
    issue: typeof issues.$inferSelect;
    delivery: typeof chatDeliveries.$inferSelect;
    endpoint: EndpointRow;
    conversation: typeof chatConversations.$inferSelect;
  }>;
  resolveCredentials: ReturnType<
    typeof createChatCredentials
  >["resolveCredentials"];
};

function requireCanonicalEntraId(value: unknown, label: string): string {
  const parsed = microsoftTeamsCredentialIdSchema.safeParse(value);
  if (!parsed.success) {
    throw forbidden(
      `Microsoft Teams tools require a verified Microsoft Entra ${label}`,
    );
  }
  return parsed.data;
}

export function createMicrosoftTeamsTaskAuthorityRegistration(
  db: Db,
  options: MicrosoftTeamsTaskAuthorityRegistrationOptions,
) {
  const { authorizeInboundWakeup, resolveCredentials } = options;

  const authorize = async (
    binding: MicrosoftTeamsTaskBinding,
    includeRevision = false,
  ) => {
    const experimental = await measureRunPhase(
      "connectors.microsoft_teams.settings",
      () => instanceSettingsService(db).getExperimental(),
    );
    if (!isMicrosoftTeamsBotEnabled(experimental)) {
      throw forbidden("Microsoft Teams bot connector is disabled");
    }

    const identity = await measureRunPhase(
      "connectors.microsoft_teams.identity",
      () => microsoftTeamsRunOrigin(db, binding),
    );
    const run = identity.run;
    if (boundRunIssueId(run) !== binding.issueId || !run.responsibleUserId) {
      throw forbidden(
        "Microsoft Teams tools require the bound task and an accepted linked user",
      );
    }

    const resolved = await measureRunTransaction(
      db,
      "connectors.microsoft_teams.authority",
      async (tx) => {
        const [action] = await tx
          .select()
          .from(chatActions)
          .where(
            and(
              eq(chatActions.companyId, binding.companyId),
              eq(chatActions.kind, "inbound_wakeup"),
              sql`${chatActions.payload}->>'issueId' = ${binding.issueId}`,
              sql`${chatActions.payload}->>'agentId' = ${binding.agentId}`,
              identity.sourceMessageId
                ? sql`${chatActions.payload}->>'commentId' = ${identity.sourceMessageId}`
                : eq(
                    chatActions.id,
                    run.wakeupRequestId ??
                      "00000000-0000-0000-0000-000000000000",
                  ),
            ),
          )
          .limit(1);

        if (!action) {
          // Ordinary tasks and routines use their accepted responsible user,
          // never an earlier Teams sender or the connection owner's identity.
          // Follow #23924 canonical FOR SHARE lock ordering:
          //   chat_endpoints -> issues -> chat_identity_links -> company_memberships.
          const [messageRows, externalRows, endpoints] = await Promise.all([
            identity.sourceMessageId
              ? tx
                  .select()
                  .from(issueComments)
                  .where(
                    and(
                      eq(issueComments.companyId, binding.companyId),
                      eq(issueComments.issueId, binding.issueId),
                      eq(issueComments.id, identity.sourceMessageId),
                      isNull(issueComments.deletedAt),
                    ),
                  )
              : Promise.resolve([]),
            identity.sourceMessageId
              ? tx
                  .select({ id: chatMessageLinks.id })
                  .from(chatMessageLinks)
                  .where(
                    and(
                      eq(chatMessageLinks.companyId, binding.companyId),
                      eq(chatMessageLinks.commentId, identity.sourceMessageId),
                      eq(chatMessageLinks.direction, "inbound"),
                    ),
                  )
                  .limit(1)
              : Promise.resolve([]),
            tx
              .select()
              .from(chatEndpoints)
              .where(
                and(
                  eq(chatEndpoints.companyId, binding.companyId),
                  eq(chatEndpoints.provider, "microsoft-teams"),
                  eq(chatEndpoints.assignedAgentId, binding.agentId),
                  eq(chatEndpoints.status, "active"),
                  ...(binding.endpointId
                    ? [eq(chatEndpoints.id, binding.endpointId)]
                    : []),
                ),
              ),
          ]);

          const [message] = messageRows;
          if (
            identity.sourceMessageId &&
            (!message ||
              message.authorType !== "user" ||
              message.authorUserId !== run.responsibleUserId)
          ) {
            throw forbidden(
              "Microsoft Teams tools require the current task requester's identity",
            );
          }
          if (identity.sourceMessageId && externalRows.length > 0) {
            throw forbidden(
              "External messages require their originating Microsoft Teams connection",
            );
          }
          if (endpoints.length !== 1) {
            throw forbidden(
              "Select an active Microsoft Teams connection assigned to this agent",
            );
          }
          const candidateEndpoint = endpoints[0]!;
          const candidateTenantId = requireCanonicalEntraId(
            candidateEndpoint.providerAccountId,
            "tenant ID",
          );

          // Unlocked candidate read so we know principal.id BEFORE acquiring any row lock,
          // matching #23924 canonical lock order:
          // pg_advisory_xact_lock_shared('chat-identity:...') -> chat_endpoints -> issues -> chat_identity_links -> company_memberships.
          const candidateLinks = await tx
            .select({
              principalId: chatIdentityLinks.principalId,
            })
            .from(chatIdentityLinks)
            .innerJoin(
              chatExternalPrincipals,
              and(
                eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
                eq(chatExternalPrincipals.companyId, binding.companyId),
              ),
            )
            .where(
              and(
                eq(chatIdentityLinks.companyId, binding.companyId),
                eq(chatIdentityLinks.endpointId, candidateEndpoint.id),
                eq(chatIdentityLinks.paperclipUserId, run.responsibleUserId!),
                eq(chatIdentityLinks.status, "linked"),
                eq(chatExternalPrincipals.provider, "microsoft-teams"),
                eq(chatExternalPrincipals.providerAccountId, candidateTenantId),
                eq(chatExternalPrincipals.isBot, false),
              ),
            );
          if (candidateLinks.length !== 1) {
            throw forbidden(
              "Link your Microsoft Teams account to this connection before using it from tasks or routines",
            );
          }
          const candidatePrincipalId = candidateLinks[0]!.principalId;

          await tx.execute(
            sql`select pg_advisory_xact_lock_shared(hashtextextended(${`chat-identity:${binding.companyId}:${candidatePrincipalId}`}, 0))`,
          );

          const [endpoint] = await tx
            .select()
            .from(chatEndpoints)
            .where(
              and(
                eq(chatEndpoints.companyId, binding.companyId),
                eq(chatEndpoints.id, candidateEndpoint.id),
                eq(chatEndpoints.provider, "microsoft-teams"),
                eq(chatEndpoints.assignedAgentId, binding.agentId),
                eq(chatEndpoints.status, "active"),
              ),
            )
            .for("share");
          if (!endpoint) {
            throw forbidden(
              "Select an active Microsoft Teams connection assigned to this agent",
            );
          }
          const tenantId = requireCanonicalEntraId(
            endpoint.providerAccountId,
            "tenant ID",
          );
          const botAppId = requireCanonicalEntraId(
            endpoint.botExternalId,
            "bot application ID",
          );

          const [issue] = await tx
            .select()
            .from(issues)
            .where(
              and(
                eq(issues.companyId, binding.companyId),
                eq(issues.id, binding.issueId),
                eq(issues.assigneeAgentId, binding.agentId),
              ),
            )
            .for("share");
          if (!issue) {
            throw forbidden(
              "Microsoft Teams tools require a task assigned to this agent",
            );
          }

          const links = await tx
            .select({
              linkId: chatIdentityLinks.id,
              principal: chatExternalPrincipals,
            })
            .from(chatIdentityLinks)
            .innerJoin(
              chatExternalPrincipals,
              and(
                eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
                eq(chatExternalPrincipals.companyId, binding.companyId),
              ),
            )
            .where(
              and(
                eq(chatIdentityLinks.companyId, binding.companyId),
                eq(chatIdentityLinks.endpointId, endpoint.id),
                eq(chatIdentityLinks.paperclipUserId, run.responsibleUserId!),
                eq(chatIdentityLinks.status, "linked"),
                eq(chatExternalPrincipals.provider, "microsoft-teams"),
                eq(chatExternalPrincipals.providerAccountId, tenantId),
                eq(chatExternalPrincipals.isBot, false),
              ),
            )
            .for("share", { of: chatIdentityLinks });
          if (
            links.length !== 1 ||
            links[0]!.principal.id !== candidatePrincipalId
          ) {
            throw forbidden(
              "Link your Microsoft Teams account to this connection before using it from tasks or routines",
            );
          }
          const principal = links[0]!.principal;

          const [member] = await tx
            .select()
            .from(companyMemberships)
            .where(
              and(
                eq(companyMemberships.companyId, binding.companyId),
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, run.responsibleUserId!),
                eq(companyMemberships.status, "active"),
                ne(companyMemberships.membershipRole, "viewer"),
              ),
            )
            .for("share");
          if (!member) {
            throw forbidden(
              "The responsible user must be an active company operator",
            );
          }

          const conversations = await tx
            .select(chatConversationColumnsWithoutGuidance)
            .from(chatConversations)
            .where(
              and(
                eq(chatConversations.companyId, binding.companyId),
                eq(chatConversations.endpointId, endpoint.id),
                eq(chatConversations.issueId, binding.issueId),
              ),
            )
            .limit(2);
          if (conversations.length > 1) {
            throw forbidden(
              "The task's Microsoft Teams conversation boundary is ambiguous",
            );
          }
          const teamsUserId = requireCanonicalEntraId(
            principal.externalId,
            "user object ID",
          );
          return {
            endpoint,
            issue,
            conversation: conversations[0]
              ? { ...conversations[0], communicationGuidance: null }
              : null,
            delivery: null,
            principalId: principal.id,
            teamsUserId,
            tenantId,
            botAppId,
          };
        }

        if (
          action.payload.requestedByActorType !== "user" ||
          action.payload.requestedByActorId !== run.responsibleUserId ||
          (binding.endpointId && action.endpointId !== binding.endpointId)
        ) {
          throw forbidden(
            "Microsoft Teams tools require a verified linked Microsoft Teams request",
          );
        }

        // Preserve ingress lock order (endpoint, then issue/principal/membership)
        // so concurrent webhook or reach mutations never deadlock or fail NOWAIT.
        await tx
          .select({ id: chatEndpoints.id })
          .from(chatEndpoints)
          .where(
            and(
              eq(chatEndpoints.companyId, binding.companyId),
              eq(chatEndpoints.id, action.endpointId),
            ),
          )
          .for("share");

        const source = await authorizeInboundWakeup(tx, action);
        if (source.endpoint.provider !== "microsoft-teams") {
          throw forbidden("This is not a Microsoft Teams task");
        }
        const tenantId = requireCanonicalEntraId(
          source.endpoint.providerAccountId,
          "tenant ID",
        );
        const botAppId = requireCanonicalEntraId(
          source.endpoint.botExternalId,
          "bot application ID",
        );
        const [principal] = await tx
          .select()
          .from(chatExternalPrincipals)
          .where(
            and(
              eq(chatExternalPrincipals.companyId, binding.companyId),
              eq(chatExternalPrincipals.id, action.principalId!),
              eq(chatExternalPrincipals.provider, "microsoft-teams"),
              eq(chatExternalPrincipals.providerAccountId, tenantId),
              eq(chatExternalPrincipals.isBot, false),
            ),
          );
        if (!principal) {
          throw forbidden("Microsoft Teams sender is no longer available");
        }
        const teamsUserId = requireCanonicalEntraId(
          principal.externalId,
          "user object ID",
        );
        return {
          ...source,
          principalId: principal.id,
          teamsUserId,
          tenantId,
          botAppId,
        };
      },
    );

    const [rawCredentials, revisionDigest] = await Promise.all([
      measureRunPhase("connectors.microsoft_teams.credentials", () =>
        resolveCredentials(resolved.endpoint, db, [
          "clientId",
          "tenantId",
          "clientSecret",
        ]),
      ),
      includeRevision
        ? measureRunPhase("connectors.microsoft_teams.revision", () =>
            microsoftTeamsAuthorizationRevision(
              db,
              binding.companyId,
              resolved.endpoint.id,
              resolved.endpoint.connectionId,
              binding.agentId,
              run.responsibleUserId!,
              {
                issueId: binding.issueId,
                projectId: resolved.issue.projectId ?? null,
              },
            ),
          )
        : Promise.resolve(undefined),
    ]);

    if (
      !rawCredentials.clientId ||
      !rawCredentials.tenantId ||
      !rawCredentials.clientSecret
    ) {
      throw forbidden("Microsoft Teams bot credentials are unavailable");
    }
    const normalized = normalizeMicrosoftTeamsCredentialIds(rawCredentials);
    if (
      normalized.tenantId !== resolved.tenantId ||
      normalized.clientId !== resolved.botAppId
    ) {
      throw forbidden(
        "Microsoft Teams bot credentials no longer match the claimed tenant or app identity",
      );
    }

    return {
      authority: {
        endpoint: resolved.endpoint,
        issueId: binding.issueId,
        conversation: resolved.conversation,
        principalId: resolved.principalId,
        teamsUserId: resolved.teamsUserId,
        tenantId: resolved.tenantId,
        botAppId: resolved.botAppId,
        userId: run.responsibleUserId,
        deliveryId: resolved.delivery?.id ?? null,
        identityContextId: identity.context?.id ?? null,
        workMode: resolved.issue.workMode,
        clientId: normalized.clientId,
        clientSecret: normalized.clientSecret,
      },
      revisionDigest,
    };
  };

  const unregisterMicrosoftTeamsTaskAuthority =
    registerMicrosoftTeamsTaskAuthority(
      db,
      async (binding) => {
        const resolved = await authorize(binding, true);
        const authority = resolved.authority;
        return {
          ...authority,
          revision: computeMicrosoftTeamsAuthorityRevisionHash({
            endpointStatus: authority.endpoint.status,
            endpointAssignedAgentId: authority.endpoint.assignedAgentId ?? null,
            issueAssigneeAgentId: binding.agentId,
            allowDirectMessages: authority.endpoint.allowDirectMessages,
            allowGroupChats: authority.endpoint.allowGroupChats,
            conversationSessionGeneration:
              authority.conversation?.sessionGeneration ?? null,
            userId: authority.userId,
            teamsUserId: authority.teamsUserId,
            tenantId: authority.tenantId,
            clientId: authority.clientId,
            clientSecret: authority.clientSecret,
            revisionDigest: resolved.revisionDigest,
          }),
        };
      },
      async (binding) => (await authorize(binding, false)).authority,
    );

  return { unregisterMicrosoftTeamsTaskAuthority };
}

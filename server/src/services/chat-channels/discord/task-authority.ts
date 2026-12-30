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
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { forbidden } from "../../../errors.js";
import {
  discordRunOrigin,
  isDiscordBotEnabled,
  registerDiscordTaskAuthority,
  type DiscordTaskBinding,
} from "../../connectors/discord-authority.js";
import {
  computeDiscordAuthorityRevisionHash,
  discordAuthorizationRevision,
} from "../../connectors/discord-revision.js";
import { measureRunPhase } from "../../execution-preparation-timing.js";
import { measureRunTransaction } from "../../execution-transaction-timing.js";
import { instanceSettingsService } from "../../instance-settings.js";
import { boundRunIssueId } from "../../run-task-binding.js";
import { chatConversationColumnsWithoutGuidance } from "../conversation-columns.js";
import type { createChatCredentials } from "../credentials.js";
import type { DbOrTransaction, EndpointRow } from "../runtime-types.js";

type DiscordTaskAuthorityRegistrationOptions = {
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

function requireDiscordSnowflake(value: unknown, label: string): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!/^\d{17,20}$/.test(normalized)) {
    throw forbidden(`Discord tools require a verified Discord ${label}`);
  }
  return normalized;
}

export function createDiscordTaskAuthorityRegistration(
  db: Db,
  options: DiscordTaskAuthorityRegistrationOptions,
) {
  const { authorizeInboundWakeup, resolveCredentials } = options;

  const authorize = async (
    binding: DiscordTaskBinding,
    includeRevision = false,
  ) => {
    const experimental = await measureRunPhase(
      "connectors.discord.settings",
      () => instanceSettingsService(db).getExperimental(),
    );
    if (!isDiscordBotEnabled(experimental)) {
      throw forbidden("Discord bot connector is disabled");
    }

    const identity = await measureRunPhase("connectors.discord.identity", () =>
      discordRunOrigin(db, binding),
    );
    const run = identity.run;
    if (boundRunIssueId(run) !== binding.issueId || !run.responsibleUserId) {
      throw forbidden(
        "Discord tools require the bound task and an accepted linked user",
      );
    }

    const resolved = await measureRunTransaction(
      db,
      "connectors.discord.authority",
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
          // never an earlier Discord sender or the connection owner's identity.
          // Follow canonical FOR SHARE lock ordering:
          //   pg_advisory_xact_lock_shared('chat-identity:...') -> chat_endpoints -> issues -> chat_identity_links -> company_memberships.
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
                  eq(chatEndpoints.provider, "discord"),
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
              "Discord tools require the current task requester's identity",
            );
          }
          if (identity.sourceMessageId && externalRows.length > 0) {
            throw forbidden(
              "External messages require their originating Discord connection",
            );
          }
          if (endpoints.length !== 1) {
            throw forbidden(
              "Select an active Discord connection assigned to this agent",
            );
          }
          const candidateEndpoint = endpoints[0]!;
          const candidateGuildId = requireDiscordSnowflake(
            candidateEndpoint.providerAccountId,
            "server ID",
          );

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
                eq(chatExternalPrincipals.provider, "discord"),
                eq(chatExternalPrincipals.providerAccountId, candidateGuildId),
                eq(chatExternalPrincipals.isBot, false),
              ),
            );
          if (candidateLinks.length !== 1) {
            throw forbidden(
              "Link your Discord account to this connection before using it from tasks or routines",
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
                eq(chatEndpoints.provider, "discord"),
                eq(chatEndpoints.assignedAgentId, binding.agentId),
                eq(chatEndpoints.status, "active"),
              ),
            )
            .for("share");
          if (!endpoint) {
            throw forbidden(
              "Select an active Discord connection assigned to this agent",
            );
          }
          const guildId = requireDiscordSnowflake(
            endpoint.providerAccountId,
            "server ID",
          );
          const botUserId = requireDiscordSnowflake(
            endpoint.botExternalId,
            "bot user ID",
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
              "Discord tools require a task assigned to this agent",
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
                eq(chatExternalPrincipals.provider, "discord"),
                eq(chatExternalPrincipals.providerAccountId, guildId),
                eq(chatExternalPrincipals.isBot, false),
              ),
            )
            .for("share", { of: chatIdentityLinks });
          if (
            links.length !== 1 ||
            links[0]!.principal.id !== candidatePrincipalId
          ) {
            throw forbidden(
              "Link your Discord account to this connection before using it from tasks or routines",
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
              "The task's Discord conversation boundary is ambiguous",
            );
          }
          const discordUserId = requireDiscordSnowflake(
            principal.externalId,
            "user ID",
          );
          return {
            endpoint,
            issue,
            conversation: conversations[0]
              ? { ...conversations[0], communicationGuidance: null }
              : null,
            delivery: null,
            principalId: principal.id,
            discordUserId,
            guildId,
            botUserId,
          };
        }

        if (
          action.payload.requestedByActorType !== "user" ||
          action.payload.requestedByActorId !== run.responsibleUserId ||
          (binding.endpointId && action.endpointId !== binding.endpointId)
        ) {
          throw forbidden(
            "Discord tools require a verified linked Discord request",
          );
        }

        // Preserve ingress lock order (endpoint, then issue/principal/membership)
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
        if (source.endpoint.provider !== "discord") {
          throw forbidden("This is not a Discord task");
        }
        const guildId = requireDiscordSnowflake(
          source.endpoint.providerAccountId,
          "server ID",
        );
        const botUserId = requireDiscordSnowflake(
          source.endpoint.botExternalId,
          "bot user ID",
        );
        const [principal] = await tx
          .select()
          .from(chatExternalPrincipals)
          .where(
            and(
              eq(chatExternalPrincipals.companyId, binding.companyId),
              eq(chatExternalPrincipals.id, action.principalId!),
              eq(chatExternalPrincipals.provider, "discord"),
              eq(chatExternalPrincipals.providerAccountId, guildId),
              eq(chatExternalPrincipals.isBot, false),
            ),
          );
        if (!principal) {
          throw forbidden("Discord sender is no longer available");
        }
        const discordUserId = requireDiscordSnowflake(
          principal.externalId,
          "user ID",
        );
        return {
          ...source,
          principalId: principal.id,
          discordUserId,
          guildId,
          botUserId,
        };
      },
    );

    const [rawCredentials, revisionDigest] = await Promise.all([
      measureRunPhase("connectors.discord.credentials", () =>
        resolveCredentials(resolved.endpoint, db, [
          "botToken",
          "applicationId",
          "guildId",
        ]),
      ),
      includeRevision
        ? measureRunPhase("connectors.discord.revision", () =>
            discordAuthorizationRevision(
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

    if (!rawCredentials.botToken) {
      throw forbidden("Discord bot credentials are unavailable");
    }
    if (
      (rawCredentials.guildId &&
        rawCredentials.guildId.trim() !== resolved.guildId) ||
      (rawCredentials.applicationId &&
        rawCredentials.applicationId.trim() !== resolved.botUserId)
    ) {
      throw forbidden(
        "Discord bot credentials no longer match the claimed server or application identity",
      );
    }

    return {
      authority: {
        endpoint: resolved.endpoint,
        issueId: binding.issueId,
        conversation: resolved.conversation,
        principalId: resolved.principalId,
        discordUserId: resolved.discordUserId,
        guildId: resolved.guildId,
        botUserId: resolved.botUserId,
        userId: run.responsibleUserId,
        deliveryId: resolved.delivery?.id ?? null,
        identityContextId: identity.context?.id ?? null,
        workMode: resolved.issue.workMode,
        botToken: rawCredentials.botToken,
      },
      revisionDigest,
    };
  };

  const unregisterDiscordTaskAuthority = registerDiscordTaskAuthority(
    db,
    async (binding) => {
      const resolved = await authorize(binding, true);
      const authority = resolved.authority;
      return {
        ...authority,
        revision: computeDiscordAuthorityRevisionHash({
          endpointStatus: authority.endpoint.status,
          endpointAssignedAgentId: authority.endpoint.assignedAgentId ?? null,
          issueAssigneeAgentId: binding.agentId,
          allowDirectMessages: authority.endpoint.allowDirectMessages,
          conversationSessionGeneration:
            authority.conversation?.sessionGeneration ?? null,
          userId: authority.userId,
          discordUserId: authority.discordUserId,
          guildId: authority.guildId,
          botUserId: authority.botUserId,
          botToken: authority.botToken,
          revisionDigest: resolved.revisionDigest,
        }),
      };
    },
    async (binding) => (await authorize(binding, false)).authority,
  );

  return { unregisterDiscordTaskAuthority };
}

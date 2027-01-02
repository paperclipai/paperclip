import { createHash } from "node:crypto";
import {
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatMessageLinks,
  companyMemberships,
  issues,
  type Db,
} from "@paperclipai/db";
import { and, desc, eq, ne } from "drizzle-orm";
import { forbidden } from "../../../errors.js";
import type { DbOrTransaction, EndpointRow } from "../runtime-types.js";
import {
  computeTelegramAuthorityRevision,
  registerTelegramTaskAuthority,
  resolveTelegramRunIdentityContext,
  type TelegramTaskAuthority,
  type TelegramTaskAuthorization,
  type TelegramTaskBinding,
} from "../../connectors/telegram-authority.js";

type TelegramTaskAuthorityOptions = {
  authorizeInboundWakeup: (
    tx: DbOrTransaction,
    action: typeof chatActions.$inferSelect,
  ) => Promise<unknown>;
  resolveCredentials: (
    endpoint: EndpointRow,
    tx?: DbOrTransaction,
  ) => Promise<Record<string, string>>;
};

export function createTelegramTaskAuthorityRegistration(
  db: Db,
  options: TelegramTaskAuthorityOptions,
) {
  const { authorizeInboundWakeup, resolveCredentials } = options;

  async function resolveCore(
    binding: TelegramTaskBinding,
    includeCredentials: boolean,
  ): Promise<TelegramTaskAuthority> {
    const runCtx = await resolveTelegramRunIdentityContext(db, binding);

    return db.transaction(async (tx) => {
      // #23924 canonical FOR SHARE lock ordering:
      // chat_endpoints -> issues -> chat_identity_links -> company_memberships
      const [endpoint] = await tx
        .select()
        .from(chatEndpoints)
        .where(
          and(
            eq(chatEndpoints.companyId, binding.companyId),
            eq(chatEndpoints.provider, "telegram"),
            eq(chatEndpoints.assignedAgentId, binding.agentId),
            eq(chatEndpoints.status, "active"),
            ...(binding.endpointId
              ? [eq(chatEndpoints.id, binding.endpointId)]
              : []),
          ),
        )
        .for("share")
        .limit(1);

      if (!endpoint) {
        throw forbidden("No active Telegram bot is assigned to this agent", {
          code: "telegram_endpoint_unavailable",
        });
      }

      const [issue] = await tx
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.id, binding.issueId),
            eq(issues.companyId, binding.companyId),
          ),
        )
        .for("share")
        .limit(1);

      if (!issue) {
        throw forbidden("Task not found for Telegram tool execution", {
          code: "telegram_issue_not_found",
        });
      }

      const [conversation] = await tx
        .select()
        .from(chatConversations)
        .where(
          and(
            eq(chatConversations.companyId, binding.companyId),
            eq(chatConversations.endpointId, endpoint.id),
            eq(chatConversations.issueId, issue.id),
          ),
        )
        .orderBy(desc(chatConversations.updatedAt))
        .limit(1);

      let deliveryId: string | null = null;
      let requesterUserId = runCtx.userId;

      if (conversation && runCtx.sourceMessageId) {
        const [inboundLink] = await tx
          .select({
            deliveryId: chatMessageLinks.deliveryId,
            providerMessageId: chatMessageLinks.providerMessageId,
          })
          .from(chatMessageLinks)
          .where(
            and(
              eq(chatMessageLinks.companyId, binding.companyId),
              eq(chatMessageLinks.endpointId, endpoint.id),
              eq(chatMessageLinks.conversationId, conversation.id),
              eq(chatMessageLinks.direction, "inbound"),
              eq(chatMessageLinks.commentId, runCtx.sourceMessageId),
            ),
          )
          .limit(1);

        let resolvedDeliveryId = inboundLink?.deliveryId ?? null;
        if (!resolvedDeliveryId) {
          const [delivery] = await tx
            .select({ id: chatDeliveries.id })
            .from(chatDeliveries)
            .where(
              and(
                eq(chatDeliveries.companyId, binding.companyId),
                eq(chatDeliveries.endpointId, endpoint.id),
                eq(chatDeliveries.conversationId, conversation.id),
                eq(chatDeliveries.providerEventId, runCtx.sourceMessageId),
              ),
            )
            .limit(1);
          resolvedDeliveryId = delivery?.id ?? null;
        }

        if (resolvedDeliveryId) {
          const [wakeAction] = await tx
            .select()
            .from(chatActions)
            .where(
              and(
                eq(chatActions.companyId, binding.companyId),
                eq(chatActions.endpointId, endpoint.id),
                eq(chatActions.deliveryId, resolvedDeliveryId),
              ),
            )
            .limit(1);
          if (wakeAction) {
            const allowed = await authorizeInboundWakeup(tx, wakeAction);
            if (!allowed) {
              throw forbidden(
                "Telegram inbound wakeup authority is no longer valid",
                { code: "telegram_inbound_authority_revoked" },
              );
            }
          }
          deliveryId = resolvedDeliveryId;
        }
      }

      if (!requesterUserId) {
        throw forbidden(
          "Telegram tools require an accepted responsible user with a linked Telegram account",
          { code: "telegram_responsible_user_required" },
        );
      }

      const [linkRow] = await tx
        .select({
          link: chatIdentityLinks,
          principal: chatExternalPrincipals,
        })
        .from(chatIdentityLinks)
        .innerJoin(
          chatExternalPrincipals,
          and(
            eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
            eq(chatExternalPrincipals.companyId, binding.companyId),
            eq(chatExternalPrincipals.provider, "telegram"),
            ...(endpoint.providerAccountId
              ? [
                  eq(
                    chatExternalPrincipals.providerAccountId,
                    endpoint.providerAccountId,
                  ),
                ]
              : []),
          ),
        )
        .where(
          and(
            eq(chatIdentityLinks.companyId, binding.companyId),
            eq(chatIdentityLinks.endpointId, endpoint.id),
            eq(chatIdentityLinks.paperclipUserId, requesterUserId),
            eq(chatIdentityLinks.status, "linked"),
          ),
        )
        .for("share")
        .limit(1);

      if (!linkRow) {
        throw forbidden(
          "Responsible user does not have a linked Telegram account (/connect required)",
          { code: "telegram_identity_not_linked" },
        );
      }

      const [membership] = await tx
        .select()
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, binding.companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, requesterUserId),
            eq(companyMemberships.status, "active"),
            ne(companyMemberships.membershipRole, "viewer"),
          ),
        )
        .for("share")
        .limit(1);

      if (!membership) {
        throw forbidden(
          "Responsible user must be an active non-viewer company member to use Telegram tools",
          { code: "telegram_membership_required" },
        );
      }

      const botUserId = String(
        endpoint.botExternalId || endpoint.providerAccountId || "",
      );
      if (!/^[1-9][0-9]{0,20}$/.test(botUserId)) {
        throw forbidden("Telegram bot identity is not verified", {
          code: "telegram_bot_unverified",
        });
      }

      let botToken = "";
      let credentialHash = "";
      if (includeCredentials) {
        const creds = await resolveCredentials(endpoint, tx);
        botToken = creds.botToken ?? "";
        if (!botToken) {
          throw forbidden("Telegram bot token is missing", {
            code: "telegram_credentials_missing",
          });
        }
        credentialHash = createHash("sha256").update(botToken).digest("hex");
      }

      const workMode = issue.workMode ?? binding.workMode ?? "standard";
      const revision = computeTelegramAuthorityRevision({
        endpointId: endpoint.id,
        botUserId,
        credentialHash,
        userId: requesterUserId,
        telegramUserId: linkRow.principal.externalId,
        principalId: linkRow.principal.id,
        allowDirectMessages: endpoint.allowDirectMessages,
        allowGroupChats: endpoint.allowGroupChats,
        workMode,
        status: endpoint.status,
      });

      return {
        endpoint,
        issueId: issue.id,
        conversation: conversation ?? null,
        userId: requesterUserId,
        telegramUserId: linkRow.principal.externalId,
        botUserId,
        principalId: linkRow.principal.id,
        deliveryId,
        identityContextId: runCtx.identityContextId,
        revision,
        workMode,
        botToken,
      };
    });
  }

  const unregisterTelegramTaskAuthority = registerTelegramTaskAuthority(
    db,
    (binding) => resolveCore(binding, true),
    async (binding): Promise<TelegramTaskAuthorization> => {
      const { revision: _revision, ...auth } = await resolveCore(
        binding,
        false,
      );
      return auth;
    },
  );

  return { unregisterTelegramTaskAuthority };
}

import { and, eq, gte, ne } from "drizzle-orm";
import {
  agents,
  chatActions,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  companyMemberships,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  isChatProviderEnabled,
  telegramTestMessageSchema,
  type TelegramTestMessageInput,
  type TelegramTestMessageResult,
} from "@paperclipai/shared";
import {
  conflict,
  forbidden,
  notFound,
  tooManyRequests,
  unprocessable,
} from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import { logActivity } from "../../activity-log.js";
import { instanceSettingsService } from "../../instance-settings.js";
import type { CredentialMutationLeaseGuard } from "../../chat-credential-mutation-lease.js";

export type TelegramTestMessageActor = {
  userId: string;
};

type TelegramTestMessageOptions = {
  fetchImpl: typeof globalThis.fetch;
  timeoutMs: number;
  withLock: <T>(
    endpointId: string,
    fn: (lease: CredentialMutationLeaseGuard) => Promise<T>,
  ) => Promise<T>;
  runtimeBotToken: (endpointId: string) => Promise<string | null>;
};

export function telegramTestMessageService(
  db: Db,
  options: TelegramTestMessageOptions,
) {
  return async (
    endpointId: string,
    actor: TelegramTestMessageActor,
    rawInput: TelegramTestMessageInput,
  ): Promise<TelegramTestMessageResult> => {
    const input = telegramTestMessageSchema.parse(rawInput);
    if (
      !isChatProviderEnabled(
        "telegram",
        await instanceSettingsService(db).getExperimental(),
      )
    ) {
      throw forbidden("Telegram bot connector is disabled");
    }

    return options.withLock(endpointId, async (lease) => {
      const [record] = await db
        .select({ endpoint: chatEndpoints, agentName: agents.name })
        .from(chatEndpoints)
        .innerJoin(
          agents,
          and(
            eq(agents.id, chatEndpoints.assignedAgentId),
            eq(agents.companyId, chatEndpoints.companyId),
          ),
        )
        .innerJoin(
          toolConnections,
          and(
            eq(toolConnections.id, chatEndpoints.connectionId),
            eq(toolConnections.companyId, chatEndpoints.companyId),
            eq(toolConnections.enabled, true),
            eq(toolConnections.status, "active"),
          ),
        )
        .where(eq(chatEndpoints.id, endpointId));

      if (!record || record.endpoint.provider !== "telegram") {
        throw notFound("Active Telegram connection not found");
      }
      const endpoint = record.endpoint;
      if (
        !["active", "verifying"].includes(endpoint.status) ||
        !endpoint.providerAccountId ||
        !endpoint.allowDirectMessages
      ) {
        throw conflict(
          "Enable direct messages on an active Telegram connection first",
        );
      }

      const [membership] = await db
        .select({ id: companyMemberships.id })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, endpoint.companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, actor.userId),
            eq(companyMemberships.status, "active"),
            ne(companyMemberships.membershipRole, "viewer"),
          ),
        );
      if (!membership) {
        throw forbidden("An active Paperclip account is required");
      }

      const actionKey = `telegram_test_message:${actor.userId}:${input.requestId}`;
      const [previous] = await db
        .select()
        .from(chatActions)
        .where(
          and(
            eq(chatActions.endpointId, endpointId),
            eq(chatActions.companyId, endpoint.companyId),
            eq(chatActions.providerActionId, actionKey),
          ),
        );
      if (previous) {
        if (previous.status === "processed") {
          return {
            status: "sent",
            telegramUrl:
              typeof previous.result?.telegramUrl === "string"
                ? previous.result.telegramUrl
                : null,
          };
        }
        throw conflict(
          "This test message may already have been sent. Check your Telegram DMs before sending another.",
        );
      }

      const recent = await db
        .select({ id: chatActions.id })
        .from(chatActions)
        .where(
          and(
            eq(chatActions.endpointId, endpointId),
            eq(chatActions.companyId, endpoint.companyId),
            eq(chatActions.kind, "telegram_test_message"),
            gte(chatActions.createdAt, new Date(Date.now() - 60_000)),
          ),
        )
        .limit(5);
      if (recent.length >= 5) {
        throw tooManyRequests(
          "Wait a minute before sending another test message",
        );
      }

      const [linked] = await db
        .select({ telegramUserId: chatExternalPrincipals.externalId })
        .from(chatIdentityLinks)
        .innerJoin(
          chatExternalPrincipals,
          and(
            eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
            eq(chatExternalPrincipals.companyId, chatIdentityLinks.companyId),
          ),
        )
        .where(
          and(
            eq(chatIdentityLinks.companyId, endpoint.companyId),
            eq(chatIdentityLinks.endpointId, endpointId),
            eq(chatIdentityLinks.paperclipUserId, actor.userId),
            eq(chatIdentityLinks.status, "linked"),
            eq(chatExternalPrincipals.provider, "telegram"),
            eq(chatExternalPrincipals.isBot, false),
          ),
        )
        .limit(1);

      const cleanBot = endpoint.botUsername?.replace(/^@/, "").trim() || null;
      if (!linked) {
        throw conflict(
          cleanBot
            ? `Connect your Telegram account first (send /connect to @${cleanBot}) before sending a test message.`
            : "Connect your Telegram account first (send /connect to your bot) before sending a test message.",
        );
      }

      const token = await options.runtimeBotToken(endpointId);
      if (!token) {
        throw conflict(
          "Reconnect this Telegram bot before sending a test message",
        );
      }

      await lease.assertOwned();
      // Persist before dispatch so refresh or retry never replays the DM.
      const [action] = await db
        .insert(chatActions)
        .values({
          companyId: endpoint.companyId,
          endpointId,
          kind: "telegram_test_message",
          providerActionId: actionKey,
          status: "processing",
          payload: {
            userId: actor.userId,
            telegramUserId: linked.telegramUserId,
          },
        })
        .returning();

      const telegramUrl = cleanBot
        ? `https://t.me/${encodeURIComponent(cleanBot)}`
        : null;
      try {
        const response = await options.fetchImpl(
          `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`,
          {
            method: "POST",
            signal: AbortSignal.timeout(options.timeoutMs),
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chat_id: linked.telegramUserId,
              text: `Hi from ${record.agentName} — your Telegram connection to Paperclip is working.`,
            }),
          },
        );
        const result = (await response.json().catch(() => ({}))) as {
          ok?: boolean;
        };
        if (!response.ok || result.ok !== true) {
          throw unprocessable(
            "Telegram could not deliver the test message. Make sure you have started a DM with the bot and try again.",
          );
        }
        await lease.assertOwned();
        await db
          .update(chatActions)
          .set({
            status: "processed",
            result: { telegramUrl },
            updatedAt: new Date(),
          })
          .where(eq(chatActions.id, action!.id));
      } catch (error) {
        await db
          .update(chatActions)
          .set({
            status: "uncertain",
            result: { code: "telegram_test_message_unconfirmed" },
            updatedAt: new Date(),
          })
          .where(eq(chatActions.id, action!.id));
        if (error instanceof Error && error.name === "HttpError") throw error;
        throw unprocessable(
          "Delivery was not confirmed. Check your Telegram DMs before sending another test message.",
        );
      }

      try {
        await logActivity(db, {
          companyId: endpoint.companyId,
          actorType: "user",
          actorId: actor.userId,
          action: "chat_telegram.test_message_sent",
          entityType: "tool_connection",
          entityId: endpoint.connectionId,
          details: { endpointId },
        });
      } catch {
        logger.warn(
          { endpointId },
          "Telegram test message activity could not be recorded",
        );
      }

      return { status: "sent", telegramUrl };
    });
  };
}

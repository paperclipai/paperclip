import { and, eq } from "drizzle-orm";
import type { Attachment } from "chat";
import {
  chatConversations,
  chatExternalPrincipals,
  type Db,
} from "@paperclipai/db";
import { forbidden } from "../../../errors.js";
import type { createChatCredentials } from "../credentials.js";
import type { DbOrTransaction, EndpointRow } from "../runtime-types.js";
import { slackClient, type SlackObject } from "../../connectors/slack-client.js";
import {
  isSlackForwardedAttachment,
  isSlackTransientLookupError,
  prepareSlackForwardedAttachment,
  type SlackForwardedAccessAuthority,
} from "../../connectors/slack-document.js";

export { isSlackForwardedAttachment, isSlackTransientLookupError };

type SlackForwardedBatchContext = {
  authority: SlackForwardedAccessAuthority;
  api: ReturnType<typeof slackClient>;
  botToken: string;
  destinationChannel: string;
};

/**
 * Slack-specific batch helper for post-admission forwarded file ingestion.
 * Resolves the admitted conversation, Slack sender principal, bot token, and
 * cached Slack read client once per attachment batch, while deferring private
 * read-boundary persistence until the attachment is actually retained.
 */
export function createSlackForwardedAttachmentBatch(input: {
  db: Db;
  endpoint: EndpointRow;
  issueId: string;
  resolveCredentials: ReturnType<typeof createChatCredentials>["resolveCredentials"];
  fetchImpl: typeof fetch;
  authorizeBatch: () => Promise<{
    conversation: typeof chatConversations.$inferSelect;
    principalId: string | null;
  }>;
}) {
  let batchContextPromise: Promise<SlackForwardedBatchContext> | null = null;

  const resolveContext = (): Promise<SlackForwardedBatchContext> => {
    if (batchContextPromise) return batchContextPromise;
    const pending = (async (): Promise<SlackForwardedBatchContext> => {
      const admitted = await input.authorizeBatch();
      if (!admitted.principalId || !input.endpoint.providerAccountId) {
        throw forbidden("Slack sender is unavailable for forwarded file access");
      }
      const [principal] = await input.db
        .select({
          id: chatExternalPrincipals.id,
          externalId: chatExternalPrincipals.externalId,
        })
        .from(chatExternalPrincipals)
        .where(
          and(
            eq(chatExternalPrincipals.companyId, input.endpoint.companyId),
            eq(chatExternalPrincipals.id, admitted.principalId),
            eq(chatExternalPrincipals.provider, "slack"),
            eq(
              chatExternalPrincipals.providerAccountId,
              input.endpoint.providerAccountId,
            ),
            eq(chatExternalPrincipals.isBot, false),
          ),
        )
        .limit(1);
      if (!principal) {
        throw forbidden("Slack sender is no longer available");
      }
      const credentials = await input.resolveCredentials(
        input.endpoint,
        input.db,
        ["botToken"],
      );
      if (!credentials.botToken) {
        throw forbidden("Slack bot credential is unavailable");
      }
      const rawApi = slackClient(credentials.botToken, input.fetchImpl);
      const readCache = new Map<string, Promise<SlackObject>>();
      const cachedApi: ReturnType<typeof slackClient> = (
        method: string,
        args: SlackObject = {},
      ) => {
        if (
          method === "users.info" ||
          method === "conversations.info" ||
          method === "conversations.members"
        ) {
          const key = `${method}:${JSON.stringify(args)}`;
          const existing = readCache.get(key);
          if (existing) return existing;
          const request = rawApi(method, args).catch((error) => {
            readCache.delete(key);
            throw error;
          });
          readCache.set(key, request);
          return request;
        }
        return rawApi(method, args);
      };
      return {
        authority: {
          endpoint: input.endpoint,
          issueId: input.issueId,
          conversation: admitted.conversation,
          principalId: principal.id,
          slackUserId: principal.externalId,
        },
        api: cachedApi,
        botToken: credentials.botToken,
        destinationChannel:
          admitted.conversation.externalConversationId.replace(/^slack:/, ""),
      };
    })().catch((error) => {
      batchContextPromise = null;
      throw error;
    });
    batchContextPromise = pending;
    return pending;
  };

  return {
    prepareAttachment: (
      attachment: Attachment,
    ): Promise<{
      attachment: Attachment;
      commitBoundary: (targetDb?: DbOrTransaction) => Promise<void>;
    }> =>
      prepareSlackForwardedAttachment({
        db: input.db,
        attachment,
        resolveContext,
        fetchImpl: input.fetchImpl,
      }),
  };
}

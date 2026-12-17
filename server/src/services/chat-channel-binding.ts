import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  chatConversations,
  chatEndpoints,
  chatPublications,
} from "@paperclipai/db";
import type {
  ChatProvider,
  ChatPublicationState,
  ExternalChannelBindingSummary,
} from "@paperclipai/shared";
import { chatProviderConversationUrl } from "./chat-provider-links.js";

const bindingSummaryColumns = {
  conversationId: chatConversations.id,
  externalLabel: chatConversations.externalLabel,
  providerUrl: chatConversations.providerUrl,
  isDirectMessage: chatConversations.isDirectMessage,
  externalThreadId: chatConversations.externalThreadId,
  endpointId: chatEndpoints.id,
  provider: chatEndpoints.provider,
  botDisplayName: chatEndpoints.botDisplayName,
  botUsername: chatEndpoints.botUsername,
  publicationState: chatPublications.state,
};

interface BindingSummaryRow {
  conversationId: string;
  externalLabel: string;
  providerUrl: string | null;
  isDirectMessage: boolean;
  externalThreadId: string;
  endpointId: string;
  provider: ChatProvider;
  botDisplayName: string | null;
  botUsername: string | null;
  publicationState: ChatPublicationState | null;
}

export interface ExternalChannelBindingWithEndpointAuth {
  binding: ExternalChannelBindingSummary;
  endpoint: {
    id: string;
    companyId: string;
    connectionId: string;
    assignedAgentId: string;
  };
}

function toExternalChannelBindingSummary(
  row: BindingSummaryRow,
): ExternalChannelBindingSummary {
  // Retained Telegram DM URLs may predate the private-chat link correction.
  // Task banners and issue-detail bindings must open the current configured
  // bot, not the human username, without rewriting historical source evidence.
  const externalUrl =
    row.provider === "telegram" && row.isDirectMessage
      ? chatProviderConversationUrl({
          provider: "telegram",
          botUsername: row.botUsername,
          threadId: row.externalThreadId,
          providerMessageId: "",
          raw: { chat: { type: "private" } },
        })
      : row.providerUrl;
  return {
    endpointId: row.endpointId,
    provider: row.provider,
    botLabel: row.botDisplayName,
    externalLabel: row.externalLabel,
    externalUrl,
    conversationId: row.conversationId,
    publicationState: row.publicationState ?? null,
    assignedAgentLocked: true,
  };
}

/**
 * Derive the task-facing chat binding from durable Paperclip records. The
 * company predicate is intentionally part of the lookup so callers cannot use
 * a globally unique task id as a cross-company discovery oracle.
 */
export async function getExternalChannelBindingSummary(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<ExternalChannelBindingSummary | null> {
  const row = await db
    .select(bindingSummaryColumns)
    .from(chatConversations)
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.companyId, chatConversations.companyId),
        eq(chatEndpoints.id, chatConversations.endpointId),
      ),
    )
    .leftJoin(
      chatPublications,
      and(
        eq(chatPublications.companyId, chatConversations.companyId),
        eq(chatPublications.conversationId, chatConversations.id),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.issueId, issueId),
      ),
    )
    .orderBy(desc(chatPublications.createdAt), desc(chatConversations.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  return row ? toExternalChannelBindingSummary(row) : null;
}

/**
 * Single-query variant for the task chat-binding read route: fetches the
 * narrowed binding summary alongside the minimal endpoint authorization
 * coordinates (companyId, connectionId, assignedAgentId) in one round-trip.
 */
export async function getExternalChannelBindingWithEndpointAuth(
  db: Db,
  issueId: string,
  companyId?: string,
): Promise<ExternalChannelBindingWithEndpointAuth | null> {
  const predicate = companyId
    ? and(
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.issueId, issueId),
      )
    : eq(chatConversations.issueId, issueId);

  const row = await db
    .select({
      ...bindingSummaryColumns,
      endpointCompanyId: chatEndpoints.companyId,
      endpointConnectionId: chatEndpoints.connectionId,
      endpointAssignedAgentId: chatEndpoints.assignedAgentId,
    })
    .from(chatConversations)
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.companyId, chatConversations.companyId),
        eq(chatEndpoints.id, chatConversations.endpointId),
      ),
    )
    .leftJoin(
      chatPublications,
      and(
        eq(chatPublications.companyId, chatConversations.companyId),
        eq(chatPublications.conversationId, chatConversations.id),
      ),
    )
    .where(predicate)
    .orderBy(desc(chatPublications.createdAt), desc(chatConversations.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!row) return null;
  return {
    binding: toExternalChannelBindingSummary(row),
    endpoint: {
      id: row.endpointId,
      companyId: row.endpointCompanyId,
      connectionId: row.endpointConnectionId,
      assignedAgentId: row.endpointAssignedAgentId,
    },
  };
}

import { and, eq } from "drizzle-orm";
import { chatConversations, chatEndpointResources, type Db } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import { buildChatCommunicationGuidance } from "../chat-communication-guidance.js";
import type { SlackTaskAuthority } from "./slack-authority.js";
import type { SlackObject } from "./slack-client.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Persist the task association in the same transaction as its delivery receipt. */
export async function bindSlackOutboundConversation(
  tx: Transaction,
  authority: SlackTaskAuthority,
  input: { name: string; args: SlackObject; receipt: SlackObject; channel: SlackObject },
): Promise<string | undefined> {
  if (input.name !== "slack_post_message" || input.args.thread_ts) return undefined;
  const { channel, ts } = input.receipt;
  if (typeof channel !== "string" || typeof ts !== "string" || !channel || !ts)
    throw conflict("Slack did not return a root message receipt");
  if (channel !== input.args.channel)
    throw conflict("Slack returned a receipt for another channel");
  const [resource] = await tx.select().from(chatEndpointResources).where(and(
    eq(chatEndpointResources.companyId, authority.endpoint.companyId),
    eq(chatEndpointResources.endpointId, authority.endpoint.id),
    eq(chatEndpointResources.providerResourceId, channel),
  )).limit(1);
  const externalConversationId = `slack:${channel}`;
  const externalThreadId = `slack:${channel}:${ts}`;
  const isDirectMessage = input.channel.is_im === true;
  await tx.insert(chatConversations).values({
    companyId: authority.endpoint.companyId,
    endpointId: authority.endpoint.id,
    resourceId: resource?.id ?? null,
    issueId: authority.issueId,
    externalConversationId,
    externalThreadId,
    externalLabel: resource?.label ?? String(input.channel.name ?? channel),
    providerUrl: `https://app.slack.com/client/${authority.endpoint.providerAccountId}/${channel}/thread/${channel}-${ts}`,
    isDirectMessage,
    communicationGuidance: buildChatCommunicationGuidance({
      provider: "slack", isDirectMessage,
      communicationInstructions: authority.endpoint.communicationInstructions,
    }),
    state: "active",
    lastActivityAt: new Date(),
  }).onConflictDoNothing({ target: [
    chatConversations.endpointId, chatConversations.externalConversationId,
    chatConversations.externalThreadId, chatConversations.sessionGeneration,
  ] });
  const [conversation] = await tx.select().from(chatConversations).where(and(
    eq(chatConversations.companyId, authority.endpoint.companyId),
    eq(chatConversations.endpointId, authority.endpoint.id),
    eq(chatConversations.externalConversationId, externalConversationId),
    eq(chatConversations.externalThreadId, externalThreadId),
    eq(chatConversations.sessionGeneration, 1),
  ));
  if (!conversation || conversation.issueId !== authority.issueId)
    throw conflict("The Slack root thread is already bound to another task");
  return conversation.id;
}

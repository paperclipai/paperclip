import { and, eq } from "drizzle-orm";
import {
  chatConversations,
  chatEndpointResources,
  issues,
  type Db,
} from "@paperclipai/db";
import { buildChatCommunicationGuidance } from "../chat-communication-guidance.js";
import type { SlackTaskAuthority } from "./slack-authority.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type SlackThreadBinding =
  | { state: "bound"; threadTs: string }
  | {
      state: "not_bound";
      reason:
        | "direct_message"
        | "missing_receipt"
        | "task_has_other_thread"
        | "thread_owned_by_another_task";
    };

export async function bindSlackThread(
  tx: Tx,
  authority: Pick<SlackTaskAuthority, "endpoint" | "issueId">,
  input: { channel: unknown; ts: unknown; threadTs: unknown },
): Promise<SlackThreadBinding> {
  const { endpoint, issueId } = authority;
  const channel = typeof input.channel === "string" ? input.channel : null;
  const threadTs =
    typeof input.threadTs === "string"
      ? input.threadTs
      : typeof input.ts === "string"
        ? input.ts
        : null;
  if (!channel || !threadTs)
    return { state: "not_bound", reason: "missing_receipt" };
  if (!/^[CG]/.test(channel))
    return { state: "not_bound", reason: "direct_message" };
  const externalConversationId = `slack:${channel}`;
  const externalThreadId = `slack:${channel}:${threadTs}`;
  const bound = { state: "bound", threadTs } as const;
  await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.companyId, endpoint.companyId), eq(issues.id, issueId)))
    .for("update");
  const owned = await tx
    .select({
      externalConversationId: chatConversations.externalConversationId,
      externalThreadId: chatConversations.externalThreadId,
    })
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.companyId, endpoint.companyId),
        eq(chatConversations.endpointId, endpoint.id),
        eq(chatConversations.issueId, issueId),
      ),
    );
  if (
    owned.some(
      (row) =>
        row.externalConversationId === externalConversationId &&
        row.externalThreadId === externalThreadId,
    )
  )
    return bound;
  if (owned.length > 0)
    return { state: "not_bound", reason: "task_has_other_thread" };
  const [resource] = await tx
    .select({ id: chatEndpointResources.id, label: chatEndpointResources.label })
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.companyId, endpoint.companyId),
        eq(chatEndpointResources.endpointId, endpoint.id),
        eq(chatEndpointResources.type, "channel"),
        eq(chatEndpointResources.providerResourceId, channel),
      ),
    );
  const [created] = await tx
    .insert(chatConversations)
    .values({
      companyId: endpoint.companyId,
      endpointId: endpoint.id,
      resourceId: resource?.id ?? null,
      issueId,
      externalConversationId,
      externalThreadId,
      sessionGeneration: 1,
      externalLabel: resource?.label ?? externalConversationId,
      isDirectMessage: false,
      communicationGuidance: buildChatCommunicationGuidance({
        provider: "slack",
        isDirectMessage: false,
        communicationInstructions: endpoint.communicationInstructions,
      }),
      state: "active",
      lastActivityAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: chatConversations.id });
  return created
    ? bound
    : { state: "not_bound", reason: "thread_owned_by_another_task" };
}

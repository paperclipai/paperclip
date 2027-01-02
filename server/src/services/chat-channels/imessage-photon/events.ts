import { photonIntakeAfter } from "./setup.js";
import { photonStateFor, PHOTON_EXTERNAL_STATE } from "./external-store.js";
import { credentialFingerprint } from "../credential-fingerprint.js";
import { notifyChatReceiver } from "../runtime/receiver-work-notifications.js";
import { createPhotonInteractionResponses, type PhotonInteractionResponsesOptions } from "./interaction-responses.js";
import type { EndpointRow, DbTransaction, RuntimeContext, LifecycleRuntimeFence, EndpointRecord } from "../../chat-channels/runtime-types.js";
import { PhotonError, photonFailure } from "../../photon/cloud.js";
import { PhotonChatAdapter, fromPhotonReaction, photonThreadId } from "../../photon/adapter.js";
import type { LiveEvent as PhotonEvent } from "@photon-ai/advanced-imessage";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatEndpointResources, chatEndpoints, toolConnections } from "@paperclipai/db";
import type { ChatSdkCallbackEvent, ChatSdkMessageCallbackEvent } from "../../chat-sdk-runtime.js";
import type { ReactionEvent } from "chat";

type PhotonEventsOptions = PhotonInteractionResponsesOptions & {
  runtimeCallbackRecord: (endpointId: string, context: RuntimeContext, statuses: EndpointRow["status"][]) => Promise<EndpointRecord | null>;
  runtimeCallbackEndpoint: (tx: DbTransaction, endpointId: string, context: LifecycleRuntimeFence, statuses: EndpointRow["status"][]) => Promise<EndpointRow | null>;
  invalidateRuntime: (endpointId: string) => Promise<boolean>;
  ownsRetiringRuntime: (endpointId: string, context: RuntimeContext) => boolean;
  renewDiscordGatewayOwnershipForMessageAdmission: (tx: DbTransaction, endpointId: string, context: RuntimeContext) => Promise<{ kind: "owned" | "lost" }>;
  handleSdkMessage: (event: ChatSdkMessageCallbackEvent, runtimeContext?: RuntimeContext, messageOptions?: { receiptReactionSupported?: boolean; slackSlashControl?: boolean }) => Promise<void>;
  handleReaction?: (event: ChatSdkCallbackEvent<ReactionEvent>, runtimeContext: RuntimeContext) => Promise<void>;
};

export function createPhotonEvents(db: Db, options: PhotonEventsOptions) {
  const { runtimeCallbackRecord, runtimeCallbackEndpoint, invalidateRuntime, renewDiscordGatewayOwnershipForMessageAdmission, handleSdkMessage, handleReaction } = options;
  const { processPhotonResponse } = createPhotonInteractionResponses(db, options);

  /** The durable operator ingress fence accepts only cleanup of this exact local owner.
   * This grants no admission, publication, lease or credential-removal authority. */
  async function retiredLocalFailure(expected: EndpointRow, context: RuntimeContext, localOnly: boolean) {
    if (!localOnly || expected.provider !== "imessage-photon" || !options.ownsRetiringRuntime(expected.id, context))
      return { kind: "obsolete" as const };
    return db.transaction(async tx => {
      const [endpoint] = await tx.select().from(chatEndpoints).where(and(
        eq(chatEndpoints.id, expected.id), eq(chatEndpoints.companyId, expected.companyId),
      )).for("no key update");
      if (!endpoint || endpoint.provider !== "imessage-photon" || endpoint.connectionId !== expected.connectionId
        || endpoint.publicId !== expected.publicId) return { kind: "obsolete" as const };
      const generation = Number((endpoint.setup as { runtimeGeneration?: number }).runtimeGeneration ?? 0);
      const expectedGeneration = Number((expected.setup as { runtimeGeneration?: number }).runtimeGeneration ?? 0);
      if (expectedGeneration !== context.generation || !Number.isSafeInteger(generation)
        || !(endpoint.status === "paused" && generation === context.generation
          || endpoint.status === "archived" && generation === context.generation + 1)) return { kind: "obsolete" as const };
      const [connection] = await tx.select().from(toolConnections).where(and(
        eq(toolConnections.companyId, expected.companyId), eq(toolConnections.id, expected.connectionId),
      )).for("share");
      if (!connection || connection.enabled || connection.status !== (endpoint.status === "paused" ? "disabled" : "archived")
        || credentialFingerprint(connection.credentialSecretRefs) !== context.credentialFingerprint) return { kind: "obsolete" as const };
      // A retained external handoff has its own durable cleanup owner. Missing
      // state only classifies this captured local-only allocation; it is never
      // evidence of physical closure (the receiver supplies that after joining).
      if (await photonStateFor(tx, { companyId: expected.companyId, endpointId: expected.id }).read(PHOTON_EXTERNAL_STATE) !== null
        || !options.ownsRetiringRuntime(expected.id, context)) return { kind: "obsolete" as const };
      return { kind: "retired-local" as const };
    });
  }

  async function handlePhotonFailure(
    endpointId: string,
    error: unknown,
    context: RuntimeContext,
  ) {
    if (error instanceof PhotonError && error.code === "attachment_not_ready")
      return;
    error = photonFailure(error);
    const fatal =
      error instanceof PhotonError &&
      [
        "credentials",
        "line_unavailable",
        "history_gap",
        "invalid_response",
      ].includes(error.code);
    const message =
      error instanceof PhotonError
        ? error.message
        : "Photon connection interrupted; reconnecting";
    const responsibility = await db.transaction(async (tx) => {
      const endpoint = await runtimeCallbackEndpoint(tx, endpointId, context, [
        "verifying",
        "active",
        "attention",
      ]);
      if (!endpoint) return { kind: "obsolete" as const };
      await notifyChatReceiver(tx, endpoint);
      await tx
        .update(chatEndpoints)
        .set({
          status: "attention",
          healthMessage: message,
          lastError: message,
          updatedAt: new Date(),
        })
        .where(eq(chatEndpoints.id, endpointId));
      if (fatal)
        await tx
          .update(toolConnections)
          .set({
            enabled: false,
            healthStatus: "error",
            healthMessage: message,
          })
          .where(eq(toolConnections.id, endpoint.connectionId));
      return { kind: "recorded" as const };
    });
    // Retirement is queued outside the receiver callback to avoid self-joining.
    void invalidateRuntime(endpointId).catch(() => undefined);
    return responsibility;
  }

  async function handlePhotonEvent(
    endpointId: string,
    event: PhotonEvent,
    context: RuntimeContext,
  ) {
    const record = await runtimeCallbackRecord(endpointId, context, [
      "verifying",
      "active",
      "attention",
    ]);
    if (!record)
      throw new Error("Photon receiver no longer owns this endpoint");
    // Cloud custody can survive a same-generation pause/resume. Use the
    // authorized endpoint's CURRENT policy, never its older sealed binding.
    const occurredAt = new Date(event.occurredAt).getTime();
    if (!Number.isFinite(occurredAt))
      throw new PhotonError("invalid_response", "Photon event timestamp is invalid");
    const intakeAfter = photonIntakeAfter(record.endpoint);
    if (!Number.isFinite(intakeAfter))
      throw new PhotonError("invalid_response", "Photon intake boundary is invalid");
    // A fulfilled no-effect admission still lets the ordinary external owner
    // durably checkpoint this sequence and the normal caller ACK its delivery.
    // Membership is control state, not useful input. Replay it even across a
    // pause boundary so removals and re-additions remain ordered and recoverable.
    if (event.type !== "group.changed" && occurredAt < intakeAfter) return;
    const adapter = context.endpointRuntime!.getProviderAdapter();
    if (!(adapter instanceof PhotonChatAdapter))
      throw new Error("Photon adapter unavailable");
    if (adapter.authentication.identity.allocation === "shared" && event.type === "group.changed") return;
    if (
      event.type === "group.changed" &&
      (event.change.type === "participantRemoved" ||
        event.change.type === "participantLeft") &&
      event.change.participant.address === record.endpoint.botExternalId
    ) {
      const removedThreadId = photonThreadId({
        lineId: adapter.authentication.identity.lineId,
        chatGuid: event.chatGuid,
        isGroup: true,
      });
      await db.transaction(async (tx) => {
        if (
          !(await runtimeCallbackEndpoint(tx, endpointId, context, [
            "verifying",
            "active",
          ]))
        )
          throw new Error("Photon receiver is no longer current");
        if (
          (
            await renewDiscordGatewayOwnershipForMessageAdmission(
              tx,
              endpointId,
              context,
            )
          ).kind !== "owned"
        )
          throw new Error("Photon receiver lease was replaced");
        // Removal can be the first retained event after activation. Preserve a
        // tombstone even when the group has never been discovered locally.
        await tx
          .insert(chatEndpointResources)
          .values({
            companyId: record.endpoint.companyId,
            endpointId,
            providerResourceId: removedThreadId,
            type: "group_chat",
            label: "Unavailable iMessage group",
            enabled: false,
            availability: "unavailable",
            metadata: { photonRemoved: true },
          })
          .onConflictDoUpdate({
            target: [
              chatEndpointResources.endpointId,
              chatEndpointResources.type,
              chatEndpointResources.providerResourceId,
            ],
            set: {
              availability: "unavailable",
              metadata: sql`jsonb_set(${chatEndpointResources.metadata}, '{photonRemoved}', 'true'::jsonb)`,
              updatedAt: new Date(),
            },
          });
      });
      await adapter.endTyping(removedThreadId);
      return;
    }
    const groupIdentity = photonThreadId({ lineId: adapter.authentication.identity.lineId, chatGuid: event.chatGuid, isGroup: true });
    const removedGroup = await db.select({ metadata: chatEndpointResources.metadata }).from(chatEndpointResources).where(and(eq(chatEndpointResources.companyId, record.endpoint.companyId), eq(chatEndpointResources.endpointId, endpointId), eq(chatEndpointResources.providerResourceId, groupIdentity))).limit(1).then((rows) => rows[0]);
    const readded = event.type === "group.changed" && event.change.type === "participantAdded" && event.change.participant.address === record.endpoint.botExternalId;
    // Late events from a removed chat must still advance recovery without a
    // now-forbidden chat lookup holding every other conversation behind them.
    if (removedGroup?.metadata.photonRemoved === true && !readded) return;
    const chat = await adapter.withClient(client => client.chats
      .get(event.chatGuid)
      .catch((error) => {
        throw photonFailure(error);
      }));
    if (chat.guid !== event.chatGuid || chat.service !== "iMessage" || (chat.isGroup && adapter.authentication.identity.allocation === "shared")) return;
    const threadId = photonThreadId({
      lineId: adapter.authentication.identity.lineId,
      chatGuid: chat.guid,
      isGroup: chat.isGroup,
    });
    const removed =
      event.type === "group.changed" &&
      (event.change.type === "participantRemoved" ||
        event.change.type === "participantLeft") &&
      event.change.participant.address === record.endpoint.botExternalId;
    const available = await db.transaction(async (tx) => {
      if (
        !(await runtimeCallbackEndpoint(tx, endpointId, context, [
          "verifying",
          "active",
        ]))
      )
        throw new Error("Photon receiver is no longer current");
      const ownership = await renewDiscordGatewayOwnershipForMessageAdmission(
        tx,
        endpointId,
        context,
      );
      if (ownership.kind !== "owned")
        throw new Error("Photon receiver lease was replaced");
      const existing = await tx
        .select()
        .from(chatEndpointResources)
        .where(
          and(
            eq(chatEndpointResources.endpointId, endpointId),
            eq(chatEndpointResources.providerResourceId, threadId),
            eq(
              chatEndpointResources.type,
              chat.isGroup ? "group_chat" : "direct_message",
            ),
          ),
        )
        .then((rows) => rows[0]);
      const added =
        event.type === "group.changed" &&
        event.change.type === "participantAdded" &&
        event.change.participant.address === record.endpoint.botExternalId;
      const stillRemoved =
        removed || (existing?.metadata.photonRemoved === true && !added);
      const availability =
        stillRemoved || chat.isArchived ? "unavailable" : "available";
      const metadata = {
        photonRemoved: stillRemoved,
        participants: chat.participants
          .slice(0, 256)
          .map((p) => ({ address: p.address, service: p.service })),
      };
      const label = (
        chat.displayName || chat.participants.map((p) => p.address).join(", ")
      ).slice(0, 512);
      await tx
        .insert(chatEndpointResources)
        .values({
          companyId: record.endpoint.companyId,
          endpointId,
          providerResourceId: threadId,
          type: chat.isGroup ? "group_chat" : "direct_message",
          label,
          enabled: !chat.isGroup,
          availability,
          metadata,
        })
        .onConflictDoUpdate({
          target: [
            chatEndpointResources.endpointId,
            chatEndpointResources.type,
            chatEndpointResources.providerResourceId,
          ],
          set: { label, availability, metadata, updatedAt: new Date() },
        });
      return availability === "available";
    });
    if (!available) return;
    if (
      !event.isFromMe &&
      (await processPhotonResponse(
        record.endpoint,
        event,
        threadId,
        adapter,
        context,
      ))
    )
      return;
    if (event.type === "message.received" && !event.isFromMe) {
      await handleSdkMessage(
        {
          provider: "imessage-photon",
          endpointId,
          thread: context.endpointRuntime!.thread(threadId),
          message: adapter.normalize(event.message, chat),
          trigger: chat.isGroup ? "unaddressed_message" : "direct_message",
        },
        context,
      );
      return;
    }
    if (
      (event.type === "message.reactionAdded" ||
        event.type === "message.reactionRemoved") &&
      !event.isFromMe &&
      handleReaction
    ) {
      const mapped = fromPhotonReaction(event.reaction);
      const address = event.actor?.address ?? "";
      const service = event.actor?.service;
      if (!mapped || !address || service !== "iMessage") return;
      await handleReaction(
        {
          provider: "imessage-photon",
          endpointId,
          event: {
            adapter,
            thread: context.endpointRuntime!.thread(threadId),
            threadId,
            messageId: event.messageGuid,
            emoji: { name: mapped.name } as ReactionEvent["emoji"],
            rawEmoji: mapped.rawEmoji,
            added: event.type === "message.reactionAdded",
            user: {
              userId: `${service}:${address}`,
              userName: address,
              fullName: address,
              isBot: false,
              isMe: false,
            },
            raw: event,
          },
        },
        context,
      );
    }
  }
  return { handlePhotonFailure, handlePhotonEvent, retiredLocalFailure };
}

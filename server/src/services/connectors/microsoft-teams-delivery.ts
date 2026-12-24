import { chatActions, type Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { forbidden } from "../../errors.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import { authorizeMicrosoftTeamsConversation } from "./microsoft-teams-access.js";
import type {
  MicrosoftTeamsTaskAuthority,
  MicrosoftTeamsTaskBinding,
} from "./microsoft-teams-authority.js";
import {
  teamsObject,
  type MicrosoftTeamsClient,
} from "./microsoft-teams-client.js";
import { publicTeamsActionDeliveryState } from "./microsoft-teams-tool-file-consent.js";
import { reconcileMicrosoftTeamsToolUploadAction } from "./microsoft-teams-tool-file-recovery.js";
import { sanitizePublicTeamsReceipt } from "./microsoft-teams-writes.js";

/**
 * Reconciliation is strictly read-only. Missing Graph evidence never proves
 * non-delivery and never authorizes resending with a new idempotency key.
 */
export async function microsoftTeamsDelivery(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
  authority: MicrosoftTeamsTaskAuthority,
  client: MicrosoftTeamsClient,
  actionId: string,
) {
  let [action] = await db
    .select()
    .from(chatActions)
    .where(
      and(
        eq(chatActions.id, actionId),
        eq(chatActions.companyId, binding.companyId),
        eq(chatActions.endpointId, authority.endpoint.id),
        eq(chatActions.kind, "teams_tool_write"),
        sql`${chatActions.payload}->>'userId' = ${authority.userId}`,
        sql`${chatActions.payload}->'binding'->>'issueId' = ${binding.issueId}`,
      ),
    );
  if (!action) {
    throw forbidden(
      "Microsoft Teams delivery does not belong to this requester's task",
    );
  }

  if (
    action.status === "processing" &&
    Date.now() - action.updatedAt.getTime() > 5 * 60_000
  ) {
    const [stale] = await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      return tx
        .update(chatActions)
        .set({ status: "uncertain", updatedAt: new Date() })
        .where(
          and(
            eq(chatActions.id, action.id),
            eq(chatActions.status, "processing"),
            eq(chatActions.updatedAt, action.updatedAt),
          ),
        )
        .returning();
    });
    if (stale) action = stale;
  }

  const args = teamsObject(action.payload.args);
  if (
    action.status === "uncertain" &&
    action.payload.name === "teams_post_message" &&
    typeof args.conversation === "string" &&
    typeof args.idempotencyKey === "string"
  ) {
    // When Graph RSC is available for a channel or group chat, check whether a
    // recent bot message carries the stamped channelData/idempotency marker.
    const authorized = await authorizeMicrosoftTeamsConversation(
      db,
      authority,
      client,
      args.conversation,
    ).catch(() => null);
    if (authorized) {
      let recentMessages: Record<string, unknown>[] = [];
      if (authorized.surface === "channel" && authorized.channelContext) {
        const page = await (typeof args.replyToId === "string"
          ? client.listGraphChannelReplies({
              aadGroupId: authorized.channelContext.teamId,
              channelId: authorized.channelContext.channelId,
              messageId: args.replyToId,
              top: 50,
            })
          : client.listGraphChannelMessages({
              aadGroupId: authorized.channelContext.teamId,
              channelId: authorized.channelContext.channelId,
              top: 50,
            })
        ).catch(() => null);
        recentMessages = page?.messages ?? [];
      } else if (authorized.surface === "groupChat") {
        const page = await client
          .listGraphChatMessages({ chatId: authorized.id, top: 50 })
          .catch(() => null);
        recentMessages = page?.messages ?? [];
      }
      const match = recentMessages.find((msg) => {
        const from = teamsObject(msg.from);
        const app = teamsObject(from.application);
        const channelData = teamsObject(msg.channelData);
        return (
          typeof app.id === "string" &&
          app.id.toLowerCase() === authority.botAppId.toLowerCase() &&
          channelData.paperclipIdempotencyKey === args.idempotencyKey
        );
      });
      if (match && typeof match.id === "string") {
        const receipt = {
          conversation: authorized.id,
          messageId: match.id,
          reconciled: true,
        };
        const [settled] = await db.transaction(async (tx) => {
          await notifyChatPublicationWork(tx);
          return tx
            .update(chatActions)
            .set({ status: "processed", result: receipt, updatedAt: new Date() })
            .where(
              and(
                eq(chatActions.id, action.id),
                inArray(chatActions.status, ["uncertain", "processing"]),
              ),
            )
            .returning();
        });
        if (settled) action = settled;
      }
    }
  }

  if (action.payload.name === "teams_upload_file") {
    action = await reconcileMicrosoftTeamsToolUploadAction(
      db,
      authority,
      client,
      action,
    );
  }

  const state = publicTeamsActionDeliveryState(action);
  return {
    actionId: action.id,
    state,
    receipt: sanitizePublicTeamsReceipt(action.result),
    ...(state === "uncertain"
      ? {
          instruction:
            "Delivery remains uncertain. No duplicate was sent. Inspect Microsoft Teams and resolve the receipt before attempting another operation; never retry with a new idempotency key.",
        }
      : state === "awaiting_consent"
        ? {
            instruction:
              "Consent card sent to 1:1 DM. File bytes are uploaded to OneDrive only after the recipient clicks Allow in Microsoft Teams.",
          }
        : {}),
  };
}

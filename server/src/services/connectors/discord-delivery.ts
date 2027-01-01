import { chatActions, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { forbidden } from "../../errors.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import type {
  DiscordTaskAuthority,
  DiscordTaskBinding,
} from "./discord-authority.js";
import { discordObject, type DiscordClient } from "./discord-client.js";

/**
 * Reconciliation is strictly read-only. Missing Discord evidence never proves
 * non-delivery and never authorizes resending with a new idempotency key.
 */
export async function discordDelivery(
  db: Db,
  binding: DiscordTaskBinding,
  authority: DiscordTaskAuthority,
  _client: DiscordClient,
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
        eq(chatActions.kind, "discord_tool_write"),
        sql`${chatActions.payload}->>'userId' = ${authority.userId}`,
        sql`${chatActions.payload}->'binding'->>'issueId' = ${binding.issueId}`,
      ),
    );
  if (!action) {
    throw forbidden(
      "Discord delivery does not belong to this requester's task",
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

  const state =
    action.status === "processed"
      ? "delivered"
      : action.status === "failed"
        ? "failed"
        : action.status === "uncertain"
          ? "uncertain"
          : "queued";

  return {
    actionId: action.id,
    state,
    receipt: discordObject(action.result),
    ...(state === "uncertain"
      ? {
          instruction:
            "Delivery remains uncertain. No duplicate was sent. Inspect Discord and resolve the receipt before attempting another operation; never retry with a new idempotency key.",
        }
      : {}),
  };
}

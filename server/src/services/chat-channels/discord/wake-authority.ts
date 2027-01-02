import { forbidden } from "../../../errors.js";
import { discordMessageMeetsMentionRequirement } from "./messages.js";
import type { EndpointRow } from "../runtime-types.js";
import type { chatConversations, chatDeliveries } from "@paperclipai/db";

type DiscordDeliveryEvent =
  (typeof chatDeliveries.$inferSelect)["normalizedEvent"];

export function discordDeliveryMeetsMentionRequirement(
  endpoint: Pick<EndpointRow, "requireAtMention"> &
    Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  event: DiscordDeliveryEvent,
  isDirectMessage?: boolean,
): boolean {
  const conversation = event.conversation as
    | {
        externalThreadId?: unknown;
        isDirectMessage?: boolean;
      }
    | undefined;
  const message = event.message as
    | {
        providerMessageId?: unknown;
        mentionedBot?: boolean;
        text?: unknown;
      }
    | undefined;
  return discordMessageMeetsMentionRequirement(
    endpoint,
    {
      id:
        typeof conversation?.externalThreadId === "string"
          ? conversation.externalThreadId
          : "",
      isDM: isDirectMessage ?? conversation?.isDirectMessage === true,
    },
    event.trigger === "mention" ? "mention" : "subscribed_message",
    {
      id:
        typeof message?.providerMessageId === "string"
          ? message.providerMessageId
          : "",
      isMention: message?.mentionedBot === true,
      ...(typeof message?.text === "string" ? { text: message.text } : {}),
    },
  );
}

export function assertDiscordWakeMention(
  endpoint: EndpointRow,
  conversation: Pick<
    typeof chatConversations.$inferSelect,
    "isDirectMessage"
  >,
  delivery: Pick<typeof chatDeliveries.$inferSelect, "normalizedEvent">,
): void {
  if (
    !discordDeliveryMeetsMentionRequirement(
      endpoint,
      delivery.normalizedEvent,
      conversation.isDirectMessage,
    )
  ) {
    throw forbidden("Message did not @mention the bot", {
      code: "chat_action_authorization_changed",
    });
  }
}

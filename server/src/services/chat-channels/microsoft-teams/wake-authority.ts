import { forbidden } from "../../../errors.js";
import { teamsMessageMeetsMentionRequirement } from "./messages.js";
import type { EndpointRow } from "../runtime-types.js";
import type { chatConversations, chatDeliveries } from "@paperclipai/db";

type TeamsDeliveryEvent = typeof chatDeliveries.$inferSelect["normalizedEvent"];

export function teamsDeliveryMeetsMentionRequirement(
  endpoint: Pick<EndpointRow, "requireAtMention"> &
    Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  event: TeamsDeliveryEvent,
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
  return teamsMessageMeetsMentionRequirement(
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

export function assertTeamsWakeMention(
  endpoint: EndpointRow,
  conversation: Pick<
    typeof chatConversations.$inferSelect,
    "isDirectMessage"
  >,
  delivery: Pick<typeof chatDeliveries.$inferSelect, "normalizedEvent">,
): void {
  if (
    !teamsDeliveryMeetsMentionRequirement(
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

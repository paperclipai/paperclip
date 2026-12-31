import {
  linearControlCommand,
  teamsThreadRootMessageId,
  type ChatSurfaceKind,
} from "../inbound/surfaces.js";
import { createHash } from "node:crypto";
import type { Message, Thread } from "chat";
import type { ChatSdkMessageCallbackEvent } from "../../chat-sdk-runtime.js";
import type { EndpointRow } from "../runtime-types.js";
import type { ChatEndpointRuntime } from "../../voice/voice-runtime.js";
import { MAX_INBOUND_TEXT, lifecycleActorFromAuthor, type LifecycleActor } from "../message-lifecycle.js";


type MicrosoftTeamsLifecycleEvent = {
  actor?: LifecycleActor;
  eventKind: "message_updated" | "message_deleted" | "message_restored";
  messageId: string;
  providerSentAt: string | null;
  raw?: unknown;
  revision: string;
  text: string;
  threadId: string;
};

export function microsoftTeamsLifecycleEventFromPayload(
  payload: unknown,
  endpointRuntime: Pick<ChatEndpointRuntime, "parseMicrosoftTeamsMessage">,
): MicrosoftTeamsLifecycleEvent | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const activity = payload as {
    channelData?: { eventType?: unknown };
    timestamp?: unknown;
    type?: unknown;
  };
  const eventType = activity.channelData?.eventType;
  const isEdit =
    activity.type === "messageUpdate" && eventType === "editMessage";
  const isRestore =
    activity.type === "messageUpdate" && eventType === "undeleteMessage";
  const isDelete =
    activity.type === "messageDelete" && eventType === "softDeleteMessage";
  if (!isEdit && !isRestore && !isDelete) return null;
  const message = endpointRuntime.parseMicrosoftTeamsMessage(payload);
  if (!message?.id || !message.threadId) return null;
  const body = message.text.slice(0, MAX_INBOUND_TEXT);
  const providerSentAt =
    typeof activity.timestamp === "string" &&
    Number.isFinite(Date.parse(activity.timestamp))
      ? new Date(activity.timestamp).toISOString()
      : null;
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const revision = providerSentAt ? `${providerSentAt}:${bodyHash}` : bodyHash;
  return {
    ...(!isDelete
      ? {
          actor: lifecycleActorFromAuthor(
            "microsoft-teams",
            message.author,
            message.raw,
          ),
        }
      : {}),
    eventKind: isDelete
      ? "message_deleted"
      : isRestore
        ? "message_restored"
        : "message_updated",
    messageId: message.id,
    providerSentAt,
    raw: message.raw,
    revision,
    text: isDelete
      ? "An external message in this conversation was deleted."
      : isRestore
        ? `An external message was restored:\n\n${body}`
        : `An external message was edited:\n\n${body}`,
    threadId: message.threadId,
  };
}

export function teamsActivitySentAt(raw: unknown): Date | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = (raw as { timestamp?: unknown }).timestamp;
  // The SDK may supply a Date, but its missing-timestamp display fallback is
  // only on Message.metadata. Never use that fallback as provider chronology.
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? new Date(value.getTime()) : null;
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,7})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  )
    return null;
  // Date.parse otherwise normalizes nonexistent dates such as February 30.
  const day = value.slice(0, 10);
  const calendar = new Date(`${day}T00:00:00.000Z`);
  if (
    !Number.isFinite(calendar.getTime()) ||
    calendar.toISOString().slice(0, 10) !== day
  )
    return null;
  const sentAt = new Date(value);
  return Number.isFinite(sentAt.getTime()) ? sentAt : null;
}

export function teamsOrphanFollowUp(threadId: string, messageId: string): boolean {
  const rootMessageId = teamsThreadRootMessageId(threadId);
  return Boolean(rootMessageId) && rootMessageId !== messageId;
}

export function teamsAttachmentReferenceText(count: number, providerUrl: string | null): string {
  return `Shared ${count} Microsoft Teams file reference${count === 1 ? "" : "s"}.${providerUrl ? ` Open in Microsoft Teams: ${providerUrl}` : ""}`;
}

export function teamsWebhookLifecycleEventFromPayload(
  payload: unknown,
  endpointRuntime: Pick<ChatEndpointRuntime, "acceptsProviderScope" | "parseMicrosoftTeamsMessage">,
): MicrosoftTeamsLifecycleEvent | null {
  if (!payload || !endpointRuntime.acceptsProviderScope(payload)) return null;
  return microsoftTeamsLifecycleEventFromPayload(payload, endpointRuntime);
}

export function teamsRootMentionCanEnableSetupDestination(
  resource: { type: string } | null | undefined,
): boolean {
  return resource?.type === "channel";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function teamsEntityMentionsBot(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  entity: Record<string, unknown>,
): boolean {
  if (String(entity.type ?? "").toLowerCase() !== "mention") return false;
  const mentioned =
    entity.mentioned &&
    typeof entity.mentioned === "object" &&
    !Array.isArray(entity.mentioned)
      ? (entity.mentioned as { id?: unknown; name?: unknown })
      : null;
  const mentionedId =
    typeof mentioned?.id === "string" ? mentioned.id.trim() : "";
  const botId = endpoint.botExternalId?.trim() ?? "";
  if (botId && mentionedId) {
    if (
      mentionedId.toLowerCase() === botId.toLowerCase() ||
      mentionedId.toLowerCase().endsWith(`:${botId.toLowerCase()}`) ||
      botId.toLowerCase().endsWith(`:${mentionedId.toLowerCase()}`)
    ) {
      return true;
    }
  }
  const mentionedName =
    typeof mentioned?.name === "string" ? mentioned.name.trim() : "";
  const botUsername = endpoint.botUsername?.replace(/^@/, "").trim() ?? "";
  if (!botId && botUsername && mentionedName) {
    return mentionedName.toLowerCase() === botUsername.toLowerCase();
  }
  return false;
}

export function teamsMessageMentionedBot(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  trigger: ChatSdkMessageCallbackEvent["trigger"],
  message: Pick<Message, "isMention"> & { text?: string; raw?: unknown },
): boolean {
  if (trigger === "mention" || message.isMention === true) return true;
  const raw =
    message.raw && typeof message.raw === "object" && !Array.isArray(message.raw)
      ? (message.raw as Record<string, unknown>)
      : null;
  const entities = Array.isArray(raw?.entities) ? raw.entities : null;
  const mentionEntities =
    entities?.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        String((item as { type?: unknown }).type ?? "").toLowerCase() ===
          "mention",
    ) ?? [];
  if (mentionEntities.length > 0) {
    return mentionEntities.some((entity) =>
      teamsEntityMentionsBot(endpoint, entity),
    );
  }
  const rawText = typeof raw?.text === "string" ? raw.text : "";
  const parsedText = typeof message.text === "string" ? message.text : "";
  for (const target of [
    endpoint.botUsername?.replace(/^@/, "").trim(),
    endpoint.botExternalId?.trim(),
  ]) {
    if (!target) continue;
    const escaped = escapeRegExp(target);
    if (
      (rawText && new RegExp(`<at>${escaped}<\\/at>`, "i").test(rawText)) ||
      (parsedText &&
        new RegExp(`(?<!\\w)@${escaped}(?![\\w-])`, "i").test(parsedText))
    ) {
      return true;
    }
  }
  return false;
}

export function teamsMessageMeetsMentionRequirement(
  endpoint: Pick<EndpointRow, "requireAtMention"> &
    Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  thread: Pick<Thread, "id" | "isDM">,
  trigger: ChatSdkMessageCallbackEvent["trigger"],
  message: Pick<Message, "id" | "isMention"> & { text?: string; raw?: unknown },
): boolean {
  if (
    !endpoint.requireAtMention ||
    thread.isDM ||
    (Boolean(message.id) && teamsOrphanFollowUp(thread.id, message.id))
  ) {
    return true;
  }
  return teamsMessageMentionedBot(endpoint, trigger, message);
}

export function teamsNativeThreadControlResponse(
  command: "new" | "close",
  taskLabel: string,
  hasIssue: boolean,
  hasConversation: boolean,
): string {
  if (command === "new") {
    return hasIssue
      ? `${taskLabel} stays bound to this Microsoft Teams thread. Start a new channel post mentioning the agent to create a new Paperclip task.`
      : "Start a new Microsoft Teams channel post mentioning the agent to create a new Paperclip task.";
  }
  return hasConversation
    ? "This chat conversation is closed. A later reply in this thread will continue the same Paperclip task."
    : "No task is active. Mention the agent to start one.";
}

function stripLeadingTeamsBotMentions(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  message: Pick<Message, "text" | "isMention"> & { raw?: unknown },
): string | null {
  const raw =
    message.raw && typeof message.raw === "object" && !Array.isArray(message.raw)
      ? (message.raw as Record<string, unknown>)
      : null;
  const entities = Array.isArray(raw?.entities) ? raw.entities : null;
  const mentionEntities =
    entities?.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        String((item as { type?: unknown }).type ?? "").toLowerCase() ===
          "mention",
    ) ?? [];

  if (typeof raw?.text === "string") {
    let working = raw.text.trim();
    if (mentionEntities.length > 0) {
      const botTexts = mentionEntities
        .filter(
          (entity) =>
            teamsEntityMentionsBot(endpoint, entity) ||
            (message.isMention === true && mentionEntities.length === 1),
        )
        .map((entity) =>
          typeof entity.text === "string" ? entity.text.trim() : "",
        )
        .filter(Boolean);
      for (;;) {
        const matchedPrefix = botTexts.find((tag) =>
          working.toLowerCase().startsWith(tag.toLowerCase()),
        );
        if (!matchedPrefix) break;
        working = working.slice(matchedPrefix.length).trim();
      }
      if (/^<at>[^<]+<\/at>/i.test(working)) {
        return null;
      }
      return working;
    }
    return working.replace(/^(?:<at>[^<]+<\/at>\s*)+/i, "").trim();
  }

  let working = message.text.trim();
  const botUsername = endpoint.botUsername?.replace(/^@/, "").trim() ?? "";
  if (botUsername) {
    const escaped = escapeRegExp(botUsername);
    working = working
      .replace(
        new RegExp(
          `^(?:(?:<at>${escaped}<\\/at>|@${escaped})(?:\\s+|$))+`,
          "i",
        ),
        "",
      )
      .trim();
  } else if (message.isMention === true) {
    working = working
      .replace(/^(?:(?:<at>[^<]+<\/at>|@\S+)(?:\s+|$))+/i, "")
      .trim();
  }
  return working;
}

export function teamsBotMentionNames(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  message: Pick<Message, "isMention"> & { raw?: unknown },
): string[] {
  const names = new Set<string>();
  const raw =
    message.raw && typeof message.raw === "object" && !Array.isArray(message.raw)
      ? (message.raw as Record<string, unknown>)
      : null;
  const persisted = Array.isArray(raw?.paperclipBotMentionNames)
    ? raw.paperclipBotMentionNames
    : [];
  for (const item of persisted) {
    if (typeof item === "string" && item.trim()) {
      names.add(item.trim());
    }
  }
  const entities = Array.isArray(raw?.entities) ? raw.entities : [];
  const mentionEntities = entities.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      String((item as { type?: unknown }).type ?? "").toLowerCase() ===
        "mention",
  );
  for (const entity of mentionEntities) {
    if (
      !teamsEntityMentionsBot(endpoint, entity) &&
      !(message.isMention === true && mentionEntities.length === 1)
    ) {
      continue;
    }
    const mentioned =
      entity.mentioned &&
      typeof entity.mentioned === "object" &&
      !Array.isArray(entity.mentioned)
        ? (entity.mentioned as { name?: unknown })
        : null;
    if (typeof mentioned?.name === "string" && mentioned.name.trim()) {
      names.add(mentioned.name.trim());
    }
    if (typeof entity.text === "string") {
      const stripped = entity.text
        .replace(/^<at\b[^>]*>/i, "")
        .replace(/<\/at>$/i, "")
        .trim();
      if (stripped) names.add(stripped);
    }
  }
  return [...names];
}

export function stripTeamsTitleMentions(
  endpoint: Partial<
    Pick<EndpointRow, "botExternalId" | "botDisplayName" | "botUsername">
  >,
  message: Pick<Message, "text" | "isMention"> & { raw?: unknown },
): string {
  const names = new Set<string>(teamsBotMentionNames(endpoint, message));
  for (const candidate of [endpoint.botDisplayName, endpoint.botUsername]) {
    const cleaned = candidate?.replace(/^@/, "").trim();
    if (cleaned) names.add(cleaned);
  }

  let working = message.text.trim();
  const sortedNames = [...names].sort(
    (left, right) => right.length - left.length,
  );
  for (const name of sortedNames) {
    const escaped = escapeRegExp(name);
    const next = working.replace(
      new RegExp(
        `(?:<at\\b[^>]*>${escaped}<\\/at>|(?<!\\w)@${escaped}(?![\\w-]))`,
        "gi",
      ),
      "",
    );
    if (next !== working) {
      working = next.replace(/^[\s,:-]+/, "").trim();
    }
  }
  return working;
}

export function teamsMessageIsSlashCommand(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  message: Pick<Message, "text" | "isMention"> & { raw?: unknown },
): boolean {
  const candidate = stripLeadingTeamsBotMentions(endpoint, message);
  return Boolean(candidate && candidate.startsWith("/"));
}

export function teamsInboundControls(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  message: Pick<Message, "text" | "isMention"> & {
    raw?: unknown;
    attachments?: unknown[];
  },
  surfaceKind: ChatSurfaceKind,
) {
  const isNativeThread = surfaceKind === "native_thread";
  const hasAttachments = Boolean(message.attachments?.length);
  const candidate = stripLeadingTeamsBotMentions(endpoint, message);
  if (candidate === null) {
    return {
      controlCommand: null,
      isNativeThread,
      bypassesControlChronology: false,
    };
  }

  const controlCommand = linearControlCommand(candidate, {
    allowBare: !hasAttachments,
  });
  const bypassesControlChronology =
    controlCommand === "status" ||
    controlCommand === "stop" ||
    (controlCommand === "new" && isNativeThread);
  return {
    controlCommand,
    isNativeThread,
    bypassesControlChronology,
  };
}

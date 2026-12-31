import type { EndpointRow, RuntimeContext } from "../runtime-types.js";
import type { FileUpload, Message, Thread } from "chat";
import { createHash } from "node:crypto";
import type { ChatSdkMessageCallbackEvent } from "../../chat-sdk-runtime.js";
import {
  linearControlCommand,
  type ChatSurfaceKind,
} from "../inbound/surfaces.js";


export function discordLifecycleFilesDigest(raw: unknown): string {
  const attachments =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).attachments
      : undefined;
  // Match the pinned Gateway adapter's flattened, ordered file projection.
  // Rotating CDN URLs are transport authority, never source revision identity.
  const projection = Array.isArray(attachments)
    ? attachments.map((attachment) => {
        const row =
          attachment &&
          typeof attachment === "object" &&
          !Array.isArray(attachment)
            ? (attachment as Record<string, unknown>)
            : {};
        return [
          ...["id", "filename", "content_type"].map((key) =>
            typeof row[key] === "string" ? row[key] : null,
          ),
          typeof row.size === "number" && Number.isFinite(row.size)
            ? row.size
            : null,
        ];
      })
    : [];
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}

export function discordMarkdownAttachment(text: string): FileUpload {
  return {
    data: Buffer.from(text, "utf8"),
    filename: "paperclip-response.md",
    mimeType: "text/markdown; charset=utf-8",
  };
}

export async function admitDiscordSdkMessage(
  endpointId: string,
  runtimeContext: RuntimeContext | undefined,
  options: {
    ensureRuntimeIsCurrent: (endpointId: string, context: RuntimeContext) => Promise<boolean>;
    messageAdmissionBarrier: () => Promise<void> | void;
  },
): Promise<boolean> {
  if (!runtimeContext || !(await options.ensureRuntimeIsCurrent(endpointId, runtimeContext))) return false;
  await options.messageAdmissionBarrier();
  return true;
}

export function stripDiscordTitleMentions(text: string): string {
  return text.replace(/<@[!&]?\d+>/g, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function discordIsNativeThread(threadId: string): boolean {
  return /^discord:[^:@][^:]*:[^:]+:[^:]+$/.test(threadId);
}

export function discordMessageMentionedBot(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  trigger: ChatSdkMessageCallbackEvent["trigger"],
  message: Pick<Message, "isMention"> & { text?: string; raw?: unknown },
): boolean {
  const raw =
    message.raw && typeof message.raw === "object" && !Array.isArray(message.raw)
      ? (message.raw as Record<string, unknown>)
      : null;
  const botId = endpoint.botExternalId?.trim() ?? "";
  const mentions = Array.isArray(raw?.mentions) ? raw.mentions : null;
  if (botId && mentions) {
    if (
      mentions.some(
        (entry) =>
          Boolean(entry) &&
          typeof entry === "object" &&
          !Array.isArray(entry) &&
          String((entry as { id?: unknown }).id ?? "").trim() === botId,
      )
    ) {
      return true;
    }
  }
  const rawContent = typeof raw?.content === "string" ? raw.content : "";
  const parsedText = typeof message.text === "string" ? message.text : "";
  if (botId) {
    const escapedId = escapeRegExp(botId);
    const idPattern = new RegExp(`<@!?${escapedId}>`);
    if (
      (rawContent && idPattern.test(rawContent)) ||
      (parsedText && idPattern.test(parsedText))
    ) {
      return true;
    }
    if (mentions) {
      return false;
    }
  }
  if (trigger === "mention" || message.isMention === true) return true;
  const botUsername = endpoint.botUsername?.replace(/^@/, "").trim() ?? "";
  if (!botId && botUsername && parsedText) {
    const escapedName = escapeRegExp(botUsername);
    if (new RegExp(`(?<!\\w)@${escapedName}(?![\\w-])`, "i").test(parsedText)) {
      return true;
    }
  }
  return false;
}

export function discordMessageMeetsMentionRequirement(
  endpoint: Pick<EndpointRow, "requireAtMention"> &
    Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  thread: Pick<Thread, "id" | "isDM">,
  trigger: ChatSdkMessageCallbackEvent["trigger"],
  message: Pick<Message, "id" | "isMention"> & { text?: string; raw?: unknown },
): boolean {
  if (
    !endpoint.requireAtMention ||
    thread.isDM ||
    discordIsNativeThread(thread.id)
  ) {
    return true;
  }
  return discordMessageMentionedBot(endpoint, trigger, message);
}

export function discordNativeThreadControlResponse(
  command: "new" | "close",
  taskLabel: string,
  hasIssue: boolean,
  hasConversation: boolean,
): string {
  if (command === "new") {
    return hasIssue
      ? `${taskLabel} stays bound to this Discord thread. Open a new Discord thread by mentioning this agent in a new channel message.`
      : "Open a new Discord thread by mentioning this agent in a new channel message. This thread stays bound to its current Paperclip task.";
  }
  return hasConversation
    ? "This chat conversation is closed. A later message here will continue the same Paperclip task."
    : "No task is active. Mention the agent to start one.";
}

export function discordRetainedControlCommandPattern(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
): string {
  const mentionAlternates: string[] = [];
  const discordBotId = endpoint.botExternalId?.trim() ?? "";
  if (discordBotId) {
    mentionAlternates.push(`<@!?${escapeRegExp(discordBotId)}>`);
  }
  const discordBotName = endpoint.botUsername?.replace(/^@/, "").trim() ?? "";
  if (discordBotName) {
    mentionAlternates.push(`@${escapeRegExp(discordBotName)}`);
  }
  return mentionAlternates.length
    ? `^(?:(?:${mentionAlternates.join("|")})[[:space:]]+)*/?(new|close)(?:@[A-Za-z0-9_.-]+)?$`
    : `^/?(new|close)(?:@[A-Za-z0-9_.-]+)?$`;
}

export function stripLeadingDiscordBotMentions(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  message: Pick<Message, "text" | "isMention"> & { raw?: unknown },
): string | null {
  const raw =
    message.raw && typeof message.raw === "object" && !Array.isArray(message.raw)
      ? (message.raw as Record<string, unknown>)
      : null;
  const botId = endpoint.botExternalId?.trim() ?? "";
  const botUsername = endpoint.botUsername?.replace(/^@/, "").trim() ?? "";
  let working =
    typeof raw?.content === "string" ? raw.content.trim() : message.text.trim();
  const prefixes: RegExp[] = [];
  if (botId) {
    prefixes.push(new RegExp(`^<@!?${escapeRegExp(botId)}>(?:\\s+|$)`));
  }
  if (botUsername) {
    prefixes.push(
      new RegExp(`^@${escapeRegExp(botUsername)}(?:\\s+|$)`, "i"),
    );
  }
  if (prefixes.length > 0) {
    let stripped = true;
    while (stripped) {
      stripped = false;
      for (const prefix of prefixes) {
        const next = working.replace(prefix, "").trim();
        if (next !== working) {
          working = next;
          stripped = true;
        }
      }
    }
    if (/^<@!?[0-9]+>/.test(working)) {
      return null;
    }
    return working;
  }
  if (message.isMention === true) {
    working = working
      .replace(/^(?:(?:<@!?[0-9]+>|@\S+)(?:\s+|$))+/i, "")
      .trim();
  }
  return working;
}

export function discordMessageIsSlashCommand(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  message: Pick<Message, "text" | "isMention"> & {
    raw?: unknown;
    attachments?: unknown[];
  },
): boolean {
  if (message.attachments?.length) return false;
  const candidate = stripLeadingDiscordBotMentions(endpoint, message);
  return Boolean(candidate && candidate.startsWith("/"));
}

export function discordInboundControls(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  message: Pick<Message, "text" | "isMention"> & {
    raw?: unknown;
    attachments?: unknown[];
  },
  surfaceKind: ChatSurfaceKind,
) {
  const isNativeThread = surfaceKind === "native_thread";
  const hasAttachments = Boolean(message.attachments?.length);
  const candidate = stripLeadingDiscordBotMentions(endpoint, message);
  if (hasAttachments || candidate === null) {
    return {
      controlCommand: null,
      isNativeThread,
      bypassesControlChronology: false,
    };
  }
  const controlCommand = linearControlCommand(candidate, {
    allowBare: true,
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

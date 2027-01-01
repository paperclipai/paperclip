import { linearControlCommand, type chatSurfaceKind } from "../inbound/surfaces.js";
import type { DbTransaction, EndpointRow, LifecycleRuntimeFence, RuntimeContext } from "../runtime-types.js";
import { createProviderEffects, type ProviderEffectTarget } from "../provider-effects.js";

import {
  telegramMessageId,
  telegramMessageSentAt,
} from "./messages.js";
import { telegramReplyToMessageId } from "./interaction-cards.js";

import { type ChatRuntime } from "../../chat-runtime.js";
import type { ChatEndpointRuntime } from "../../voice/voice-runtime.js";

import {
  createHash,
  randomBytes,
} from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import type { Db } from "@paperclipai/db";
import { chatActions, chatExternalPrincipals, chatIdentityLinks } from "@paperclipai/db";

import { conflict } from "../../../errors.js";
import { logActivity } from "../../activity-log.js";

import {
  type ChatSdkCallbackEvent,
  type ChatSdkMessageCallbackEvent,
  type ChatSdkRuntime,
} from "../../chat-sdk-runtime.js";

import type {
  Author,
  Message,
  SlashCommandEvent,
} from "chat";

import type { EndpointRecord } from "../runtime-types.js";

export function telegramCommandForThisBot(
  text: string,
  botUsername?: string | null,
): string | null {
  const trimmed = text.trim();
  const match = /^(\/[a-z][\w-]*)@([\w.-]+)(?=\s|$)/i.exec(trimmed);
  if (!match) return trimmed;
  const ownBot = botUsername?.replace(/^@/, "").trim().toLowerCase();
  if (!ownBot || match[2]!.toLowerCase() !== ownBot) return null;
  return `${match[1]}${trimmed.slice(match[0].length)}`;
}

export function telegramGuidanceCommand(
  text: string,
  botUsername?: string | null,
): "start" | "task" | "unknown" | null {
  const commandText = telegramCommandForThisBot(text, botUsername);
  if (commandText === null) return null;
  const match = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(commandText);
  const command = match?.[1]?.toLowerCase();
  if (
    !command ||
    command === "new" ||
    command === "close" ||
    command === "status" ||
    command === "stop"
  )
    return null;
  if (command === "start") return "start";
  if (command === "task") return "task";
  return "unknown";
}

type TelegramCommandsOptions = {
  runtime: Pick<ChatSdkRuntime | ChatRuntime, "get">;
  runtimeFor: (endpoint: EndpointRow) => Promise<ChatEndpointRuntime>;
  handleSdkMessage: (event: ChatSdkMessageCallbackEvent, context: RuntimeContext) => Promise<void>;
  stageProviderEffect: ReturnType<typeof createProviderEffects>["stageProviderEffect"];
  scheduleProviderEffect: (actionId: string, liveTarget?: ProviderEffectTarget) => void;
  ensurePrincipal: (endpoint: EndpointRow, author: Author, raw?: unknown) => Promise<{ principal: typeof chatExternalPrincipals.$inferSelect; userId: string | null; linkedDenied: boolean }>;
  runtimeCallbackEndpoint: (tx: DbTransaction, endpointId: string, context: LifecycleRuntimeFence, statuses: EndpointRow["status"][]) => Promise<EndpointRow | null>;
  getPublicBaseUrl: () => string | null;
};

export function createTelegramCommands(db: Db, options: TelegramCommandsOptions) {
  const {
    runtime,
    runtimeFor,
    handleSdkMessage,
    stageProviderEffect,
    scheduleProviderEffect,
    ensurePrincipal,
    runtimeCallbackEndpoint,
    getPublicBaseUrl,
  } = options;

  async function handleTelegramConnectCommand(
    event: ChatSdkCallbackEvent<SlashCommandEvent>,
    runtimeContext: RuntimeContext,
    record: EndpointRecord,
    thread: ReturnType<ChatEndpointRuntime["thread"]>,
  ) {
    // Discovery must work before identity and group access are granted.
    // It records no task and grants no permissions; linking still requires
    // explicit confirmation by a company member in Paperclip.
    const principal = await ensurePrincipal(
      record.endpoint,
      event.event.user,
      event.event.raw,
    );
    if (principal.principal.kind !== "user" || principal.principal.isBot) return;
    const providerCommandId =
      telegramMessageId(event.event.raw) ??
      event.event.triggerId ??
      createHash("sha256")
        .update(
          JSON.stringify({
            command: event.event.command,
            text: event.event.text,
            raw: event.event.raw,
            userId: event.event.user.userId,
          }),
        )
        .digest("hex");
    const effect = await db.transaction(async (tx) => {
      if (
        !(await runtimeCallbackEndpoint(tx, event.endpointId, runtimeContext, [
          "verifying",
          "active",
        ]))
      ) {
        throw conflict(
          "This Telegram connection changed; send /connect again",
        );
      }
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`chat-identity:${record.endpoint.companyId}:${principal.principal.id}`}, 0))`,
      );
      const inserted = await tx
        .insert(chatActions)
        .values({
          companyId: record.endpoint.companyId,
          endpointId: event.endpointId,
          principalId: principal.principal.id,
          kind: "telegram_connect",
          providerActionId: `telegram_connect:${providerCommandId}`,
          payload: {
            version: 1,
            threadId: thread.id,
            userId: event.event.user.userId,
            isDM: thread.isDM,
          },
          status: "processed",
          result: { code: "telegram_identity_discovered" },
        })
        .onConflictDoNothing()
        .returning({ id: chatActions.id });
      if (!inserted.length) return null;

      const currentLink = await tx
        .select()
        .from(chatIdentityLinks)
        .where(
          and(
            eq(chatIdentityLinks.endpointId, event.endpointId),
            eq(chatIdentityLinks.principalId, principal.principal.id),
          ),
        )
        .then((rows) => rows[0]);

      const botUsername = record.endpoint.botUsername?.replace(/^@/, "") ?? null;
      let notice =
        "Your Telegram account is already connected to Paperclip. You can message the agent here.";
      if (currentLink?.status !== "linked") {
        const hasReusablePendingToken =
          !thread.isDM &&
          currentLink?.status === "pending" &&
          typeof currentLink.confirmationTokenHash === "string" &&
          currentLink.confirmationTokenHash.length > 0 &&
          currentLink.expiresAt instanceof Date &&
          currentLink.expiresAt.getTime() > Date.now();
        const token = hasReusablePendingToken
          ? null
          : randomBytes(32).toString("base64url");
        const tokenHash = hasReusablePendingToken
          ? currentLink.confirmationTokenHash!
          : createHash("sha256").update(token!).digest("hex");
        const expiresAt = hasReusablePendingToken
          ? currentLink.expiresAt!
          : new Date(Date.now() + 15 * 60 * 1000);
        if (!hasReusablePendingToken) {
          await tx
            .insert(chatIdentityLinks)
            .values({
              companyId: record.endpoint.companyId,
              endpointId: event.endpointId,
              principalId: principal.principal.id,
              status: "pending",
              confirmationTokenHash: tokenHash,
              expiresAt,
            })
            .onConflictDoUpdate({
              target: [
                chatIdentityLinks.endpointId,
                chatIdentityLinks.principalId,
              ],
              set: {
                paperclipUserId: null,
                status: "pending",
                confirmationTokenHash: tokenHash,
                expiresAt,
                confirmedAt: null,
                revokedAt: null,
                updatedAt: new Date(),
              },
            });
        }
        await tx
          .update(chatActions)
          .set({
            payload: {
              version: 1,
              threadId: thread.id,
              userId: event.event.user.userId,
              isDM: thread.isDM,
              identityLinkHash: tokenHash,
            },
          })
          .where(eq(chatActions.id, inserted[0].id));

        if (!thread.isDM) {
          // Never expose a personal confirmation link in a shared group chat.
          notice = botUsername
            ? `To keep your personal confirmation link private, open a direct message with @${botUsername} to connect your Paperclip account: https://t.me/${encodeURIComponent(botUsername)}?start=connect`
            : "To keep your personal confirmation link private, send /connect in a direct message with this bot.";
        } else {
          const publicBaseUrl = getPublicBaseUrl();
          notice = publicBaseUrl && token
            ? `Connect your Paperclip account: ${publicBaseUrl}/chat-identity/confirm?token=${encodeURIComponent(token)}\n\nSign in and confirm this Telegram identity. This private link expires in 15 minutes and works once. You can also confirm in the Paperclip setup wizard. No agent work has started.`
            : "Return to the Paperclip setup wizard to confirm your Telegram account. No agent work has started.";
        }
      }

      await logActivity(tx as unknown as Db, {
        companyId: record.endpoint.companyId,
        actorType: "system",
        actorId: `chat:${principal.principal.id}`,
        action: "chat.telegram_identity_discovered",
        entityType: "chat_endpoint",
        entityId: event.endpointId,
        details: { principalId: principal.principal.id },
      });

      const staged = await stageProviderEffect(tx, {
        endpoint: record.endpoint,
        principalId: principal.principal.id,
        providerActionId: `provider_effect:telegram_connect:${providerCommandId}`,
        payload: {
          version: 1,
          effect: "thread_message",
          authorizationMode: "safe_notice",
          threadId: thread.id,
          userId: event.event.user.userId,
          text: notice,
          settleDelivery: false,
        },
        runtimeContext,
      });
      if (!staged) {
        throw new Error("Telegram identity link notice was not persisted");
      }
      return staged;
    });
    if (effect) scheduleProviderEffect(effect.id, thread);
  }

  async function handleTelegramSlashCommand(event: ChatSdkCallbackEvent<SlashCommandEvent>, runtimeContext: RuntimeContext, record: EndpointRecord, command: string, text: string) {
      const endpointRuntime =
        runtime.get(event.endpointId) ?? (await runtimeFor(record.endpoint));
      const thread = endpointRuntime.thread(event.event.channel.id);
      if (
        command === "/connect" ||
        (command === "/start" && text.trim().toLowerCase() === "connect")
      ) {
        await handleTelegramConnectCommand(event, runtimeContext, record, thread);
        return;
      }
      const parsedCommandMessage =
        endpointRuntime.parseTelegramCommandMessage?.(event.event.raw) ?? null;
      const rawRecord =
        event.event.raw && typeof event.event.raw === "object"
          ? (event.event.raw as { text?: unknown; caption?: unknown })
          : null;
      const rawText =
        typeof rawRecord?.text === "string"
          ? rawRecord.text
          : typeof rawRecord?.caption === "string"
            ? rawRecord.caption
            : null;
      const isReplyToMessage = telegramReplyToMessageId(event.event.raw) !== null;
      const normalizedTaskBody = command === "/task" && text ? text : null;
      const syntheticText =
        normalizedTaskBody ??
        (isReplyToMessage && rawText ? rawText : command);
      const synthetic = {
        id:
          telegramMessageId(event.event.raw) ??
          event.event.triggerId ??
          createHash("sha256")
            .update(
              JSON.stringify({
                command,
                raw: event.event.raw,
                userId: event.event.user.userId,
              }),
            )
            .digest("hex"),
        threadId: thread.id,
        // Telegram privacy mode does not deliver an ordinary @mention in a
        // group. /task@bot <request> is therefore the provider-native root
        // activation path; direct replies and later /task commands can
        // continue the same active group/topic task.
        text: syntheticText,
        formatted: { type: "root", children: [] },
        raw: event.event.raw,
        author: event.event.user,
        metadata: {
          // Telegram slash commands carry the original message as `raw`.
          // Preserve its whole-second provider clock so the durable drain can
          // use message_id to order a command and the next rapid DM correctly.
          dateSent: telegramMessageSentAt(event.event.raw) ?? new Date(),
          edited: false,
        },
        // Telegram routes a captioned file command through onSlashCommand
        // instead of the ordinary message callback. Preserve the provider's
        // parsed attachment descriptors so the durable delivery worker can
        // rehydrate and ingest them exactly like non-command media.
        attachments: parsedCommandMessage?.attachments ?? [],
        links: [],
        isMention: true,
      } as unknown as Message;
      await handleSdkMessage(
        {
          endpointId: event.endpointId,
          provider: event.provider,
          thread,
          message: synthetic,
          trigger: thread.isDM ? "direct_message" : "mention",
        },
        runtimeContext,
      );
      return;
    }
  return { handleTelegramSlashCommand };
}

export function telegramGuidanceResponse(
  guidanceCommand: NonNullable<ReturnType<typeof telegramGuidanceCommand>>,
  botUsername: string | null,
  assignedAgentName: string | null,
): string {
  const agentLabel = assignedAgentName?.trim() || "this agent";
  return guidanceCommand === "start"
            ? `Send a direct message to start work with ${agentLabel}. In a group, use /task@${botUsername ?? "your_bot"} followed by your request. Use /connect to link your Paperclip account, or /status, /stop, /new, and /close to manage the active task.`
            : guidanceCommand === "task"
              ? `Please include a request after /task@${botUsername ?? "your_bot"}.`
              : `Available commands: /connect, /task@${botUsername ?? "your_bot"} followed by your request, /status, /stop, /new, and /close.`;
}

export function isTelegramUnwrappedTaskMessage(input: {
  text: string;
  raw?: unknown;
  hasAttachments?: boolean;
  botUsername?: string | null;
}): boolean {
  const rawRecord =
    input.raw && typeof input.raw === "object"
      ? (input.raw as {
          text?: unknown;
          caption?: unknown;
          media_group_id?: unknown;
          telegramUnwrappedTaskCommand?: unknown;
        })
      : null;
  if (rawRecord?.telegramUnwrappedTaskCommand === true) {
    return true;
  }
  const rawText =
    typeof rawRecord?.text === "string"
      ? rawRecord.text.trim()
      : typeof rawRecord?.caption === "string"
        ? rawRecord.caption.trim()
        : null;
  if (
    rawText !== null &&
    /^\/task(?:@[\w.-]+)?(?:\s+|$)/i.test(rawText) &&
    (input.text.trim() !== rawText || input.hasAttachments === true)
  ) {
    const targeted = telegramCommandForThisBot(rawText, input.botUsername);
    if (targeted !== null && /^\/task(?:\s+|$)/i.test(targeted)) {
      return true;
    }
  }
  if (
    typeof rawRecord?.media_group_id === "string" &&
    rawRecord.media_group_id.length > 0
  ) {
    const targeted = telegramCommandForThisBot(input.text, input.botUsername);
    if (
      targeted !== null &&
      (input.hasAttachments === true
        ? /^\/task(?:\s|$)/i.test(targeted)
        : /^\/task\s+\S/i.test(targeted))
    ) {
      return true;
    }
  }
  return false;
}

export function telegramForumControlResponse(command: "new" | "close", taskLabel: string, hasIssue: boolean, hasConversation: boolean): string {
  if (command === "new") return hasIssue
    ? `${taskLabel} stays bound to this forum topic. Open a new Telegram forum topic to start a new Paperclip task.`
    : "Open a new Telegram forum topic to start a new Paperclip task.";
  return hasConversation
    ? "This chat conversation is closed. A later message here will continue the same Paperclip task."
    : "No task is active. Send a message to start one.";
}

export function telegramInboundControls(
  text: string,
  surfaceKind: ReturnType<typeof chatSurfaceKind>,
  options?: {
    botUsername?: string | null;
    raw?: unknown;
    hasAttachments?: boolean;
  },
) {
  const isForumTopic = surfaceKind === "native_thread";
  const isUnwrappedTaskCommand = isTelegramUnwrappedTaskMessage({
    text,
    raw: options?.raw,
    hasAttachments: options?.hasAttachments,
    botUsername: options?.botUsername,
  });
  if (isUnwrappedTaskCommand) {
    return {
      controlCommand: null,
      guidanceCommand: null,
      isForumTopic,
      bypassesControlChronology: false,
    };
  }
  // Telegram exposes its small command vocabulary in forum topics too.
  // A forum topic is a native provider thread and therefore stays bound to
  // one immutable Paperclip task, but the command must still be consumed
  // as control-plane input instead of becoming a task comment/wakeup.
  const commandText = telegramCommandForThisBot(text, options?.botUsername);
  const controlCommand =
    commandText === null ? null : linearControlCommand(commandText);
  const guidanceCommand = telegramGuidanceCommand(text, options?.botUsername);
  const bypassesControlChronology = controlCommand === "status" ||
    controlCommand === "stop" ||
    (controlCommand === "new" && isForumTopic) || guidanceCommand !== null;
  return { controlCommand, guidanceCommand, isForumTopic, bypassesControlChronology };
}

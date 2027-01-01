import { createHash } from "node:crypto";
import {
  assets,
  chatActions,
  chatMessageLinks,
  issueAttachments,
  type Db,
} from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { conflict, forbidden, notFound, unprocessable } from "../../errors.js";
import { getStorageService } from "../../storage/index.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import type {
  TelegramTaskAuthority,
  TelegramTaskBinding,
} from "./telegram-authority.js";
import {
  assertTelegramWriteDestinationAllowed,
  enforceTelegramAttachmentSourceAccess,
  findTelegramConversationForChat,
  isTelegramPrivateChatId,
  normalizeTelegramChatId,
  TelegramBotApiError,
  telegramBotApiCall,
  verifyTelegramChatMembership,
} from "./telegram-access.js";

const TELEGRAM_MAX_TEXT_LENGTH = 4096;
const TELEGRAM_MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB Bot API limit

function hashArgs(name: string, args: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify({ name, args }))
    .digest("hex");
}

function splitTelegramText(text: string): string[] {
  if (text.length <= TELEGRAM_MAX_TEXT_LENGTH) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > TELEGRAM_MAX_TEXT_LENGTH) {
    let splitAt = remaining.lastIndexOf("\n", TELEGRAM_MAX_TEXT_LENGTH);
    if (splitAt < TELEGRAM_MAX_TEXT_LENGTH * 0.5) {
      splitAt = TELEGRAM_MAX_TEXT_LENGTH;
    }
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, "");
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

async function assertBotAuthoredMessage(
  db: Db,
  authority: TelegramTaskAuthority,
  chatId: string,
  messageId: number,
): Promise<void> {
  const normalizedChatId = normalizeTelegramChatId(chatId);
  const msgIdStr = String(messageId);
  const providerMessageIds = Array.from(
    new Set([
      msgIdStr,
      `${normalizedChatId}:${msgIdStr}`,
      `telegram:${normalizedChatId}:${msgIdStr}`,
    ]),
  );
  const [link] = await db
    .select({ id: chatMessageLinks.id })
    .from(chatMessageLinks)
    .where(
      and(
        eq(chatMessageLinks.companyId, authority.endpoint.companyId),
        eq(chatMessageLinks.endpointId, authority.endpoint.id),
        inArray(chatMessageLinks.providerMessageId, providerMessageIds),
        eq(chatMessageLinks.direction, "outbound"),
      ),
    )
    .limit(1);
  if (link) return;

  const [toolAction] = await db
    .select({ id: chatActions.id })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, authority.endpoint.companyId),
        eq(chatActions.endpointId, authority.endpoint.id),
        eq(chatActions.kind, "telegram_tool_write"),
        eq(chatActions.status, "processed"),
        sql`${chatActions.payload}->>'name' in ('telegram_post_message', 'telegram_upload_file')`,
        sql`split_part(regexp_replace(coalesce(${chatActions.payload}->>'targetChatId', ''), '^telegram:', ''), ':', 1) = ${normalizedChatId}`,
        sql`(${chatActions.result}->>'messageId' = ${msgIdStr} or coalesce(${chatActions.result}->'messageIds', '[]'::jsonb) @> ${JSON.stringify([msgIdStr])}::jsonb)`,
      ),
    )
    .limit(1);
  if (toolAction) return;

  throw forbidden(
    "Only messages authored by this Telegram bot can be edited or deleted",
    { code: "telegram_not_bot_message" },
  );
}

export async function executeTelegramWriteTool(
  db: Db,
  authority: TelegramTaskAuthority,
  binding: TelegramTaskBinding,
  toolName: string,
  args: Record<string, unknown>,
  invocationId: string | undefined,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const effectiveSignal = signal ?? AbortSignal.timeout(25_000);
  if (authority.workMode !== "standard") {
    throw forbidden(
      `Telegram write tool ${toolName} requires workMode === "standard"`,
      { code: "telegram_work_mode_forbidden" },
    );
  }

  const idempotencyKey = String(args.idempotencyKey ?? "");
  const providerActionId = `telegram-tool:${binding.issueId}:${idempotencyKey}`;
  const argsHash = hashArgs(toolName, args);
  const targetChatId =
    toolName === "telegram_open_dm"
      ? authority.telegramUserId
      : String(args.chatId ?? "");
  const targetThreadId =
    typeof args.messageThreadId === "number" ? String(args.messageThreadId) : null;

  // Check for existing durable receipt (idempotency + conflict + uncertain fence).
  const [existing] = await db
    .select()
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, authority.endpoint.companyId),
        eq(chatActions.endpointId, authority.endpoint.id),
        eq(chatActions.kind, "telegram_tool_write"),
        eq(chatActions.providerActionId, providerActionId),
      ),
    )
    .limit(1);

  if (existing) {
    if (
      existing.payload.name !== toolName ||
      existing.payload.hash !== argsHash
    ) {
      throw conflict(
        "Idempotency key was already used for a different Telegram operation or arguments",
        { code: "telegram_idempotency_conflict" },
      );
    }
    if (
      binding.approvedInvocationId &&
      existing.payload.revision !== authority.revision
    ) {
      throw conflict(
        "Approved Telegram tool target or authorization changed after approval",
        { code: "approved_tool_target_changed" },
      );
    }
    if (existing.status === "processed") {
      return {
        actionId: existing.id,
        deliveryState: "delivered",
        replayed: true,
        ...(existing.result ?? {}),
      };
    }
    if (existing.status === "uncertain") {
      return {
        actionId: existing.id,
        deliveryState: "uncertain",
        replayed: true,
        ...(existing.result ?? {}),
      };
    }
    if (existing.status === "failed" && existing.result?.code !== "telegram_rate_limited") {
      throw forbidden(
        String(existing.result?.error ?? "Telegram operation previously failed"),
        { code: String(existing.result?.code ?? "telegram_operation_failed") },
      );
    }
  }

  // Preflight destination and ownership checks (definite 403s do NOT record uncertain receipts).
  if (toolName === "telegram_open_dm") {
    if (!authority.endpoint.allowDirectMessages) {
      throw forbidden("Direct messages are disabled for this Telegram bot", {
        code: "telegram_dm_disabled",
      });
    }
  } else {
    await assertTelegramWriteDestinationAllowed(db, authority, targetChatId);
    if (!isTelegramPrivateChatId(targetChatId)) {
      try {
        await verifyTelegramChatMembership(authority, targetChatId, fetchImpl);
      } catch (err) {
        if (err instanceof TelegramBotApiError && err.status === 429) {
          const retryAfterSeconds = err.retryAfterSeconds ?? 5;
          const retryAt = new Date(Date.now() + retryAfterSeconds * 1000).toISOString();
          const rateLimitResult = {
            code: "telegram_rate_limited",
            retryable: true,
            retryAfterSeconds,
            retryAt,
            error: err.message,
          };
          if (existing?.id) {
            await db
              .update(chatActions)
              .set({ status: "failed", result: rateLimitResult, updatedAt: new Date() })
              .where(eq(chatActions.id, existing.id));
          } else {
            await db
              .insert(chatActions)
              .values({
                companyId: authority.endpoint.companyId,
                endpointId: authority.endpoint.id,
                conversationId: authority.conversation?.id ?? null,
                principalId: authority.principalId,
                kind: "telegram_tool_write",
                providerActionId,
                status: "failed",
                payload: {
                  name: toolName,
                  hash: argsHash,
                  args,
                  userId: authority.userId,
                  revision: authority.revision,
                  invocationId: invocationId ?? null,
                  targetChatId,
                  targetThreadId,
                  binding: {
                    companyId: binding.companyId,
                    agentId: binding.agentId,
                    runId: binding.runId,
                    issueId: binding.issueId,
                  },
                },
                result: rateLimitResult,
              })
              .onConflictDoNothing();
          }
        }
        throw err;
      }
    }
  }

  if (
    toolName === "telegram_edit_message" ||
    toolName === "telegram_delete_message"
  ) {
    await assertBotAuthoredMessage(
      db,
      authority,
      targetChatId,
      Number(args.messageId),
    );
  }

  const conversation =
    targetChatId
      ? await findTelegramConversationForChat(
          db,
          authority,
          targetChatId,
          typeof args.messageThreadId === "number" ? args.messageThreadId : undefined,
        )
      : authority.conversation;

  // Insert or reuse durable `received` receipt before calling Telegram Bot API.
  let actionId = existing?.id;
  if (!actionId) {
    const [inserted] = await db
      .insert(chatActions)
      .values({
        companyId: authority.endpoint.companyId,
        endpointId: authority.endpoint.id,
        conversationId: conversation?.id ?? authority.conversation?.id ?? null,
        principalId: authority.principalId,
        kind: "telegram_tool_write",
        providerActionId,
        status: "received",
        payload: {
          name: toolName,
          hash: argsHash,
          args,
          userId: authority.userId,
          revision: authority.revision,
          invocationId: invocationId ?? null,
          targetChatId,
          targetThreadId,
          binding: {
            companyId: binding.companyId,
            agentId: binding.agentId,
            runId: binding.runId,
            issueId: binding.issueId,
          },
        },
        result: null,
      })
      .returning({ id: chatActions.id });
    actionId = inserted.id;
  }

  const priorSentMessageIds: number[] = Array.isArray(
    existing?.result?.sentMessageIds,
  )
    ? (existing.result.sentMessageIds as unknown[])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id))
    : [];
  const sentIds: number[] = [...priorSentMessageIds];
  let providerAccepted = false;
  let acceptedResult: Record<string, unknown> | null = null;

  try {
    let resultData: Record<string, unknown>;

    switch (toolName) {
      case "telegram_open_dm": {
        resultData = {
          chatId: authority.telegramUserId,
          userId: authority.userId,
          type: "private",
        };
        break;
      }

      case "telegram_post_message": {
        const chunks = splitTelegramText(String(args.text));
        for (let i = sentIds.length; i < chunks.length; i++) {
          if (effectiveSignal.aborted) {
            throw new TelegramBotApiError(
              504,
              "Telegram sendMessage aborted before remaining chunks were dispatched",
              "telegram_transport_uncertain",
              { transportUncertain: true },
            );
          }
          const sent = await telegramBotApiCall<{ message_id: number }>(
            authority.botToken,
            "sendMessage",
            {
              chat_id: targetChatId,
              text: chunks[i],
              ...(typeof args.messageThreadId === "number"
                ? { message_thread_id: args.messageThreadId }
                : {}),
              ...(i === 0 && typeof args.replyToMessageId === "number"
                ? { reply_parameters: { message_id: args.replyToMessageId } }
                : {}),
            },
            fetchImpl,
            effectiveSignal,
          );
          sentIds.push(sent.message_id);
        }
        resultData = {
          chatId: targetChatId,
          messageId: String(sentIds[0]),
          messageIds: sentIds.map(String),
          chunkCount: sentIds.length,
        };
        break;
      }

      case "telegram_edit_message": {
        const edited = await telegramBotApiCall<{ message_id?: number } | boolean>(
          authority.botToken,
          "editMessageText",
          {
            chat_id: targetChatId,
            message_id: Number(args.messageId),
            text: String(args.text),
          },
          fetchImpl,
        );
        resultData = {
          chatId: targetChatId,
          messageId: String(
            typeof edited === "object" && edited?.message_id
              ? edited.message_id
              : args.messageId,
          ),
          edited: true,
        };
        break;
      }

      case "telegram_upload_file": {
        const attachmentId = String(args.attachmentId);
        const [row] = await db
          .select({ attachment: issueAttachments, asset: assets })
          .from(issueAttachments)
          .innerJoin(
            assets,
            and(
              eq(assets.id, issueAttachments.assetId),
              eq(assets.companyId, authority.endpoint.companyId),
            ),
          )
          .where(
            and(
              eq(issueAttachments.id, attachmentId),
              eq(issueAttachments.companyId, authority.endpoint.companyId),
              eq(issueAttachments.issueId, authority.issueId),
            ),
          )
          .limit(1);
        if (!row) {
          throw notFound("Task attachment not found");
        }
        // Enforce inbound Telegram source access & private-source taint before uploading.
        await enforceTelegramAttachmentSourceAccess(
          db,
          authority,
          row.attachment.issueCommentId,
          fetchImpl,
        );
        await assertTelegramWriteDestinationAllowed(db, authority, targetChatId);
        if (row.asset.byteSize > TELEGRAM_MAX_UPLOAD_BYTES) {
          throw unprocessable(
            `Attachment exceeds Telegram Bot API 50 MB upload limit (${row.asset.byteSize} bytes)`,
            { code: "telegram_file_too_large" },
          );
        }

        const storage = getStorageService();
        const obj = await storage.getObject(
          authority.endpoint.companyId,
          row.asset.objectKey,
        );
        const chunks: Buffer[] = [];
        for await (const chunk of obj.stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const fileBytes = Buffer.concat(chunks);
        const filename = row.asset.originalFilename ?? "attachment";
        const asPhoto =
          Boolean(args.asPhoto) && row.asset.contentType.startsWith("image/");
        const form = new FormData();
        form.append("chat_id", targetChatId);
        if (typeof args.messageThreadId === "number") {
          form.append("message_thread_id", String(args.messageThreadId));
        }
        if (typeof args.replyToMessageId === "number") {
          form.append(
            "reply_parameters",
            JSON.stringify({ message_id: args.replyToMessageId }),
          );
        }
        if (typeof args.caption === "string") {
          form.append("caption", args.caption);
        }
        form.append(
          asPhoto ? "photo" : "document",
          new Blob([fileBytes], { type: row.asset.contentType }),
          filename,
        );

        const sent = await telegramBotApiCall<{ message_id: number }>(
          authority.botToken,
          asPhoto ? "sendPhoto" : "sendDocument",
          form,
          fetchImpl,
        );
        resultData = {
          chatId: targetChatId,
          messageId: String(sent.message_id),
          attachmentId,
          filename,
          method: asPhoto ? "sendPhoto" : "sendDocument",
        };
        break;
      }

      case "telegram_set_reaction": {
        await telegramBotApiCall<boolean>(
          authority.botToken,
          "setMessageReaction",
          {
            chat_id: targetChatId,
            message_id: Number(args.messageId),
            reaction: [{ type: "emoji", emoji: String(args.emoji) }],
            ...(args.isBig ? { is_big: true } : {}),
          },
          fetchImpl,
        );
        resultData = {
          chatId: targetChatId,
          messageId: String(args.messageId),
          emoji: String(args.emoji),
        };
        break;
      }

      case "telegram_create_forum_topic": {
        const topic = await telegramBotApiCall<{
          message_thread_id: number;
          name: string;
          icon_color?: number;
        }>(
          authority.botToken,
          "createForumTopic",
          {
            chat_id: targetChatId,
            name: String(args.name),
            ...(typeof args.iconColor === "number"
              ? { icon_color: args.iconColor }
              : {}),
          },
          fetchImpl,
        );
        resultData = {
          chatId: targetChatId,
          messageThreadId: topic.message_thread_id,
          name: topic.name,
          iconColor: topic.icon_color ?? null,
        };
        break;
      }

      case "telegram_delete_message": {
        await telegramBotApiCall<boolean>(
          authority.botToken,
          "deleteMessage",
          {
            chat_id: targetChatId,
            message_id: Number(args.messageId),
          },
          fetchImpl,
        );
        resultData = {
          chatId: targetChatId,
          messageId: String(args.messageId),
          deleted: true,
        };
        break;
      }

      case "telegram_pin_message": {
        await telegramBotApiCall<boolean>(
          authority.botToken,
          "pinChatMessage",
          {
            chat_id: targetChatId,
            message_id: Number(args.messageId),
            ...(args.disableNotification
              ? { disable_notification: true }
              : {}),
          },
          fetchImpl,
        );
        resultData = {
          chatId: targetChatId,
          messageId: String(args.messageId),
          pinned: true,
        };
        break;
      }

      case "telegram_unpin_message": {
        await telegramBotApiCall<boolean>(
          authority.botToken,
          "unpinChatMessage",
          {
            chat_id: targetChatId,
            ...(typeof args.messageId === "number"
              ? { message_id: args.messageId }
              : {}),
          },
          fetchImpl,
        );
        resultData = {
          chatId: targetChatId,
          messageId:
            typeof args.messageId === "number" ? String(args.messageId) : null,
          unpinned: true,
        };
        break;
      }

      default:
        throw unprocessable(`Unsupported Telegram write tool: ${toolName}`);
    }

    providerAccepted = true;
    acceptedResult = resultData;

    await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "processed",
          result: resultData,
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, actionId!));
    });

    return {
      actionId,
      deliveryState: "delivered",
      ...resultData,
    };
  } catch (err) {
    if (err instanceof TelegramBotApiError && err.status === 429) {
      const retryAfterSeconds = err.retryAfterSeconds ?? 5;
      const retryAt = new Date(Date.now() + retryAfterSeconds * 1000).toISOString();
      await db
        .update(chatActions)
        .set({
          status: "failed",
          result: {
            code: "telegram_rate_limited",
            retryable: true,
            retryAfterSeconds,
            retryAt,
            error: err.message,
            ...(sentIds.length > 0 ? { sentMessageIds: sentIds } : {}),
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, actionId!));
      throw err;
    }

    if (err instanceof TelegramBotApiError && err.transportUncertain) {
      await db
        .update(chatActions)
        .set({
          status: "uncertain",
          result: {
            code: "telegram_transport_uncertain",
            retryable: false,
            error: err.message,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, actionId!));
      return {
        actionId,
        deliveryState: "uncertain",
        code: "telegram_transport_uncertain",
        error: err.message,
      };
    }

    if (providerAccepted) {
      // Telegram already accepted the write, but local settlement failed.
      // Mark the receipt uncertain (preserving the confirmed result) rather
      // than failed so duplicate-reply guards keep blocking re-delivery.
      await db
        .update(chatActions)
        .set({
          status: "uncertain",
          result: {
            ...(acceptedResult ?? {}),
            ...(sentIds.length > 0 ? { sentMessageIds: sentIds } : {}),
            code: "telegram_settlement_uncertain",
            retryable: false,
            error: err instanceof Error ? err.message : String(err),
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, actionId!))
        .catch(() => undefined);
      return {
        actionId,
        deliveryState: "uncertain",
        code: "telegram_settlement_uncertain",
        ...(acceptedResult ?? {}),
      };
    }

    await db
      .update(chatActions)
      .set({
        status: "failed",
        result: {
          code: err instanceof TelegramBotApiError ? err.code : "telegram_operation_failed",
          retryable: false,
          error: err instanceof Error ? err.message : String(err),
        },
        updatedAt: new Date(),
      })
      .where(eq(chatActions.id, actionId!));
    throw err;
  }
}

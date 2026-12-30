import { createHash } from "node:crypto";
import {
  assets,
  chatActions,
  chatMessageLinks,
  chatPublications,
  issueAttachments,
  type Db,
} from "@paperclipai/db";
import { DISCORD_TOOLS } from "@paperclipai/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { MAX_BUFFERED_ATTACHMENT_BYTES } from "../../attachment-types.js";
import {
  conflict,
  forbidden,
  HttpError,
  unprocessable,
} from "../../errors.js";
import { getStorageService } from "../../storage/index.js";
import { logActivity } from "../activity-log.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import {
  authorizeDiscordWrite,
  DISCORD_PERMISSION_BITS,
  isDiscordThreadType,
  recordDiscordOriginBoundary,
  type AuthorizedDiscordChannel,
} from "./discord-access.js";
import {
  resolveDiscordTaskAuthority,
  type DiscordTaskAuthority,
  type DiscordTaskBinding,
} from "./discord-authority.js";
import {
  createDiscordClient,
  discordObject,
  type DiscordClient,
  type DiscordObject,
} from "./discord-client.js";
import { isDefiniteDiscordWriteError } from "./discord-write-errors.js";

export {
  DISCORD_DEFINITE_PREFLIGHT_REJECTION_CODES,
  DISCORD_UNCERTAIN_ERROR_CODES,
  isDefiniteDiscordPreflightRejectionCode,
  isDefiniteDiscordWriteError,
} from "./discord-write-errors.js";

function sanitizeUploadFilename(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
    .replace(/\.+$/, "");
  return (cleaned || "attachment").slice(0, 255);
}

async function verifyBotAuthoredDiscordMessage(
  db: Db,
  authority: DiscordTaskAuthority,
  client: DiscordClient,
  target: AuthorizedDiscordChannel,
  messageId: string,
): Promise<void> {
  // 1. Check Paperclip's durable explicit tool writes and automatic publications first.
  const [toolAction, publication, outboundLink] = await Promise.all([
    db
      .select({ id: chatActions.id })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, authority.endpoint.companyId),
          eq(chatActions.endpointId, authority.endpoint.id),
          eq(chatActions.kind, "discord_tool_write"),
          eq(chatActions.status, "processed"),
          sql`${chatActions.payload}->>'name' in ('discord_post_message', 'discord_upload_file')`,
          sql`${chatActions.result}->>'messageId' = ${messageId}`,
          sql`${chatActions.result}->>'channel' = ${target.id}`,
        ),
      )
      .limit(1),
    db
      .select({ id: chatPublications.id })
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.companyId, authority.endpoint.companyId),
          eq(chatPublications.endpointId, authority.endpoint.id),
          eq(chatPublications.providerMessageId, messageId),
        ),
      )
      .limit(1),
    db
      .select({ id: chatMessageLinks.id })
      .from(chatMessageLinks)
      .where(
        and(
          eq(chatMessageLinks.companyId, authority.endpoint.companyId),
          eq(chatMessageLinks.endpointId, authority.endpoint.id),
          eq(chatMessageLinks.direction, "outbound"),
          eq(chatMessageLinks.providerMessageId, messageId),
        ),
      )
      .limit(1),
  ]);

  if (
    toolAction.length > 0 ||
    publication.length > 0 ||
    outboundLink.length > 0
  ) {
    return;
  }

  // 2. Verify live message author directly from Discord API.
  const message = await client.getMessage(target.id, messageId).catch(() => null);
  if (message?.author?.id === authority.botUserId) {
    return;
  }

  throw forbidden("Only this bot's own messages can be modified or deleted", {
    code: "discord_not_bot_message",
  });
}

function requiredBotBitsForTool(
  toolName: string,
  isThread: boolean,
): bigint {
  const sendBit = isThread
    ? DISCORD_PERMISSION_BITS.SEND_MESSAGES_IN_THREADS
    : DISCORD_PERMISSION_BITS.SEND_MESSAGES;
  switch (toolName) {
    case "discord_post_message":
      return sendBit;
    case "discord_update_message":
      return 0n;
    case "discord_upload_file":
      return sendBit | DISCORD_PERMISSION_BITS.ATTACH_FILES;
    case "discord_add_reaction":
      return (
        DISCORD_PERMISSION_BITS.ADD_REACTIONS |
        DISCORD_PERMISSION_BITS.READ_MESSAGE_HISTORY
      );
    case "discord_remove_reaction":
      return DISCORD_PERMISSION_BITS.READ_MESSAGE_HISTORY;
    case "discord_pin_message":
    case "discord_unpin_message":
      return DISCORD_PERMISSION_BITS.MANAGE_MESSAGES;
    case "discord_delete_message":
      return 0n;
    default:
      return 0n;
  }
}

export async function executeDiscordWrite(
  db: Db,
  binding: DiscordTaskBinding,
  authority: DiscordTaskAuthority,
  tool: (typeof DISCORD_TOOLS)[number],
  args: DiscordObject,
  options: {
    fetchImpl?: typeof fetch;
    invocationId?: string;
    approvedByPolicy?: boolean;
  } = {},
) {
  if (authority.workMode !== "standard") {
    throw forbidden("Discord write tools require standard task execution mode", {
      code: "discord_write_requires_standard_mode",
    });
  }
  if (tool.risk === "approval" && !options.approvedByPolicy) {
    throw forbidden("This Discord action requires human approval in Paperclip", {
      code: "discord_approval_required",
    });
  }

  const idempotencyKey = String(args.idempotencyKey ?? "");
  const argsHash = createHash("sha256")
    .update(JSON.stringify({ name: tool.name, args }))
    .digest("hex");
  const providerActionId = `discord-tool:${binding.issueId}:${idempotencyKey}`;
  const targetChannelId =
    typeof args.channel === "string" ? args.channel : null;

  const client = createDiscordClient(
    authority.botToken,
    options.fetchImpl ?? fetch,
  );

  // Record origin private-source taint for private-start tasks BEFORE write authorization.
  await recordDiscordOriginBoundary(db, authority, client);

  // Pre-flight authority & destination validation BEFORE claiming a durable receipt.
  let authorizedTarget: AuthorizedDiscordChannel | null = null;
  if (tool.name === "discord_open_dm") {
    if (!authority.endpoint.allowDirectMessages) {
      throw forbidden(
        "Direct messages are disabled for this Discord connection in Paperclip",
        { code: "discord_dm_disabled" },
      );
    }
  } else if (targetChannelId) {
    // First authorize channel to know whether it's a thread vs guild channel,
    // then check required write bits and taint boundary.
    const initial = await authorizeDiscordWrite(
      db,
      authority,
      client,
      targetChannelId,
      0n,
    );
    const neededBits = requiredBotBitsForTool(
      tool.name,
      isDiscordThreadType(initial.type),
    );
    if (
      initial.surface !== "dm" &&
      neededBits !== 0n &&
      (initial.botPermissions & neededBits) !== neededBits
    ) {
      throw forbidden(
        "Discord bot lacks the required permission for this write in this channel",
        { code: "discord_bot_missing_permissions" },
      );
    }
    authorizedTarget = initial;
  }

  if (
    (tool.name === "discord_update_message" ||
      tool.name === "discord_delete_message") &&
    authorizedTarget &&
    typeof args.messageId === "string"
  ) {
    await verifyBotAuthoredDiscordMessage(
      db,
      authority,
      client,
      authorizedTarget,
      args.messageId,
    );
  }

  // Upsert / claim durable discord_tool_write receipt.
  const claim = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, authority.endpoint.id),
          eq(chatActions.providerActionId, providerActionId),
        ),
      )
      .for("update");

    if (existing) {
      if (
        existing.payload.hash !== argsHash ||
        existing.payload.userId !== authority.userId
      ) {
        throw conflict(
          "This Discord idempotencyKey was already used with different arguments or requester",
          { code: "discord_idempotency_conflict" },
        );
      }
      if (existing.status === "processed") {
        return { kind: "replay" as const, action: existing };
      }
      if (existing.status === "uncertain") {
        throw conflict(
          "This Discord operation has an uncertain outcome. Inspect discord_delivery before taking further action.",
          { code: "discord_delivery_uncertain", actionId: existing.id },
        );
      }
      if (existing.status === "processing") {
        throw conflict("This Discord operation is already in progress", {
          code: "discord_delivery_processing",
          actionId: existing.id,
        });
      }
      if (existing.status === "failed") {
        const resultObj = discordObject(existing.result);
        const retryAt =
          typeof resultObj.retryAt === "string"
            ? Date.parse(resultObj.retryAt)
            : Number.NaN;
        if (
          resultObj.code !== "discord_rate_limited" ||
          !Number.isFinite(retryAt) ||
          retryAt > Date.now()
        ) {
          throw new HttpError(
            resultObj.code === "discord_rate_limited" ? 429 : 422,
            typeof resultObj.message === "string"
              ? resultObj.message
              : "This Discord operation previously failed and cannot be retried yet",
            resultObj,
          );
        }
      }

      // Transition received/failed(retryable) -> processing
      await notifyChatPublicationWork(tx);
      const [claimed] = await tx
        .update(chatActions)
        .set({
          status: "processing",
          payload: {
            ...existing.payload,
            revision: authority.revision,
            invocationId:
              options.invocationId ?? existing.payload.invocationId ?? null,
          },
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(chatActions.id, existing.id),
            inArray(chatActions.status, ["received", "failed"]),
          ),
        )
        .returning();
      if (!claimed) {
        throw conflict("This Discord operation is already in progress", {
          code: "discord_delivery_processing",
          actionId: existing.id,
        });
      }
      return { kind: "execute" as const, action: claimed };
    }

    await notifyChatPublicationWork(tx);
    const [inserted] = await tx
      .insert(chatActions)
      .values({
        companyId: binding.companyId,
        endpointId: authority.endpoint.id,
        conversationId: authority.conversation?.id ?? null,
        principalId: authority.principalId,
        kind: "discord_tool_write",
        providerActionId,
        status: "processing",
        payload: {
          name: tool.name,
          args,
          hash: argsHash,
          userId: authority.userId,
          revision: authority.revision,
          binding: {
            companyId: binding.companyId,
            agentId: binding.agentId,
            runId: binding.runId,
            issueId: binding.issueId,
          },
          invocationId: options.invocationId ?? null,
          targetChannelId,
        },
        result: null,
      })
      .returning();
    return { kind: "execute" as const, action: inserted! };
  });

  if (claim.kind === "replay") {
    return {
      actionId: claim.action.id,
      state: "delivered",
      replayed: true,
      receipt: discordObject(claim.action.result),
    };
  }

  const action = claim.action;
  let transportStarted = false;

  try {
    // Recheck live authority right before transport I/O inside settlement try
    // so any pre-send failure/revocation settles the claimed processing receipt
    // as a definite failed receipt instead of stranding it in processing or
    // marking it uncertain.
    const liveAuthority = await resolveDiscordTaskAuthority(db, binding);
    if (liveAuthority.revision !== authority.revision) {
      throw forbidden("Discord authority changed before execution", {
        code: "discord_authorization_changed",
      });
    }

    transportStarted = true;
    let receipt: DiscordObject;

    switch (tool.name) {
      case "discord_open_dm": {
        const dmChannel = await client.createDm(authority.discordUserId);
        receipt = {
          channel: dmChannel.id,
          recipientId: authority.discordUserId,
          surface: "dm",
        };
        break;
      }

      case "discord_post_message": {
        const msg = await client.postMessage(authorizedTarget!.id, {
          content: String(args.text),
          replyToMessageId:
            typeof args.replyToMessageId === "string"
              ? args.replyToMessageId
              : undefined,
        });
        receipt = {
          channel: msg.channel_id || authorizedTarget!.id,
          messageId: msg.id,
          timestamp: msg.timestamp,
          ...(authorizedTarget!.guildId
            ? {
                url: `https://discord.com/channels/${authorizedTarget!.guildId}/${msg.channel_id || authorizedTarget!.id}/${msg.id}`,
              }
            : {}),
        };
        break;
      }

      case "discord_update_message": {
        const msg = await client.editMessage(
          authorizedTarget!.id,
          String(args.messageId),
          { content: String(args.text) },
        );
        receipt = {
          channel: msg.channel_id || authorizedTarget!.id,
          messageId: msg.id,
          editedTimestamp: msg.edited_timestamp ?? new Date().toISOString(),
        };
        break;
      }

      case "discord_upload_file": {
        const attachmentId = String(args.attachmentId);
        const [attachmentRow] = await db
          .select({
            attachment: issueAttachments,
            asset: assets,
          })
          .from(issueAttachments)
          .innerJoin(
            assets,
            and(
              eq(assets.id, issueAttachments.assetId),
              eq(assets.companyId, binding.companyId),
            ),
          )
          .where(
            and(
              eq(issueAttachments.companyId, binding.companyId),
              eq(issueAttachments.issueId, binding.issueId),
              eq(issueAttachments.id, attachmentId),
            ),
          )
          .limit(1);
        if (!attachmentRow) {
          throw unprocessable(
            "Paperclip task attachment not found on this task",
            { code: "discord_attachment_invalid" },
          );
        }
        if (
          attachmentRow.asset.byteSize <= 0 ||
          attachmentRow.asset.byteSize > MAX_BUFFERED_ATTACHMENT_BYTES
        ) {
          throw unprocessable(
            "Attachment size is outside Discord upload limits",
            { code: "discord_attachment_invalid" },
          );
        }
        const storage = getStorageService();
        const object = await storage.getObject(
          binding.companyId,
          attachmentRow.asset.objectKey,
        );
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of object.stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_BUFFERED_ATTACHMENT_BYTES) {
            throw unprocessable(
              "Attachment size exceeded Discord upload limits",
              { code: "discord_attachment_invalid" },
            );
          }
          chunks.push(buf);
        }
        const bytes = Buffer.concat(chunks);
        const filename = sanitizeUploadFilename(
          attachmentRow.asset.originalFilename ?? "attachment",
        );
        const msg = await client.uploadFile(authorizedTarget!.id, {
          filename,
          contentType:
            attachmentRow.asset.contentType ?? "application/octet-stream",
          bytes,
          content:
            typeof args.text === "string" && args.text.length > 0
              ? args.text
              : undefined,
          replyToMessageId:
            typeof args.replyToMessageId === "string"
              ? args.replyToMessageId
              : undefined,
        });
        receipt = {
          channel: msg.channel_id || authorizedTarget!.id,
          messageId: msg.id,
          filename,
          byteSize: bytes.byteLength,
          attachments: (msg.attachments ?? []).map((att) => ({
            id: att.id,
            filename: att.filename,
            size: att.size,
            contentType: att.content_type ?? null,
          })),
        };
        break;
      }

      case "discord_add_reaction": {
        await client.addReaction(
          authorizedTarget!.id,
          String(args.messageId),
          String(args.emoji),
        );
        receipt = {
          channel: authorizedTarget!.id,
          messageId: String(args.messageId),
          emoji: String(args.emoji),
          added: true,
        };
        break;
      }

      case "discord_remove_reaction": {
        await client.removeOwnReaction(
          authorizedTarget!.id,
          String(args.messageId),
          String(args.emoji),
        );
        receipt = {
          channel: authorizedTarget!.id,
          messageId: String(args.messageId),
          emoji: String(args.emoji),
          removed: true,
        };
        break;
      }

      case "discord_pin_message": {
        await client.pinMessage(authorizedTarget!.id, String(args.messageId));
        receipt = {
          channel: authorizedTarget!.id,
          messageId: String(args.messageId),
          pinned: true,
        };
        break;
      }

      case "discord_unpin_message": {
        await client.unpinMessage(authorizedTarget!.id, String(args.messageId));
        receipt = {
          channel: authorizedTarget!.id,
          messageId: String(args.messageId),
          unpinned: true,
        };
        break;
      }

      case "discord_delete_message": {
        await client.deleteMessage(
          authorizedTarget!.id,
          String(args.messageId),
        );
        receipt = {
          channel: authorizedTarget!.id,
          messageId: String(args.messageId),
          deleted: true,
        };
        break;
      }

      default:
        throw forbidden(`Unsupported Discord write tool: ${tool.name}`);
    }

    await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "processed",
          result: receipt,
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, action.id));
      await logActivity(tx as unknown as Db, {
        companyId: binding.companyId,
        actorType: "agent",
        actorId: binding.agentId,
        runId: binding.runId,
        action: `discord.${tool.name}`,
        entityType: "chat_action",
        entityId: action.id,
        issueId: binding.issueId,
        details: {
          endpointId: authority.endpoint.id,
          tool: tool.name,
          channel: targetChannelId ?? (receipt.channel as string | null) ?? null,
        },
      });
    });

    return {
      actionId: action.id,
      state: "delivered",
      receipt,
    };
  } catch (error) {
    const isDefinite = !transportStarted || isDefiniteDiscordWriteError(error);
    const details =
      error instanceof HttpError &&
      error.details &&
      typeof error.details === "object" &&
      !Array.isArray(error.details)
        ? (error.details as DiscordObject)
        : {};
    const code =
      typeof details.code === "string"
        ? details.code
        : !transportStarted
          ? "discord_preflight_failed"
          : isDefinite
            ? "discord_operation_rejected"
            : "discord_transport_uncertain";
    const isRateLimited =
      error instanceof HttpError &&
      error.status === 429 &&
      code === "discord_rate_limited";

    await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: isDefinite ? "failed" : "uncertain",
          result: {
            code,
            retryable: isRateLimited,
            ...(typeof details.retryAt === "string"
              ? { retryAt: details.retryAt }
              : {}),
            ...(typeof details.retryAfterMs === "number"
              ? { retryAfterMs: details.retryAfterMs }
              : {}),
            message:
              error instanceof Error ? error.message : "Discord write failed",
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, action.id));
    });

    throw error;
  }
}

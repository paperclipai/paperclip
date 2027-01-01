import { createHash } from "node:crypto";
import {
  assets,
  chatActions,
  chatDeliveries,
  chatMessageLinks,
  chatPublications,
  issueAttachments,
  toolInvocations,
  type Db,
} from "@paperclipai/db";
import { MICROSOFT_TEAMS_TOOLS } from "@paperclipai/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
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
  prepareMicrosoftTeamsToolUploadConsent,
  publicTeamsActionDeliveryState,
  teamsUploadActionStatusForPhase,
} from "./microsoft-teams-tool-file-consent.js";
import { reconcileMicrosoftTeamsToolUploadAction } from "./microsoft-teams-tool-file-recovery.js";
import {
  authorizeMicrosoftTeamsWrite,
  recordTeamsOriginBoundary,
  type AuthorizedTeamsConversation,
} from "./microsoft-teams-access.js";
import {
  resolveMicrosoftTeamsTaskAuthority,
  type MicrosoftTeamsTaskAuthority,
  type MicrosoftTeamsTaskBinding,
} from "./microsoft-teams-authority.js";
import {
  createMicrosoftTeamsClient,
  normalizeBaseTeamsConversationId,
  teamsObject,
  type MicrosoftTeamsClient,
  type TeamsObject,
} from "./microsoft-teams-client.js";
import { isDefiniteMicrosoftTeamsWriteError } from "./microsoft-teams-write-errors.js";

export {
  MICROSOFT_TEAMS_DEFINITE_PREFLIGHT_REJECTION_CODES,
  MICROSOFT_TEAMS_UNCERTAIN_ERROR_CODES,
  isDefiniteMicrosoftTeamsPreflightRejectionCode,
  isDefiniteMicrosoftTeamsWriteError,
} from "./microsoft-teams-write-errors.js";

async function resolveRequesterProviderUserId(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  client: MicrosoftTeamsClient,
): Promise<string> {
  // 1. Check admitted deliveries for this linked principal to find their verified Bot Framework 29:... ID.
  const [delivery] = await db
    .select({ normalizedEvent: chatDeliveries.normalizedEvent })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.companyId, authority.endpoint.companyId),
        eq(chatDeliveries.endpointId, authority.endpoint.id),
        eq(chatDeliveries.principalId, authority.principalId),
        eq(chatDeliveries.state, "processed"),
      ),
    )
    .orderBy(desc(chatDeliveries.receivedAt))
    .limit(1);

  const event = teamsObject(delivery?.normalizedEvent);
  const personalRecipient = teamsObject(event.teamsPersonalRecipient);
  if (
    typeof personalRecipient.providerUserId === "string" &&
    personalRecipient.providerUserId.length > 0 &&
    typeof personalRecipient.aadObjectId === "string" &&
    personalRecipient.aadObjectId.toLowerCase() ===
      authority.teamsUserId.toLowerCase()
  ) {
    return personalRecipient.providerUserId;
  }

  // 2. If the task has a bound conversation, look up the requester in its roster.
  if (authority.conversation) {
    const baseId = normalizeBaseTeamsConversationId(
      authority.conversation.externalConversationId,
    );
    if (baseId) {
      let token = "";
      for (let i = 0; i < 10; i++) {
        const page = await client
          .getPagedMembers({
            conversationId: baseId,
            pageSize: 200,
            ...(token ? { continuationToken: token } : {}),
          })
          .catch(() => ({ members: [], continuationToken: "" }));
        const match = page.members.find(
          (m) =>
            typeof m.aadObjectId === "string" &&
            m.aadObjectId.toLowerCase() ===
              authority.teamsUserId.toLowerCase() &&
            typeof m.id === "string" &&
            m.id.length > 0,
        );
        if (match && typeof match.id === "string") {
          return match.id;
        }
        if (!page.continuationToken || page.continuationToken === token) break;
        token = page.continuationToken;
      }
    }
  }

  // 3. Fallback to Entra object ID when opening a fresh proactive 1:1 DM;
  // Bot Framework Connector v3 accepts either 29:... or 8:orgid:<aadObjectId> / aadObjectId.
  return `8:orgid:${authority.teamsUserId}`;
}

async function verifyBotAuthoredTeamsMessage(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  client: MicrosoftTeamsClient,
  target: AuthorizedTeamsConversation,
  messageId: string,
  replyToId?: string,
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
          eq(chatActions.kind, "teams_tool_write"),
          inArray(chatActions.status, ["processed", "awaiting_consent"]),
          sql`(${chatActions.result}->>'messageId' = ${messageId} or ${chatActions.result}->>'fileInfoMessageId' = ${messageId})`,
          sql`${chatActions.result}->>'conversation' = ${target.id}`,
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

  if (toolAction.length > 0 || publication.length > 0 || outboundLink.length > 0) {
    return;
  }

  // 2. For channels and group chats with Graph RSC, verify author application ID directly.
  if (target.surface === "channel" && target.channelContext) {
    const graphMsg = await (replyToId
      ? client.getGraphChannelReply({
          aadGroupId: target.channelContext.teamId,
          channelId: target.channelContext.channelId,
          messageId: replyToId,
          replyId: messageId,
        })
      : client.getGraphChannelMessage({
          aadGroupId: target.channelContext.teamId,
          channelId: target.channelContext.channelId,
          messageId,
        })
    ).catch(() => null);
    const from = teamsObject(graphMsg?.from);
    const app = teamsObject(from.application);
    if (
      typeof app.id === "string" &&
      app.id.toLowerCase() === authority.botAppId.toLowerCase() &&
      !from.user
    ) {
      return;
    }
  } else if (target.surface === "groupChat") {
    const graphMsg = await client
      .getGraphChatMessage({ chatId: target.id, messageId })
      .catch(() => null);
    const from = teamsObject(graphMsg?.from);
    const app = teamsObject(from.application);
    if (
      typeof app.id === "string" &&
      app.id.toLowerCase() === authority.botAppId.toLowerCase() &&
      !from.user
    ) {
      return;
    }
  }

  throw forbidden("Only this bot's own messages can be modified or deleted", {
    code: "teams_not_bot_message",
  });
}

function sanitizeConsentFilename(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
    .replace(/\.+$/, "");
  return (cleaned || "attachment").slice(0, 255);
}

export function sanitizePublicTeamsReceipt(raw: unknown): TeamsObject {
  const copy = { ...teamsObject(raw) };
  delete copy.sealedConsentBinding;
  delete copy.sealedUploadCapability;
  delete copy.consentTokenSha256;
  delete copy.consentAuthorityDigest;
  delete copy.consentAuthority;
  delete copy.consentAttemptId;
  delete copy.consentAttemptExpiresAt;
  return copy;
}

function extractInlineThreadMessageId(rawConversation: string): string | undefined {
  const match = /;messageid=([^;\s]+)/i.exec(rawConversation);
  return match?.[1] ? match[1] : undefined;
}

function resolveEffectiveReplyToId(args: TeamsObject): string | undefined {
  if (typeof args.replyToId === "string" && args.replyToId.trim().length > 0) {
    return args.replyToId.trim();
  }
  if (typeof args.conversation === "string") {
    return extractInlineThreadMessageId(args.conversation);
  }
  return undefined;
}

export async function executeMicrosoftTeamsWrite(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
  name: string,
  args: TeamsObject,
  invocationId: string | undefined,
  fetchImpl: typeof fetch = fetch,
  requestedArgs?: TeamsObject,
) {
  const tool = MICROSOFT_TEAMS_TOOLS.find((t) => t.name === name)!;
  let authority = await resolveMicrosoftTeamsTaskAuthority(db, binding);
  if (authority.workMode !== "standard") {
    throw forbidden(
      `Microsoft Teams writes require standard work mode (current task mode: ${authority.workMode})`,
      {
        code: "teams_write_requires_standard_mode",
        workMode: authority.workMode,
      },
    );
  }

  const [invocation] = invocationId
    ? await db
        .select()
        .from(toolInvocations)
        .where(
          and(
            eq(toolInvocations.companyId, binding.companyId),
            eq(toolInvocations.id, invocationId),
            eq(toolInvocations.runId, binding.runId),
            eq(toolInvocations.agentId, binding.agentId),
            eq(toolInvocations.connectionId, authority.endpoint.connectionId),
          ),
        )
    : [];
  if (
    !invocation ||
    invocation.status !== "executing" ||
    (tool.risk === "approval" && invocation.approvalState !== "approved")
  ) {
    throw forbidden(
      "Microsoft Teams writes require a governed invocation and any required approval",
      { code: "teams_approval_required" },
    );
  }

  const client = createMicrosoftTeamsClient(
    db,
    {
      companyId: binding.companyId,
      endpointId: authority.endpoint.id,
      tenantId: authority.tenantId,
      clientId: authority.clientId,
      clientSecret: authority.clientSecret,
    },
    fetchImpl,
  );

  await recordTeamsOriginBoundary(db, authority, client);

  let preflightTarget: AuthorizedTeamsConversation | null = null;
  if (name === "teams_open_dm") {
    if (!authority.endpoint.allowDirectMessages) {
      throw forbidden(
        "Direct messages are disabled for this Teams connection",
        { code: "teams_dm_disabled" },
      );
    }
  } else {
    preflightTarget = await authorizeMicrosoftTeamsWrite(
      db,
      authority,
      client,
      String(args.conversation),
    );
    if (name === "teams_upload_file" && preflightTarget.surface !== "personal") {
      throw forbidden(
        "Microsoft Teams native file uploads are supported only in 1:1 direct messages with the linked requester (file-consent card). For channels or group chats, share an accessible Paperclip deliverable link or call teams_open_dm first.",
        { code: "teams_upload_requires_personal_dm" },
      );
    }
    if (name === "teams_update_message" || name === "teams_delete_message") {
      await verifyBotAuthoredTeamsMessage(
        db,
        authority,
        client,
        preflightTarget,
        String(args.messageId),
        typeof args.replyToId === "string" ? args.replyToId : undefined,
      );
    }
  }

  const hash = createHash("sha256")
    .update(JSON.stringify({ name, args }))
    .digest("hex");
  const key = `teams-tool:${binding.issueId}:${args.idempotencyKey}`;
  const preflightReplyToId = resolveEffectiveReplyToId(args);
  const targetThreadKey =
    preflightTarget !== null
      ? preflightReplyToId
        ? `${preflightTarget.id};messageid=${preflightReplyToId}`
        : preflightTarget.id
      : null;
  const targetThreadToken =
    targetThreadKey !== null
      ? Buffer.from(targetThreadKey, "utf8").toString("base64url")
      : null;

  const [created] = await db.transaction(async (tx) => {
    await notifyChatPublicationWork(tx);
    return tx
      .insert(chatActions)
      .values({
        companyId: binding.companyId,
        endpointId: authority.endpoint.id,
        conversationId: authority.conversation?.id ?? null,
        principalId: authority.principalId,
        kind: "teams_tool_write",
        providerActionId: key,
        status: "received",
        payload: {
          name,
          args,
          requestedArgs: requestedArgs ?? args,
          hash,
          binding,
          userId: authority.userId,
          revision: authority.revision,
          invocationId,
          ...(targetThreadKey !== null
            ? { targetThreadKey, targetThreadToken }
            : {}),
        },
      })
      .onConflictDoNothing()
      .returning();
  });

  let action =
    created ??
    (
      await db
        .select()
        .from(chatActions)
        .where(
          and(
            eq(chatActions.endpointId, authority.endpoint.id),
            eq(chatActions.providerActionId, key),
          ),
        )
    )[0]!;

  if (
    action.payload.hash !== hash ||
    action.payload.userId !== authority.userId
  ) {
    throw conflict(
      "Idempotency key already belongs to a different Microsoft Teams operation",
      { code: "teams_idempotency_conflict" },
    );
  }
  if (name === "teams_upload_file" && action.status === "awaiting_consent") {
    action = await reconcileMicrosoftTeamsToolUploadAction(
      db,
      authority,
      client,
      action,
      { fetchImpl },
    );
  }
  if (
    action.status === "processed" ||
    action.status === "awaiting_consent"
  ) {
    return {
      actionId: action.id,
      state: publicTeamsActionDeliveryState(action),
      ...sanitizePublicTeamsReceipt(action.result),
    };
  }
  if (action.status === "failed") {
    const priorCode =
      typeof teamsObject(action.result).code === "string"
        ? String(teamsObject(action.result).code)
        : "teams_delivery_failed";
    throw unprocessable(
      "A previous Microsoft Teams write with this idempotency key failed and did not deliver. Use a new idempotency key after resolving the cause.",
      { code: priorCode, actionId: action.id, state: "failed" },
    );
  }
  if (action.status !== "received") {
    throw conflict(
      "A Microsoft Teams write with this idempotency key is still processing or has an uncertain delivery state. Do not retry with another key; inspect teams_delivery first.",
      {
        code: "teams_delivery_uncertain",
        actionId: action.id,
        state: action.status,
      },
    );
  }

  const [claimed] = await db.transaction(async (tx) => {
    await notifyChatPublicationWork(tx);
    return tx
      .update(chatActions)
      .set({ status: "processing", updatedAt: new Date() })
      .where(
        and(eq(chatActions.id, action.id), eq(chatActions.status, "received")),
      )
      .returning();
  });
  if (!claimed) {
    throw conflict(
      "This Microsoft Teams write is already being processed. Inspect teams_delivery before retrying.",
      {
        code: "teams_delivery_processing",
        actionId: action.id,
        state: "processing",
      },
    );
  }

  try {
    authority = await resolveMicrosoftTeamsTaskAuthority(db, binding);
    if (authority.workMode !== "standard") {
      throw forbidden(
        `Microsoft Teams writes require standard work mode (current task mode: ${authority.workMode})`,
        {
          code: "teams_write_requires_standard_mode",
          workMode: authority.workMode,
        },
      );
    }
    if (authority.revision !== action.payload.revision) {
      throw forbidden(
        "Microsoft Teams authorization changed after this operation was queued",
        { code: "teams_authorization_changed" },
      );
    }

    let receipt: TeamsObject;

    if (name === "teams_open_dm") {
      if (!authority.endpoint.allowDirectMessages) {
        throw forbidden(
          "Direct messages are disabled for this Teams connection",
          { code: "teams_dm_disabled" },
        );
      }
      const providerUserId = await resolveRequesterProviderUserId(
        db,
        authority,
        client,
      );
      const createdDm = await client.openDm({
        providerUserId,
        tenantId: authority.tenantId,
        fallbackConversationId:
          authority.conversation?.externalConversationId ?? null,
      });
      if (typeof createdDm.id !== "string" || !createdDm.id) {
        throw unprocessable(
          "Microsoft Teams did not return a conversation ID for the 1:1 DM",
          { code: "teams_invalid_response" },
        );
      }
      receipt = {
        conversation: normalizeBaseTeamsConversationId(createdDm.id),
      };
    } else {
      const target = await authorizeMicrosoftTeamsWrite(
        db,
        authority,
        client,
        String(args.conversation),
      );
      if (name === "teams_post_message") {
        const effectiveReplyToId = resolveEffectiveReplyToId(args);
        const res = await client.postActivity({
          conversationId: target.id,
          replyToId: effectiveReplyToId,
          activity: {
            text: String(args.text),
            textFormat: "markdown",
            channelData: {
              paperclipIdempotencyKey: String(args.idempotencyKey),
            },
          },
        });
        const postedMessageId =
          typeof res.id === "string" ? res.id.trim() : "";
        if (!postedMessageId) {
          throw unprocessable(
            "Microsoft Teams did not return a message ID for the posted message",
            { code: "teams_invalid_response" },
          );
        }
        receipt = {
          conversation: target.id,
          messageId: postedMessageId,
          ...(effectiveReplyToId ? { replyToId: effectiveReplyToId } : {}),
        };
      } else if (name === "teams_update_message") {
        await verifyBotAuthoredTeamsMessage(
          db,
          authority,
          client,
          target,
          String(args.messageId),
          typeof args.replyToId === "string" ? args.replyToId : undefined,
        );
        const res = await client.updateActivity({
          conversationId: target.id,
          replyToId:
            typeof args.replyToId === "string" ? args.replyToId : undefined,
          activityId: String(args.messageId),
          activity: {
            text: String(args.text),
            textFormat: "markdown",
          },
        });
        receipt = {
          conversation: target.id,
          messageId:
            typeof res.id === "string" ? res.id : String(args.messageId),
        };
      } else if (name === "teams_delete_message") {
        await verifyBotAuthoredTeamsMessage(
          db,
          authority,
          client,
          target,
          String(args.messageId),
          typeof args.replyToId === "string" ? args.replyToId : undefined,
        );
        await client.deleteActivity({
          conversationId: target.id,
          replyToId:
            typeof args.replyToId === "string" ? args.replyToId : undefined,
          activityId: String(args.messageId),
        });
        receipt = {
          conversation: target.id,
          deletedMessageId: String(args.messageId),
        };
      } else if (name === "teams_upload_file") {
        if (target.surface !== "personal") {
          throw forbidden(
            "Microsoft Teams native file uploads are supported only in 1:1 direct messages with the linked requester (file-consent card). For channels or group chats, share an accessible Paperclip deliverable link or call teams_open_dm first.",
            { code: "teams_upload_requires_personal_dm" },
          );
        }
        const maxBytes = Math.min(MAX_BUFFERED_ATTACHMENT_BYTES, 20 * 1024 * 1024);
        const [attachment] = await db
          .select({ asset: assets })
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
              eq(issueAttachments.id, String(args.attachmentId)),
              eq(issueAttachments.companyId, binding.companyId),
              eq(issueAttachments.issueId, binding.issueId),
            ),
          );
        if (
          !attachment ||
          attachment.asset.byteSize <= 0 ||
          attachment.asset.byteSize > maxBytes
        ) {
          throw forbidden(
            "Upload requires a valid attachment on this task, at most 20 MB",
            { code: "teams_attachment_invalid" },
          );
        }
        const stored = await getStorageService().getObject(
          binding.companyId,
          attachment.asset.objectKey,
        );
        const chunks: Buffer[] = [];
        let count = 0;
        try {
          for await (const chunk of stored.stream) {
            const bytes = Buffer.from(chunk);
            count += bytes.length;
            if (count > maxBytes) {
              throw forbidden("Attachment exceeds upload limit", {
                code: "teams_attachment_invalid",
              });
            }
            chunks.push(bytes);
          }
        } finally {
          stored.stream.destroy();
        }
        const bytes = Buffer.concat(chunks);
        if (
          createHash("sha256").update(bytes).digest("hex") !==
          attachment.asset.sha256
        ) {
          throw forbidden("Attachment changed before upload", {
            code: "teams_attachment_invalid",
          });
        }
        const filename = sanitizeConsentFilename(
          typeof args.title === "string" && args.title.trim()
            ? args.title
            : (attachment.asset.originalFilename ?? "attachment"),
        );
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        const { consentCard, persistedConsentState } =
          await prepareMicrosoftTeamsToolUploadConsent({
            actionId: action.id,
            companyId: binding.companyId,
            endpointId: authority.endpoint.id,
            tenantId: authority.tenantId,
            botAppId: authority.botAppId,
            aadObjectId: authority.teamsUserId,
            snapshot: {
              responsibleUserId: authority.userId,
              principalId: authority.principalId,
              issueId: binding.issueId,
              agentId: binding.agentId,
              runId: binding.runId,
              identityContextId: authority.identityContextId ?? null,
              attachmentId: String(args.attachmentId),
              sha256: attachment.asset.sha256,
              byteSize: bytes.length,
              filename,
              conversationId: target.id,
              requesterBotUserId: target.requesterMember.id,
              sourceGeneration: authority.conversation?.sessionGeneration ?? 1,
              sourceDigest: hash,
              expiresAt,
            },
          });
        // Persist sealed consent capability BEFORE dispatching the card so even an
        // immediate callback racing the POST response can be authenticated safely.
        await db
          .update(chatActions)
          .set({
            result: persistedConsentState,
            updatedAt: new Date(),
          })
          .where(eq(chatActions.id, action.id));
        const res = await client.postActivity({
          conversationId: target.id,
          activity: {
            attachments: [consentCard],
            channelData: {
              paperclipIdempotencyKey: String(args.idempotencyKey),
            },
          },
        });
        const cardMessageId =
          typeof res.id === "string" ? res.id.trim() : "";
        if (!cardMessageId) {
          throw unprocessable(
            "Microsoft Teams did not return a message ID for the file-consent card",
            { code: "teams_invalid_response" },
          );
        }
        receipt = {
          ...persistedConsentState,
          conversation: target.id,
          messageId: cardMessageId,
          consentCardMessageId: cardMessageId,
          attachmentId: String(args.attachmentId),
          filename,
          consentCardSent: true,
          consentPhase: "awaiting_consent",
        };
      } else {
        throw forbidden("Unsupported Microsoft Teams write tool");
      }
    }

    const [settledAction] = await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      if (name === "teams_upload_file") {
        const [current] = await tx
          .select()
          .from(chatActions)
          .where(eq(chatActions.id, action.id))
          .for("update");
        const currentRes = teamsObject(current?.result);
        const currentPhase =
          typeof currentRes.consentPhase === "string"
            ? currentRes.consentPhase
            : "consent_sending";
        // Preserve any phase already advanced by an early fileConsent/invoke callback.
        const nextPhase =
          currentPhase === "consent_sending"
            ? "awaiting_consent"
            : currentPhase;
        const mergedReceipt: TeamsObject = {
          ...receipt,
          ...currentRes,
          conversation: receipt.conversation,
          messageId: receipt.messageId,
          consentCardMessageId: receipt.consentCardMessageId,
          attachmentId: receipt.attachmentId,
          filename: receipt.filename,
          consentCardSent: true,
          consentPhase: nextPhase,
        };
        const nextStatus = teamsUploadActionStatusForPhase(nextPhase);
        return tx
          .update(chatActions)
          .set({
            status: nextStatus,
            result: mergedReceipt,
            updatedAt: new Date(),
          })
          .where(eq(chatActions.id, action.id))
          .returning();
      }
      return tx
        .update(chatActions)
        .set({ status: "processed", result: receipt, updatedAt: new Date() })
        .where(eq(chatActions.id, action.id))
        .returning();
    });
    await logActivity(db, {
      companyId: binding.companyId,
      actorType: "agent",
      actorId: binding.agentId,
      agentId: binding.agentId,
      runId: binding.runId,
      action: "chat.microsoft_teams_tool.executed",
      entityType: "chat_endpoint",
      entityId: authority.endpoint.id,
      details: { actionId: action.id, tool: name },
    });
    const finalAction = settledAction ?? {
      status: name === "teams_upload_file" ? "awaiting_consent" : "processed",
      payload: action.payload,
      result: receipt,
    };
    return {
      actionId: action.id,
      state: publicTeamsActionDeliveryState(finalAction),
      ...sanitizePublicTeamsReceipt(finalAction.result),
    };
  } catch (error) {
    const details = error instanceof HttpError ? teamsObject(error.details) : {};
    const definite = isDefiniteMicrosoftTeamsWriteError(error);
    await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      return tx
        .update(chatActions)
        .set({
          status: definite ? "failed" : "uncertain",
          result: sql`coalesce(${chatActions.result}, '{}'::jsonb) || ${JSON.stringify({
            code: details.code ?? "teams_delivery_uncertain",
            ...(error instanceof HttpError && error.status === 429
              ? {
                  retryAt: new Date(
                    Date.now() + Number(details.retryAfterSeconds ?? 60) * 1000,
                  ).toISOString(),
                }
              : {}),
          })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(chatActions.id, action.id),
            eq(chatActions.status, "processing"),
          ),
        );
    });
    if (error instanceof HttpError) {
      error.details = {
        ...details,
        actionId: action.id,
        state: definite ? "failed" : "uncertain",
      };
    }
    throw error;
  }
}

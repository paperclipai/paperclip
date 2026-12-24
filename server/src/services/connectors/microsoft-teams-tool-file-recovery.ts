import { randomUUID } from "node:crypto";
import { chatActions, type toolConnections, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { conflict, notFound } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import {
  exchangeTeamsFileUpload,
  restoreTeamsFileConsentBinding,
  restoreTeamsFileUpload,
  type TeamsFileCiphertext,
  type TeamsFileConsentBinding,
  type TeamsFileUploadCapability,
} from "../chat-teams-file-consent.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import type { MicrosoftTeamsTaskAuthority } from "./microsoft-teams-authority.js";
import { teamsObject, type MicrosoftTeamsClient } from "./microsoft-teams-client.js";
import {
  buildToolUploadPrivateContext,
  parseToolUploadSnapshot,
  TOOL_UPLOAD_ATTEMPT_LEASE_MS,
} from "./microsoft-teams-tool-file-consent.js";
import {
  executeClaimedToolUploadStages,
  verifyCurrentToolUploadAuthorityInTx,
  verifyLiveGovernedUploadRevision,
} from "./microsoft-teams-tool-file-execution.js";

export async function reconcileMicrosoftTeamsToolUploadAction(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  client: MicrosoftTeamsClient,
  action: typeof chatActions.$inferSelect,
  options: {
    uploadRequest?: Parameters<typeof exchangeTeamsFileUpload>[0]["request"];
    fetchImpl?: typeof fetch;
  } = {},
): Promise<typeof chatActions.$inferSelect> {
  const payloadObj = teamsObject(action.payload);
  if (payloadObj.name !== "teams_upload_file") return action;
  const resObj = teamsObject(action.result);
  const snapshot = parseToolUploadSnapshot(teamsObject(resObj.consentAuthority));
  if (!snapshot) return action;

  const rawBinding = teamsObject(payloadObj.binding);
  const scope = {
    companyId: action.companyId,
    endpointId: action.endpointId,
    tenantId: authority.tenantId,
    botAppId: authority.botAppId,
    aadObjectId: authority.teamsUserId,
    agentId:
      typeof rawBinding.agentId === "string"
        ? rawBinding.agentId
        : (snapshot.agentId ?? null),
    runId:
      typeof rawBinding.runId === "string"
        ? rawBinding.runId
        : (snapshot.runId ?? null),
    identityContextId:
      typeof rawBinding.identityContextId === "string"
        ? rawBinding.identityContextId
        : (snapshot.identityContextId ?? null),
    conversationId: action.conversationId ?? null,
  };

  type ReconcilePlan =
    | { kind: "settled" }
    | {
        kind: "resume";
        stage: "upload" | "file_info";
        attemptId: string;
        binding: TeamsFileConsentBinding;
        upload: TeamsFileUploadCapability;
        connection: typeof toolConnections.$inferSelect;
        objectKey: string;
      };

  const plan = await db.transaction(async (tx): Promise<ReconcilePlan> => {
    const txVerified = await verifyCurrentToolUploadAuthorityInTx(
      tx,
      scope,
      snapshot,
      payloadObj,
    );
    const verified =
      txVerified &&
      (await verifyLiveGovernedUploadRevision(
        tx as unknown as Db,
        payloadObj,
        scope,
        snapshot,
        txVerified,
      ))
        ? txVerified
        : null;
    const [locked] = await tx
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, action.id))
      .for("update");
    if (!locked) return { kind: "settled" };
    const curRes = teamsObject(locked.result);
    const phase =
      typeof curRes.consentPhase === "string"
        ? curRes.consentPhase
        : "awaiting_consent";

    if (
      (phase === "uploading" || phase === "file_info_sending") &&
      typeof curRes.consentAttemptExpiresAt === "string" &&
      Date.parse(curRes.consentAttemptExpiresAt) <= Date.now()
    ) {
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "uncertain",
          result: {
            ...curRes,
            code: "teams_delivery_uncertain",
            consentPhase:
              phase === "uploading" ? "upload_unknown" : "file_info_unknown",
            consentReason: "worker_outcome_unknown",
            consentAttemptId: null,
            consentAttemptExpiresAt: null,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, locked.id));
      return { kind: "settled" };
    }

    if (
      (phase === "consent_sending" ||
        phase === "awaiting_consent" ||
        phase === "upload_pending") &&
      Date.parse(snapshot.expiresAt) <= Date.now()
    ) {
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "failed",
          result: {
            ...curRes,
            code: "unused_consent_expired",
            consentPhase: "expired",
            consentReason: "unused_consent_expired",
            consentAttemptId: null,
            consentAttemptExpiresAt: null,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, locked.id));
      return { kind: "settled" };
    }

    if (phase !== "upload_pending" && phase !== "file_info_pending") {
      return { kind: "settled" };
    }

    if (!verified) {
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "failed",
          result: {
            ...curRes,
            code: "teams_authorization_changed",
            consentPhase: "cancelled",
            consentReason: "authorization_changed",
            consentAttemptId: null,
            consentAttemptExpiresAt: null,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, locked.id));
      return { kind: "settled" };
    }

    const authorityDigest =
      typeof curRes.consentAuthorityDigest === "string"
        ? curRes.consentAuthorityDigest
        : "";
    const privateCtx = buildToolUploadPrivateContext(
      locked.companyId,
      locked.endpointId,
      locked.id,
      authorityDigest,
    );
    try {
      const storedBinding = await restoreTeamsFileConsentBinding(
        privateCtx,
        teamsObject(curRes.sealedConsentBinding) as TeamsFileCiphertext,
      );
      const restoredUpload = await restoreTeamsFileUpload(
        privateCtx,
        storedBinding,
        teamsObject(curRes.sealedUploadCapability) as TeamsFileCiphertext,
      );
      const attemptId = randomUUID();
      const stage = phase === "upload_pending" ? "upload" : "file_info";
      await tx
        .update(chatActions)
        .set({
          status: "awaiting_consent",
          result: {
            ...curRes,
            consentPhase:
              stage === "upload" ? "uploading" : "file_info_sending",
            consentAttemptId: attemptId,
            consentAttemptExpiresAt: new Date(
              Date.now() + TOOL_UPLOAD_ATTEMPT_LEASE_MS,
            ).toISOString(),
            consentReason: null,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, locked.id));
      return {
        kind: "resume",
        stage,
        attemptId,
        binding: storedBinding,
        upload: restoredUpload,
        connection: verified.connection,
        objectKey: verified.asset.objectKey,
      };
    } catch {
      return { kind: "settled" };
    }
  });

  if (plan.kind === "resume") {
    await executeClaimedToolUploadStages({
      db,
      actionId: action.id,
      attemptId: plan.attemptId,
      stage: plan.stage,
      scope,
      payload: payloadObj,
      snapshot,
      binding: plan.binding,
      upload: plan.upload,
      connection: plan.connection,
      objectKey: plan.objectKey,
      options: {
        uploadRequest: options.uploadRequest,
        fetchImpl: options.fetchImpl,
        sendUploadedFileCard: async (_threadId, card) => {
          const sent = await client.postActivity({
            conversationId: plan.binding.conversationId,
            activity: { attachments: [card] },
          });
          return { id: typeof sent.id === "string" ? sent.id : "" };
        },
      },
    }).catch(() => undefined);
  }

  const [refreshed] = await db
    .select()
    .from(chatActions)
    .where(eq(chatActions.id, action.id));
  return refreshed ?? action;
}

export async function resolveMicrosoftTeamsToolWriteAction(
  db: Db,
  input: {
    endpointId: string;
    actionId: string;
    resolution: "mark_delivered" | "retry_anyway" | "cancel";
    userId: string;
  },
): Promise<boolean> {
  const [candidate] = await db
    .select({ id: chatActions.id })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.endpointId, input.endpointId),
        eq(chatActions.id, input.actionId),
        eq(chatActions.kind, "teams_tool_write"),
      ),
    )
    .limit(1);
  if (!candidate) return false;

  await db.transaction(async (tx) => {
    const [action] = await tx
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, input.endpointId),
          eq(chatActions.id, input.actionId),
          eq(chatActions.kind, "teams_tool_write"),
        ),
      )
      .for("update");
    if (!action) throw notFound("Provider action not found");
    if (action.status !== "uncertain") {
      throw conflict(
        "Only an unconfirmed Microsoft Teams tool action needs operator resolution",
        { code: "chat_action_resolution_not_required" },
      );
    }

    const payloadObj = teamsObject(action.payload);
    const resObj = teamsObject(action.result);
    const isUpload = payloadObj.name === "teams_upload_file";
    const phase =
      typeof resObj.consentPhase === "string" ? resObj.consentPhase : null;

    if (input.resolution === "retry_anyway") {
      if (
        !isUpload ||
        (phase !== "upload_unknown" && phase !== "file_info_unknown") ||
        !resObj.sealedUploadCapability
      ) {
        throw conflict(
          "This unconfirmed Microsoft Teams action cannot be retried automatically; mark it delivered or cancel it",
          { code: "chat_action_retry_context_missing" },
        );
      }
      const nextPhase =
        phase === "upload_unknown" ? "upload_pending" : "file_info_pending";
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "awaiting_consent",
          result: {
            ...resObj,
            consentPhase: nextPhase,
            consentReason: null,
            code: "teams_tool_write_retry_requested",
          },
          updatedAt: new Date(),
        })
        .where(
          and(eq(chatActions.id, action.id), eq(chatActions.status, "uncertain")),
        );
    } else {
      const nextStatus =
        input.resolution === "mark_delivered" ? "processed" : "failed";
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: nextStatus,
          result: {
            ...resObj,
            ...(isUpload
              ? {
                  consentPhase:
                    input.resolution === "mark_delivered"
                      ? "delivered"
                      : "cancelled",
                  operatorConfirmed: input.resolution === "mark_delivered",
                }
              : {}),
            code:
              input.resolution === "mark_delivered"
                ? "teams_tool_write_marked_delivered_by_operator"
                : "teams_tool_write_cancelled_by_operator",
            retryable: false,
            retryAt: null,
          },
          updatedAt: new Date(),
        })
        .where(
          and(eq(chatActions.id, action.id), eq(chatActions.status, "uncertain")),
        );
    }

    await logActivity(tx as unknown as Db, {
      companyId: action.companyId,
      actorType: "user",
      actorId: input.userId,
      action: `chat.provider_effect_${input.resolution}`,
      entityType: "chat_action",
      entityId: action.id,
      details: {
        endpointId: input.endpointId,
        previousState: "uncertain",
        resolution: input.resolution,
      },
    });
  });

  return true;
}

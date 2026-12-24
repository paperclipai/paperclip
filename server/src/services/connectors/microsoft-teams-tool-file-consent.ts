import { createHash, randomUUID } from "node:crypto";
import { chatActions, type toolConnections, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import {
  bindEarlyTeamsFileConsent,
  bindTeamsFileConsent,
  buildTeamsFileConsentCard,
  buildTeamsUploadedFileCard,
  createTeamsFileConsentBinding,
  exchangeTeamsFileUpload,
  parseTeamsFileConsentBinding,
  restoreTeamsFileConsentBinding,
  restoreTeamsFileUpload,
  sealTeamsFileConsentBinding,
  sealTeamsFileUpload,
  type TeamsFileCiphertext,
  type TeamsFileConsentBinding,
  type TeamsFileConsentEvent,
  type TeamsFilePrivateContext,
  type TeamsFileUploadCapability,
} from "../chat-teams-file-consent.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import { teamsObject } from "./microsoft-teams-client.js";
import {
  executeClaimedToolUploadStages,
  verifyCurrentToolUploadAuthorityInTx,
  verifyLiveGovernedUploadRevision,
} from "./microsoft-teams-tool-file-execution.js";

const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export const TOOL_UPLOAD_ATTEMPT_LEASE_MS = 90_000;

export function teamsUploadActionStatusForPhase(phase: string): string {
  if (phase === "delivered") return "processed";
  if (phase === "declined" || phase === "expired" || phase === "cancelled") {
    return "failed";
  }
  if (
    phase === "consent_unknown" ||
    phase === "upload_unknown" ||
    phase === "file_info_unknown"
  ) {
    return "uncertain";
  }
  return "awaiting_consent";
}

export function publicTeamsActionDeliveryState(
  action: Pick<
    typeof chatActions.$inferSelect,
    "status" | "payload" | "result"
  >,
): string {
  const payload = teamsObject(action.payload);
  if (payload.name === "teams_upload_file") {
    const res = teamsObject(action.result);
    const phase =
      typeof res.consentPhase === "string" ? res.consentPhase : null;
    if (phase === "delivered" || res.operatorConfirmed === true) {
      return "delivered";
    }
    if (phase === "declined" || phase === "expired" || phase === "cancelled") {
      return phase;
    }
    if (
      action.status === "uncertain" ||
      phase === "consent_unknown" ||
      phase === "upload_unknown" ||
      phase === "file_info_unknown"
    ) {
      return "uncertain";
    }
    if (action.status === "failed") {
      return "failed";
    }
    return "awaiting_consent";
  }
  return action.status === "processed" ? "delivered" : action.status;
}

export interface ToolUploadConsentAuthoritySnapshot {
  responsibleUserId: string;
  principalId: string;
  issueId: string;
  agentId?: string | null;
  runId?: string | null;
  identityContextId?: string | null;
  attachmentId: string;
  sha256: string;
  byteSize: number;
  filename: string;
  conversationId: string;
  requesterBotUserId: string;
  sourceGeneration: number;
  sourceDigest: string;
  expiresAt: string;
}

export function parseToolUploadSnapshot(
  raw: Record<string, unknown>,
): ToolUploadConsentAuthoritySnapshot | null {
  if (
    typeof raw.responsibleUserId !== "string" ||
    typeof raw.principalId !== "string" ||
    typeof raw.issueId !== "string" ||
    typeof raw.attachmentId !== "string" ||
    typeof raw.sha256 !== "string" ||
    typeof raw.byteSize !== "number" ||
    typeof raw.filename !== "string" ||
    typeof raw.conversationId !== "string" ||
    typeof raw.requesterBotUserId !== "string" ||
    typeof raw.sourceGeneration !== "number" ||
    typeof raw.sourceDigest !== "string" ||
    typeof raw.expiresAt !== "string"
  ) {
    return null;
  }
  return raw as unknown as ToolUploadConsentAuthoritySnapshot;
}

function buildToolUploadAuthorityDigest(
  companyId: string,
  endpointId: string,
  tenantId: string,
  botAppId: string,
  aadObjectId: string,
  snapshot: ToolUploadConsentAuthoritySnapshot,
): string {
  return sha256Hex(
    JSON.stringify({
      companyId,
      endpointId,
      tenantId: tenantId.toLowerCase(),
      botAppId: botAppId.toLowerCase(),
      aadObjectId: aadObjectId.toLowerCase(),
      responsibleUserId: snapshot.responsibleUserId,
      principalId: snapshot.principalId,
      issueId: snapshot.issueId,
      ...(snapshot.agentId !== undefined ? { agentId: snapshot.agentId } : {}),
      ...(snapshot.runId !== undefined ? { runId: snapshot.runId } : {}),
      ...(snapshot.identityContextId !== undefined
        ? { identityContextId: snapshot.identityContextId }
        : {}),
      attachmentId: snapshot.attachmentId,
      sha256: snapshot.sha256,
      byteSize: snapshot.byteSize,
      filename: snapshot.filename,
      conversationId: snapshot.conversationId,
      requesterBotUserId: snapshot.requesterBotUserId,
      sourceGeneration: snapshot.sourceGeneration,
      sourceDigest: snapshot.sourceDigest,
      expiresAt: snapshot.expiresAt,
    }),
  );
}

export function buildToolUploadPrivateContext(
  companyId: string,
  endpointId: string,
  actionId: string,
  authorityDigest: string,
): TeamsFilePrivateContext {
  return {
    companyId,
    endpointId,
    transferId: actionId,
    authorityDigest,
  };
}

export async function prepareMicrosoftTeamsToolUploadConsent(input: {
  actionId: string;
  companyId: string;
  endpointId: string;
  tenantId: string;
  botAppId: string;
  aadObjectId: string;
  snapshot: ToolUploadConsentAuthoritySnapshot;
}): Promise<{
  consentCard: ReturnType<typeof buildTeamsFileConsentCard>;
  persistedConsentState: Record<string, unknown>;
}> {
  const authorityDigest = buildToolUploadAuthorityDigest(
    input.companyId,
    input.endpointId,
    input.tenantId,
    input.botAppId,
    input.aadObjectId,
    input.snapshot,
  );
  const consentBinding = createTeamsFileConsentBinding({
    companyId: input.companyId,
    endpointId: input.endpointId,
    issueId: input.snapshot.issueId,
    publicationId: input.actionId,
    attachmentId: input.snapshot.attachmentId,
    tenantId: input.tenantId,
    botAppId: input.botAppId,
    aadObjectId: input.aadObjectId,
    conversationId: input.snapshot.conversationId,
    userId: input.snapshot.requesterBotUserId,
    sourceGeneration: input.snapshot.sourceGeneration,
    sourceDigest: input.snapshot.sourceDigest,
    sha256: input.snapshot.sha256,
    byteSize: input.snapshot.byteSize,
    filename: input.snapshot.filename,
    expiresAt: input.snapshot.expiresAt,
  });
  const privateCtx = buildToolUploadPrivateContext(
    input.companyId,
    input.endpointId,
    input.actionId,
    authorityDigest,
  );
  const sealedConsentBinding = await sealTeamsFileConsentBinding(
    privateCtx,
    consentBinding,
  );
  return {
    consentCard: buildTeamsFileConsentCard(consentBinding),
    persistedConsentState: {
      consentTokenSha256: sha256Hex(consentBinding.token),
      consentAuthorityDigest: authorityDigest,
      consentAuthority: input.snapshot,
      sealedConsentBinding,
      consentPhase: "consent_sending",
    },
  };
}

export async function handleMicrosoftTeamsToolUploadConsent(
  db: Db,
  event: TeamsFileConsentEvent,
  options: {
    uploadRequest?: Parameters<typeof exchangeTeamsFileUpload>[0]["request"];
    fetchImpl?: typeof fetch;
    sendUploadedFileCard?: (
      threadId: string,
      card: ReturnType<typeof buildTeamsUploadedFileCard>,
    ) => Promise<{ id: string }>;
  } = {},
): Promise<"recorded" | "ignored" | "denied"> {
  const tokenHash = sha256Hex(event.token);

  const [candidate] = await db
    .select({
      id: chatActions.id,
      conversationId: chatActions.conversationId,
      payload: chatActions.payload,
      result: chatActions.result,
    })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, event.companyId),
        eq(chatActions.endpointId, event.endpointId),
        eq(chatActions.kind, "teams_tool_write"),
        sql`${chatActions.payload}->>'name' = 'teams_upload_file'`,
        sql`${chatActions.result}->>'consentTokenSha256' = ${tokenHash}`,
      ),
    )
    .limit(1);

  if (!candidate) return "denied";
  const snapshot = parseToolUploadSnapshot(
    teamsObject(teamsObject(candidate.result).consentAuthority),
  );
  if (!snapshot) return "denied";

  const payloadObj = teamsObject(candidate.payload);
  const rawBinding = teamsObject(payloadObj.binding);
  const scope = {
    companyId: event.companyId,
    endpointId: event.endpointId,
    tenantId: event.tenantId,
    botAppId: event.botAppId,
    aadObjectId: event.aadObjectId,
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
    conversationId: candidate.conversationId ?? null,
  };

  type AcceptedPlan =
    | { outcome: "ignored" | "denied" | "recorded" }
    | {
        outcome: "execute";
        stage: "upload" | "file_info";
        actionId: string;
        attemptId: string;
        payload: Record<string, unknown>;
        binding: TeamsFileConsentBinding;
        upload: TeamsFileUploadCapability;
        connection: typeof toolConnections.$inferSelect;
        objectKey: string;
      };

  const plan = await db.transaction(async (tx): Promise<AcceptedPlan> => {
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

    const [lockedAction] = await tx
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.id, candidate.id),
          eq(chatActions.companyId, event.companyId),
          eq(chatActions.endpointId, event.endpointId),
        ),
      )
      .for("update");
    if (!lockedAction) return { outcome: "denied" };

    const resObj = teamsObject(lockedAction.result);
    if (resObj.consentTokenSha256 !== tokenHash) {
      return { outcome: "denied" };
    }
    const phase =
      typeof resObj.consentPhase === "string"
        ? resObj.consentPhase
        : "awaiting_consent";
    if (phase === "delivered" || phase === "declined") {
      return { outcome: "ignored" };
    }
    if (phase === "expired" || phase === "cancelled") {
      return { outcome: "denied" };
    }

    if (!verified) {
      if (
        phase === "awaiting_consent" ||
        phase === "consent_sending" ||
        phase === "upload_pending" ||
        phase === "file_info_pending"
      ) {
        await notifyChatPublicationWork(tx);
        await tx
          .update(chatActions)
          .set({
            status: "failed",
            result: {
              ...resObj,
              code: "teams_authorization_changed",
              consentPhase: "cancelled",
              consentReason: "authorization_changed",
              consentAttemptId: null,
              consentAttemptExpiresAt: null,
            },
            updatedAt: new Date(),
          })
          .where(eq(chatActions.id, lockedAction.id));
      }
      return { outcome: "denied" };
    }

    if (phase === "uploading" || phase === "file_info_sending") {
      const attemptExpiresMs =
        typeof resObj.consentAttemptExpiresAt === "string"
          ? Date.parse(resObj.consentAttemptExpiresAt)
          : Number.NaN;
      if (Number.isFinite(attemptExpiresMs) && attemptExpiresMs > Date.now()) {
        return { outcome: "ignored" };
      }
      const nextUnknown =
        phase === "uploading" ? "upload_unknown" : "file_info_unknown";
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "uncertain",
          result: {
            ...resObj,
            code: "teams_delivery_uncertain",
            consentPhase: nextUnknown,
            consentReason: "worker_outcome_unknown",
            consentAttemptId: null,
            consentAttemptExpiresAt: null,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, lockedAction.id));
      return { outcome: "denied" };
    }

    if (
      phase === "consent_unknown" ||
      phase === "upload_unknown" ||
      phase === "file_info_unknown"
    ) {
      return { outcome: "denied" };
    }

    const expectedAuthorityDigest = buildToolUploadAuthorityDigest(
      event.companyId,
      event.endpointId,
      event.tenantId,
      event.botAppId,
      event.aadObjectId,
      snapshot,
    );
    if (resObj.consentAuthorityDigest !== expectedAuthorityDigest) {
      return { outcome: "denied" };
    }

    const privateCtx = buildToolUploadPrivateContext(
      event.companyId,
      event.endpointId,
      lockedAction.id,
      expectedAuthorityDigest,
    );

    let storedBinding: TeamsFileConsentBinding;
    try {
      storedBinding = await restoreTeamsFileConsentBinding(
        privateCtx,
        teamsObject(resObj.sealedConsentBinding) as TeamsFileCiphertext,
      );
    } catch {
      return { outcome: "denied" };
    }

    if (phase === "upload_pending" || phase === "file_info_pending") {
      if (
        event.action !== "accept" ||
        event.conversationId !== snapshot.conversationId ||
        event.userId !== snapshot.requesterBotUserId
      ) {
        return { outcome: "denied" };
      }
      if (
        phase === "upload_pending" &&
        Date.parse(snapshot.expiresAt) <= Date.now()
      ) {
        await notifyChatPublicationWork(tx);
        await tx
          .update(chatActions)
          .set({
            status: "failed",
            result: {
              ...resObj,
              code: "unused_consent_expired",
              consentPhase: "expired",
              consentReason: "expired",
              consentAttemptId: null,
              consentAttemptExpiresAt: null,
            },
            updatedAt: new Date(),
          })
          .where(eq(chatActions.id, lockedAction.id));
        return { outcome: "denied" };
      }
      let restoredUpload: TeamsFileUploadCapability;
      try {
        restoredUpload = await restoreTeamsFileUpload(
          privateCtx,
          storedBinding,
          teamsObject(resObj.sealedUploadCapability) as TeamsFileCiphertext,
        );
      } catch {
        return { outcome: "denied" };
      }
      const attemptId = randomUUID();
      const stage = phase === "upload_pending" ? "upload" : "file_info";
      await tx
        .update(chatActions)
        .set({
          status: "awaiting_consent",
          result: {
            ...resObj,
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
        .where(eq(chatActions.id, lockedAction.id));
      return {
        outcome: "execute",
        stage,
        actionId: lockedAction.id,
        attemptId,
        payload: teamsObject(lockedAction.payload),
        binding: storedBinding,
        upload: restoredUpload,
        connection: verified.connection,
        objectKey: verified.asset.objectKey,
      };
    }

    const currentBinding = parseTeamsFileConsentBinding({
      schema: "paperclip.teams.file-consent.v1" as const,
      companyId: event.companyId,
      endpointId: event.endpointId,
      issueId: snapshot.issueId,
      publicationId: lockedAction.id,
      attachmentId: snapshot.attachmentId,
      tenantId: event.tenantId,
      botAppId: event.botAppId,
      aadObjectId: event.aadObjectId,
      conversationId: snapshot.conversationId,
      userId: snapshot.requesterBotUserId,
      sourceGeneration: snapshot.sourceGeneration,
      sourceDigest: snapshot.sourceDigest,
      sha256: verified.asset.sha256,
      byteSize: verified.asset.byteSize,
      filename: snapshot.filename,
      token: storedBinding.token,
      expiresAt: snapshot.expiresAt,
    });
    if (!currentBinding) {
      return { outcome: "denied" };
    }

    const cardMessageId =
      typeof resObj.consentCardMessageId === "string" &&
      resObj.consentCardMessageId.length > 0
        ? resObj.consentCardMessageId
        : typeof resObj.messageId === "string" && resObj.messageId.length > 0
          ? resObj.messageId
          : undefined;

    const decision = cardMessageId
      ? bindTeamsFileConsent({
          event,
          stored: storedBinding,
          current: currentBinding,
          phase: "awaiting_consent",
          cardMessageId,
          now: Date.now(),
        })
      : bindEarlyTeamsFileConsent({
          event,
          stored: storedBinding,
          current: currentBinding,
          phase:
            phase === "consent_sending" ? "consent_sending" : "consent_unknown",
          now: Date.now(),
        });

    if (!decision.ok) {
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "failed",
          result: {
            ...resObj,
            code: decision.reason,
            consentPhase:
              decision.reason === "expired" ? "expired" : "cancelled",
            consentReason: decision.reason,
            consentAttemptId: null,
            consentAttemptExpiresAt: null,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, lockedAction.id));
      return { outcome: "denied" };
    }

    if (decision.action === "decline") {
      await notifyChatPublicationWork(tx);
      await tx
        .update(chatActions)
        .set({
          status: "failed",
          result: {
            ...resObj,
            code: "recipient_declined",
            consentPhase: "declined",
            consentReason: "recipient_declined",
            consentDecisionActivityId: decision.activityId,
            consentAttemptId: null,
            consentAttemptExpiresAt: null,
          },
          updatedAt: new Date(),
        })
        .where(eq(chatActions.id, lockedAction.id));
      return { outcome: "recorded" };
    }

    const sealedUploadCapability = await sealTeamsFileUpload(
      privateCtx,
      storedBinding,
      decision.upload,
    );
    const attemptId = randomUUID();
    await tx
      .update(chatActions)
      .set({
        status: "awaiting_consent",
        result: {
          ...resObj,
          consentPhase: "uploading",
          consentDecisionActivityId: decision.activityId,
          sealedUploadCapability,
          consentAttemptId: attemptId,
          consentAttemptExpiresAt: new Date(
            Date.now() + TOOL_UPLOAD_ATTEMPT_LEASE_MS,
          ).toISOString(),
          consentReason: null,
        },
        updatedAt: new Date(),
      })
      .where(eq(chatActions.id, lockedAction.id));

    return {
      outcome: "execute",
      stage: "upload",
      actionId: lockedAction.id,
      attemptId,
      payload: teamsObject(lockedAction.payload),
      binding: storedBinding,
      upload: decision.upload,
      connection: verified.connection,
      objectKey: verified.asset.objectKey,
    };
  });

  if (plan.outcome !== "execute") {
    return plan.outcome;
  }

  return executeClaimedToolUploadStages({
    db,
    actionId: plan.actionId,
    attemptId: plan.attemptId,
    stage: plan.stage,
    scope,
    payload: plan.payload,
    snapshot,
    binding: plan.binding,
    upload: plan.upload,
    connection: plan.connection,
    objectKey: plan.objectKey,
    options,
  });
}

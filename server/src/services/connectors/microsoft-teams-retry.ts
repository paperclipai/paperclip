import { chatActions, toolInvocations, type Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import {
  resolveMicrosoftTeamsTaskAuthority,
  type MicrosoftTeamsTaskBinding,
} from "./microsoft-teams-authority.js";
import { teamsObject } from "./microsoft-teams-client.js";

/**
 * Only a definite provider rate-limit rejection (`429`) can be retried
 * automatically after `Retry-After`. A fresh policy decision and live authority
 * check precede this atomic claim. Never reopen an uncertain call or reuse
 * approval from another run.
 */
export async function claimMicrosoftTeamsRateLimitRetry(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
  invocationId: string,
) {
  const authority = await resolveMicrosoftTeamsTaskAuthority(db, binding);
  return db.transaction(async (tx) => {
    const [invocation] = await tx
      .select()
      .from(toolInvocations)
      .where(
        and(
          eq(toolInvocations.id, invocationId),
          eq(toolInvocations.companyId, binding.companyId),
          eq(toolInvocations.runId, binding.runId),
          eq(toolInvocations.agentId, binding.agentId),
          eq(toolInvocations.issueId, binding.issueId),
          inArray(toolInvocations.status, ["failed", "rate_limited"]),
          eq(toolInvocations.approvalState, "not_required"),
        ),
      )
      .for("update");
    if (!invocation) return false;

    const [action] = await tx
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, binding.companyId),
          eq(chatActions.endpointId, authority.endpoint.id),
          eq(chatActions.kind, "teams_tool_write"),
          eq(chatActions.status, "failed"),
          sql`${chatActions.payload}->>'invocationId' = ${invocation.id}`,
        ),
      )
      .for("update");
    if (
      !action ||
      action.payload.revision !== authority.revision ||
      action.result?.code !== "teams_rate_limited" ||
      typeof action.result.retryAt !== "string" ||
      !(Date.parse(action.result.retryAt) <= Date.now())
    ) {
      return false;
    }

    await notifyChatPublicationWork(tx);
    await tx
      .update(chatActions)
      .set({ status: "received", updatedAt: new Date() })
      .where(eq(chatActions.id, action.id));
    await tx
      .update(toolInvocations)
      .set({
        status: "executing",
        errorCode: null,
        errorMessage: null,
        completedAt: null,
        startedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(toolInvocations.id, invocation.id));
    return true;
  });
}

export async function hasPendingMicrosoftTeamsUploadStage(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
  invocationId: string,
): Promise<boolean> {
  const [action] = await db
    .select({ result: chatActions.result })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, binding.companyId),
        ...(binding.endpointId
          ? [eq(chatActions.endpointId, binding.endpointId)]
          : []),
        eq(chatActions.kind, "teams_tool_write"),
        eq(chatActions.status, "awaiting_consent"),
        sql`${chatActions.payload}->>'name' = 'teams_upload_file'`,
        sql`${chatActions.payload}->>'invocationId' = ${invocationId}`,
      ),
    )
    .limit(1);
  if (!action) return false;
  const phase = teamsObject(action.result).consentPhase;
  return phase === "upload_pending" || phase === "file_info_pending";
}

export async function findPendingMicrosoftTeamsUploadInvocation(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
  idempotencyKey: string | null | undefined,
): Promise<typeof toolInvocations.$inferSelect | null> {
  if (!idempotencyKey) return null;
  const [action] = await db
    .select({
      payload: chatActions.payload,
      result: chatActions.result,
    })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, binding.companyId),
        ...(binding.endpointId
          ? [eq(chatActions.endpointId, binding.endpointId)]
          : []),
        eq(chatActions.kind, "teams_tool_write"),
        eq(chatActions.status, "awaiting_consent"),
        eq(
          chatActions.providerActionId,
          `teams-tool:${binding.issueId}:${idempotencyKey}`,
        ),
      ),
    )
    .limit(1);
  if (!action || action.payload.name !== "teams_upload_file") return null;
  const phase = teamsObject(action.result).consentPhase;
  if (phase !== "upload_pending" && phase !== "file_info_pending") return null;
  const invocationId =
    typeof action.payload.invocationId === "string"
      ? action.payload.invocationId
      : null;
  if (!invocationId) return null;
  const [invocation] = await db
    .select()
    .from(toolInvocations)
    .where(
      and(
        eq(toolInvocations.id, invocationId),
        eq(toolInvocations.companyId, binding.companyId),
        eq(toolInvocations.runId, binding.runId),
        eq(toolInvocations.agentId, binding.agentId),
        eq(toolInvocations.issueId, binding.issueId),
        eq(toolInvocations.status, "succeeded"),
        inArray(toolInvocations.approvalState, ["not_required", "approved"]),
      ),
    )
    .limit(1);
  return invocation ?? null;
}

/**
 * Allows a governed gateway retry of `teams_upload_file` with the same
 * idempotency key to resume an `upload_pending` or `file_info_pending` stage
 * after live gateway policy and task-authority verification.
 */
export async function claimMicrosoftTeamsPendingUploadRetry(
  db: Db,
  binding: MicrosoftTeamsTaskBinding,
  invocationId: string,
): Promise<boolean> {
  const authority = await resolveMicrosoftTeamsTaskAuthority(db, binding);
  if (authority.workMode !== "standard") return false;
  return db.transaction(async (tx) => {
    const [invocation] = await tx
      .select()
      .from(toolInvocations)
      .where(
        and(
          eq(toolInvocations.id, invocationId),
          eq(toolInvocations.companyId, binding.companyId),
          eq(toolInvocations.runId, binding.runId),
          eq(toolInvocations.agentId, binding.agentId),
          eq(toolInvocations.issueId, binding.issueId),
          eq(toolInvocations.status, "succeeded"),
          inArray(toolInvocations.approvalState, ["not_required", "approved"]),
        ),
      )
      .for("update");
    if (!invocation) return false;

    const [action] = await tx
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, binding.companyId),
          eq(chatActions.endpointId, authority.endpoint.id),
          eq(chatActions.kind, "teams_tool_write"),
          eq(chatActions.status, "awaiting_consent"),
          sql`${chatActions.payload}->>'name' = 'teams_upload_file'`,
          sql`${chatActions.payload}->>'invocationId' = ${invocation.id}`,
        ),
      )
      .for("update");
    const phase = action ? teamsObject(action.result).consentPhase : null;
    if (
      !action ||
      action.payload.revision !== authority.revision ||
      (phase !== "upload_pending" && phase !== "file_info_pending")
    ) {
      return false;
    }

    await tx
      .update(toolInvocations)
      .set({
        status: "executing",
        errorCode: null,
        errorMessage: null,
        completedAt: null,
        startedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(toolInvocations.id, invocation.id));
    return true;
  });
}

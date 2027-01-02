import { chatActions, toolInvocations, type Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import {
  resolveTelegramTaskAuthority,
  type TelegramTaskBinding,
} from "./telegram-authority.js";

/**
 * Only a definite Telegram Bot API rate-limit rejection (HTTP 429 with
 * parameters.retry_after / Retry-After) can be retried automatically once the
 * retry window elapses under unchanged authorization revision.
 */
export async function claimTelegramRateLimitRetry(
  db: Db,
  binding: TelegramTaskBinding,
  invocationId: string,
): Promise<boolean> {
  const authority = await resolveTelegramTaskAuthority(db, binding);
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
          eq(chatActions.kind, "telegram_tool_write"),
          eq(chatActions.status, "failed"),
          sql`${chatActions.payload}->>'invocationId' = ${invocation.id}`,
        ),
      )
      .for("update");

    if (
      !action ||
      action.payload.revision !== authority.revision ||
      action.result?.code !== "telegram_rate_limited" ||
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

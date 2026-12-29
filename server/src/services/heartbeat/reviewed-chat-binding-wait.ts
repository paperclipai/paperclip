import type { Db } from "@paperclipai/db";
import { deferNativeRunForReviewedChatBinding } from "../native-runtime/native-controller-recovery.js";
import { ReviewedChatBindingNotReadyError } from "../reviewed-chat-binding-diagnostics.js";

// The same bound and first delay as the bounded retry a new run gets for this
// wait (BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS): two more attempts.
export const REVIEWED_CHAT_RESUME_MAX_DEFERRALS = 2;
export const REVIEWED_CHAT_RESUME_RETRY_MS = 30_000;

export type ReviewedChatResumeDeferralOutcome = "not_applicable" | "deferred" | "pre_admission" | "refused";

/**
 * A resumed native run re-proves its reviewed chat binding before it reaches
 * its Runner again. When that proof's short lock or delivery wait runs out,
 * the same run goes back on its same-run retry schedule instead of failing.
 * A new run is not resumed and keeps the bounded retry of run completion.
 */
export async function deferResumedRunForReviewedChatBinding(db: Db, input: {
  run: { id: string; companyId: string };
  error: unknown;
  leaseOwner?: string;
  restartRecovery?: { leaseOwner: string };
  schedule: (runId: string, retryAt: Date, mode?: "restart") => void;
  record: (retryAt: Date) => Promise<void>;
}): Promise<ReviewedChatResumeDeferralOutcome> {
  if (!(input.error instanceof ReviewedChatBindingNotReadyError)) return "not_applicable";
  const leaseOwner = input.leaseOwner ?? input.restartRecovery?.leaseOwner;
  if (!leaseOwner) return "not_applicable";
  const retryAt = new Date(Date.now() + REVIEWED_CHAT_RESUME_RETRY_MS);
  const outcome = await deferNativeRunForReviewedChatBinding(db, {
    companyId: input.run.companyId, runId: input.run.id, leaseOwner, retryAt,
    maxDeferrals: REVIEWED_CHAT_RESUME_MAX_DEFERRALS,
  });
  if (outcome !== "deferred") return outcome;
  await input.record(retryAt).catch(() => undefined);
  input.schedule(input.run.id, retryAt, input.restartRecovery ? "restart" : undefined);
  return "deferred";
}

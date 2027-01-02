import { DEFAULT_WAKE_HOLD_MINUTES, type InstanceGeneralSettings } from "@paperclipai/shared";
import { PERSON_WAKE_REASONS } from "./queued-run-dispatch-order.js";

export const WAKE_HOLD_CONTEXT_KEY = "wakeHoldUntil";

export type WakeHoldKind = "comment" | "background";

export type WakeHoldSettings = Pick<InstanceGeneralSettings, "holdBackgroundWakes" | "holdCommentWakes" | "wakeHoldMinutes">;

const COMMENT_WAKE_REASONS: ReadonlySet<string> = new Set([
  "issue_commented",
  "issue_reopened_via_comment",
  "issue_comment_mentioned",
]);

const NEVER_HELD_WAKE_REASONS: ReadonlySet<string> = new Set([
  "issue_assigned",
  "approval_approved",
  "approval_rejected",
  "approval_cancelled",
  "approval_pending",
  "execution_approval_requested",
  ...PERSON_WAKE_REASONS,
]);

export type WakeHoldFacts = {
  source: string;
  triggerDetail: string | null;
  reason: string | null;
  issueId: string | null;
  manualUserWake?: boolean;
  hasExactReceipt?: boolean;
};

export function wakeHoldOffByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAPERCLIP_WAKE_HOLD?.trim().toLowerCase() === "off";
}

export function classifyWakeHold(wake: WakeHoldFacts): WakeHoldKind | null {
  if (!wake.issueId || wake.manualUserWake || wake.hasExactReceipt) return null;
  if (wake.source !== "automation" || wake.triggerDetail === "manual") return null;
  if (!wake.reason || NEVER_HELD_WAKE_REASONS.has(wake.reason)) return null;
  return COMMENT_WAKE_REASONS.has(wake.reason) ? "comment" : "background";
}

export function wakeHoldUntil(kind: WakeHoldKind | null, settings: WakeHoldSettings, now = Date.now()): Date | null {
  if (!kind) return null;
  if (kind === "comment" ? !settings.holdCommentWakes : !settings.holdBackgroundWakes) return null;
  const minutes = settings.wakeHoldMinutes ?? DEFAULT_WAKE_HOLD_MINUTES;
  return minutes > 0 ? new Date(now + minutes * 60_000) : null;
}

export function readWakeHoldUntil(context: unknown): number | null {
  if (!context || typeof context !== "object") return null;
  const raw = (context as Record<string, unknown>)[WAKE_HOLD_CONTEXT_KEY];
  if (typeof raw !== "string") return null;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : at;
}

/** `PAPERCLIP_WAKE_HOLD=off` also releases runs whose hold was saved before the switch. */
export function isWakeHeld(context: unknown, now = Date.now(), env: NodeJS.ProcessEnv = process.env): boolean {
  if (wakeHoldOffByEnv(env)) return false;
  const until = readWakeHoldUntil(context);
  return until !== null && until > now;
}

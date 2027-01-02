import type { HeartbeatRun } from "@paperclipai/shared";
import type { ActiveRunForIssue } from "@/api/heartbeats";

type PickupState = Pick<ActiveRunForIssue, "status" | "startedAt" | "execution">;

export function duetPickupBlocker(run: PickupState) {
  if (run.execution?.cause === "duet_offer_expired") return "Claude Duet offer expired.";
  if (run.execution?.cause === "duet_assignment_unavailable") return "Claude Duet assignment unavailable.";
  if (run.execution?.cause === "duet_task_access") return "Check task access for Claude Duet.";
  return null;
}

export function preferDuetExecution(active: PickupState, live: PickupState, fresher?: "active" | "live") {
  if (active.execution?.cause === "duet_stopping") return true;
  const activeBlocked = live.execution?.manualPickup === "claude_duet" && !!duetPickupBlocker(active);
  const liveBlocked = active.execution?.manualPickup === "claude_duet" && !!duetPickupBlocker(live);
  if (!activeBlocked && !liveBlocked) return false;
  if (active.status !== live.status) return active.status === "running";
  const activeAt = active.execution?.lastConfirmedActivityAt;
  const liveAt = live.execution?.lastConfirmedActivityAt;
  if (activeAt && liveAt && activeAt !== liveAt) return activeAt > liveAt;
  if (active.execution?.cause === "duet_offer_expired" || live.execution?.cause === "duet_offer_expired") return activeBlocked;
  return fresher ? fresher === "active" : activeBlocked;
}

export function hasDuetPickupInstructions(run: PickupState) {
  const { execution } = run;
  if (!execution || (execution.manualPickup !== "claude_duet" && !duetPickupBlocker(run))) return false;
  return (run.status === "queued" && !run.startedAt && execution.phase === "queued")
    || (run.status === "running" && execution.phase === "waiting_for_provider");
}

export function isDuetRun(run: HeartbeatRun) {
  return run.driverKind === "claude_duet_mcp" || hasDuetPickupInstructions(run);
}

export function matchesVisibleRun(candidate: HeartbeatRun, run: HeartbeatRun, expectedId = run.id) {
  return candidate.id === expectedId && !candidate.redacted &&
    candidate.companyId === run.companyId && candidate.agentId === run.agentId;
}

import type { CloudTrialInferenceStatus } from "@paperclipai/shared";

export type CloudTrialGateReason = "exhausted" | "work_requires_model";

export interface CloudTrialHeldIssueSummaryCompat {
  id: string;
  identifier: string | null;
  title: string;
  assigneeAgentId: string | null;
  heldAt: string;
}

/**
 * Extended view of CloudTrialInferenceStatus that safely reads the multi-variant
 * and dual-trigger gate fields (`onboardingVariant`, `gateReason`, `heldIssueIds`,
 * `heldIssues`, `llmBlocked`) whether or not older fixtures populate them.
 */
export type CloudTrialInferenceStatusCompat = CloudTrialInferenceStatus & {
  onboardingVariant?: string;
  gateReason?: CloudTrialGateReason | null;
  heldIssueIds?: string[];
  heldIssues?: CloudTrialHeldIssueSummaryCompat[];
  llmBlocked?: boolean;
};

export const FREE_INFERENCE_ONBOARDING_VARIANT = "free_inference_1" as const;

export function getCloudTrialOnboardingVariant(
  status?: CloudTrialInferenceStatusCompat | null,
): string {
  const raw = status?.onboardingVariant?.trim();
  return raw || "baseline";
}

export function isFreeInferenceOnboardingVariant(
  status?: CloudTrialInferenceStatusCompat | null,
): boolean {
  return getCloudTrialOnboardingVariant(status) === FREE_INFERENCE_ONBOARDING_VARIANT;
}

/**
 * Step 3 early-setup creates a paused `pauseReason: "setup"` draft agent only
 * so Step 4's provider login PTY has a target agent. In `free_inference_1`,
 * Step 4 is skipped completely, so creating that draft is unnecessary and
 * leaves an orphaned paused agent if the user reloads before clicking Start.
 * Also wait while the onboarding variant/status queries are still pending so a
 * first-render race never creates the draft prematurely.
 */
export function shouldSkipEarlyOnboardingSetupDraft(params: {
  isFreeInferenceOnboarding: boolean;
  onboardingVariantPending: boolean;
}): boolean {
  return params.isFreeInferenceOnboarding || params.onboardingVariantPending;
}

export function getCloudTrialGateReason(
  status?: CloudTrialInferenceStatusCompat | null,
): CloudTrialGateReason | null {
  if (!status) return null;
  if (status.gateReason === "exhausted" || status.gateReason === "work_requires_model") {
    return status.gateReason;
  }
  if (status.status === "exhausted") {
    return "exhausted";
  }
  return null;
}

export function getCloudTrialHeldIssueIds(
  status?: CloudTrialInferenceStatusCompat | null,
): string[] {
  return Array.isArray(status?.heldIssueIds) ? status.heldIssueIds : [];
}

export function getCloudTrialHeldIssues(
  status?: CloudTrialInferenceStatusCompat | null,
): CloudTrialHeldIssueSummaryCompat[] {
  return Array.isArray(status?.heldIssues) ? status.heldIssues : [];
}

export function isCloudTrialLlmBlocked(
  status?: CloudTrialInferenceStatusCompat | null,
): boolean {
  if (!status) return false;
  if (status.llmBlocked === true) return true;
  return getCloudTrialGateReason(status) !== null && status.trialAgentIds.length > 0;
}

export function hasActiveCloudTrialAgents(
  status?: CloudTrialInferenceStatusCompat | null,
): boolean {
  if (!status) return false;
  return (
    status.enabled &&
    status.trialAgentIds.length > 0 &&
    status.status !== "migrated" &&
    status.status !== "disabled" &&
    status.status !== "unavailable" &&
    status.status !== "ineligible"
  );
}

type ConnectModalListener = () => void;
const connectModalListeners = new Set<ConnectModalListener>();

/**
 * Requests that the global CloudTrialGate open (or re-open after dismissal)
 * the connect-a-model modal.
 */
export function requestCloudTrialConnectModal(): void {
  for (const listener of connectModalListeners) {
    listener();
  }
}

export function subscribeCloudTrialConnectModal(listener: ConnectModalListener): () => void {
  connectModalListeners.add(listener);
  return () => {
    connectModalListeners.delete(listener);
  };
}

import { useQuery } from "@tanstack/react-query";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";
import { useChatInitialLoadSettled } from "@/hooks/useChatInitialLoadSettled";
import { useDeploymentHealth } from "@/hooks/useDeploymentHealth";
import { cloudInferenceStatusQueryOptions } from "@/lib/cloud-inference-status-query";
import {
  getCloudTrialGateReason,
  getCloudTrialHeldIssueIds,
  getCloudTrialHeldIssues,
  getCloudTrialOnboardingVariant,
  hasActiveCloudTrialAgents,
  isCloudTrialLlmBlocked,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";

const CLOUD_TRIAL_STATUS_STALE_TIME_MS = 2 * 60_000;

/**
 * Reads the company's starter-inference status when the deployment advertises
 * `trialInferenceAvailable` or when the experimental trial flag is enabled.
 */
export function useCloudTrialStatus(companyId: string | null | undefined) {
  const health = useDeploymentHealth();
  const trialInferenceAvailable = health?.features?.trialInferenceAvailable === true;
  const chatChromeReady = useChatInitialLoadSettled();
  const experimental = useQuery({
    ...experimentalSettingsQueryOptions,
    enabled: Boolean(companyId) && chatChromeReady,
  });

  const shouldQuery =
    Boolean(companyId) &&
    chatChromeReady &&
    (experimental.data?.enableCloudTrialInference === true || trialInferenceAvailable);

  const statusQuery = useQuery({
    ...cloudInferenceStatusQueryOptions(companyId ?? "__none__", {
      staleTime: CLOUD_TRIAL_STATUS_STALE_TIME_MS,
    }),
    enabled: shouldQuery,
  });

  const status = statusQuery.data as CloudTrialInferenceStatusCompat | undefined;

  return {
    ...statusQuery,
    status,
    shouldQuery,
    onboardingVariant: getCloudTrialOnboardingVariant(status),
    gateReason: getCloudTrialGateReason(status),
    heldIssueIds: getCloudTrialHeldIssueIds(status),
    heldIssues: getCloudTrialHeldIssues(status),
    llmBlocked: isCloudTrialLlmBlocked(status),
    hasActiveTrialAgents: hasActiveCloudTrialAgents(status),
  };
}

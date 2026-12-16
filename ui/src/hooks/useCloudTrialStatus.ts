import { useQuery } from "@tanstack/react-query";
import { cloudInferenceApi } from "@/api/cloud-inference";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import {
  getCloudTrialGateReason,
  getCloudTrialHeldIssueIds,
  getCloudTrialHeldIssues,
  getCloudTrialOnboardingVariant,
  hasActiveCloudTrialAgents,
  isCloudTrialLlmBlocked,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Reads the company's Cloud starter-inference status when running on Paperclip
 * Cloud or when the experimental Cloud trial flag is enabled.
 */
export function useCloudTrialStatus(companyId: string | null | undefined) {
  const cloudInstance = useCloudInstance();
  const experimental = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: instanceSettingsApi.getExperimental,
    enabled: Boolean(companyId),
  });

  const shouldQuery =
    Boolean(companyId) &&
    (experimental.data?.enableCloudTrialInference === true || Boolean(cloudInstance));

  const statusQuery = useQuery({
    queryKey: queryKeys.cloudInference.status(companyId ?? "__none__"),
    queryFn: () => cloudInferenceApi.getStatus(companyId!),
    enabled: shouldQuery,
    staleTime: 15_000,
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

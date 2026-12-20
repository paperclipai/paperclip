import { useQuery } from "@tanstack/react-query";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";
import { useChatInitialLoadSettled } from "@/hooks/useChatInitialLoadSettled";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { aiConnectionsQueryOptions } from "@/lib/ai-connections-query";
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
 * Reads the company's starter-inference / managed-AI exhaustion status when
 * running on Paperclip Cloud, when the experimental Cloud trial flag is
 * enabled, or on self-hosted instances that have a managed-harness AI provider
 * plugin installed.
 */
export function useCloudTrialStatus(companyId: string | null | undefined) {
  const cloudInstance = useCloudInstance();
  const chatChromeReady = useChatInitialLoadSettled();
  const experimental = useQuery({
    ...experimentalSettingsQueryOptions,
    enabled: Boolean(companyId) && chatChromeReady,
  });

  const isCloudOrExperiment =
    experimental.data?.enableCloudTrialInference === true || Boolean(cloudInstance);
  const managedProvidersFallback = useQuery(
    aiConnectionsQueryOptions(companyId, {
      enabled:
        Boolean(companyId) &&
        chatChromeReady &&
        !isCloudOrExperiment &&
        !experimental.isLoading,
    }),
  );
  const hasManagedAiProvider = Boolean(
    managedProvidersFallback.data?.pluginProviders?.some((provider) =>
      Boolean(provider.managedHarness),
    ),
  );

  const shouldQuery =
    Boolean(companyId) &&
    chatChromeReady &&
    (isCloudOrExperiment || hasManagedAiProvider);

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

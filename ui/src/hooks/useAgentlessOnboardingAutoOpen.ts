import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "@/lib/router";
import { authApi } from "@/api/auth";
import { agentsApi } from "@/api/agents";
import { useCompany } from "@/context/CompanyContext";
import { useDialogActions } from "@/context/DialogContext";
import { captureOnboardingWorkspaceLoaded } from "@/lib/analytics/onboarding-analytics";
import {
  claimOnboardingOffer,
  claimOnboardingWorkspaceReport,
  dashboardOnboardingOptions,
  hasClaimedOnboardingOffer,
} from "@/lib/onboarding-auto-open";
import { shouldRouteAgentlessCompanyToOnboarding } from "@/lib/onboarding-route";
import { onboardingDraftStorage } from "@/lib/onboarding-state";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Opens the onboarding wizard once for a company with no agent, from whichever
 * page is the company home (Chat, Dashboard, or Responsibilities).
 *
 * A company with no agent cannot do anything — no runs, no tasks. This also
 * closes the gap a Cloud-provisioned stack falls into: Cloud creates the
 * company before the tenant boots, so the companyless redirect never fires and
 * a seeded customer lands on the home page straight out of signup.
 *
 * Opened as the dialog rather than navigated to: the wizard is mounted
 * globally, so there is no route to race and no redirect to loop. The company
 * and step are both passed; opening with empty options would start at the
 * front door and the new-company path there would create a second company.
 * A saved agent still in setup is unfinished onboarding after reload; only
 * the authenticated owner can also resume a first-run draft in a fresh browser.
 *
 * Shares the agents list query with the page, so it adds no request.
 */
export function useAgentlessOnboardingAutoOpen() {
  const { selectedCompanyId } = useCompany();
  const { openOnboarding } = useDialogActions();
  const location = useLocation();
  // `isFetching` is read alongside the data: a cached list is served while its
  // refetch runs, and an empty one from before the first hire must not pass
  // for the company's current state.
  const { data: agents, isFetching: agentsRefreshing } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const { data: session } = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession() });
  const onboardingOptions = selectedCompanyId
    ? dashboardOnboardingOptions(selectedCompanyId, agents, onboardingDraftStorage.read(), session?.user?.id ?? session?.session?.userId)
    : null;
  const onboardingInitialStep = onboardingOptions?.initialStep;
  const shouldOpenOnboarding = shouldRouteAgentlessCompanyToOnboarding({
    pathname: location.pathname,
    agentsLoaded: agents !== undefined,
    agentsRefreshing,
    agentCount: onboardingOptions ? 0 : agents?.length ?? 0,
  });

  // Auto-open once per company and report workspace arrival with the exact
  // same lifetime as `claimOnboardingOffer` so remounts never falsely report
  // `willAutoOpen: true` after the offer was already claimed.
  useEffect(() => {
    if (!selectedCompanyId || agents === undefined || agentsRefreshing) return;
    const alreadyOffered = hasClaimedOnboardingOffer(selectedCompanyId);
    const canOpen = Boolean(shouldOpenOnboarding && onboardingInitialStep);
    const willAutoOpen = canOpen && !alreadyOffered && claimOnboardingOffer(selectedCompanyId);
    if (claimOnboardingWorkspaceReport(selectedCompanyId)) {
      const hasAgent = !onboardingOptions && agents.length > 0;
      const isMobile =
        typeof window !== "undefined" && typeof window.matchMedia === "function"
          ? window.matchMedia("(min-width: 40rem)").matches === false
          : undefined;
      captureOnboardingWorkspaceLoaded({
        companyId: selectedCompanyId,
        hasCompany: true,
        hasAgent,
        willAutoOpen,
        ...(!willAutoOpen
          ? {
              skipReason: canOpen && alreadyOffered
                ? "already_offered"
                : hasAgent
                  ? "has_agent"
                  : "not_home_route",
            }
          : {}),
        ...(typeof isMobile === "boolean" ? { isMobile } : {}),
      });
    }
    if (willAutoOpen && onboardingInitialStep) {
      openOnboarding({ companyId: selectedCompanyId, initialStep: onboardingInitialStep });
    }
  }, [
    selectedCompanyId,
    agents,
    agentsRefreshing,
    onboardingOptions,
    shouldOpenOnboarding,
    onboardingInitialStep,
    openOnboarding,
  ]);
}

import { ONBOARDING_AGENT_STEP } from "./onboarding-route";

/**
 * Whether the naming step may offer "Skip for now".
 *
 * A company must exist, and no agent may be hired yet. The naming step creates
 * a provisional setup draft as soon as it opens, so a draft does not hide the
 * offer: it stays held in setup, and the dashboard resumes it when the
 * operator chooses to add an agent.
 */
export function canContinueWithoutAgent(state: {
  step: number;
  createdCompanyId: string | null;
  createdAgentId: string | null;
  loading: boolean;
}): boolean {
  return state.step === ONBOARDING_AGENT_STEP
    && Boolean(state.createdCompanyId)
    && !state.createdAgentId
    && !state.loading;
}

/** Where skipping lands when the wizard was opened from the onboarding route. */
export function continueWithoutAgentPath(companyPrefix: string | null | undefined): string {
  return companyPrefix ? `/${companyPrefix}/dashboard` : "/dashboard";
}

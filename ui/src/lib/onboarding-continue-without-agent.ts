import { ONBOARDING_AGENT_STEP } from "./onboarding-route";

/**
 * Whether the naming step may offer "Skip for now".
 *
 * A company must exist, and no agent may be hired yet. The naming step creates
 * a provisional setup draft as soon as it opens, so a draft does not hide the
 * offer: it stays held in setup, and skipping keeps its id (see
 * {@link heldSetupDraft}) so adding an agent later resumes that record.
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

/**
 * The draft kept after skipping while a provisional agent is held in setup.
 *
 * Closing the wizard discards its draft, but the held record stays on the
 * server and only a saved draft may resume it. Keeping just the company and
 * the held record's id lets "Create one here" (and a reload) continue that
 * agent's setup instead of stranding it and creating a second one.
 */
export function heldSetupDraft(state: {
  companyId: string;
  companyPrefix: string | null;
  setupAgentId: string;
  agentName: string;
}): string {
  return JSON.stringify({
    step: ONBOARDING_AGENT_STEP,
    createdCompanyId: state.companyId,
    createdCompanyPrefix: state.companyPrefix,
    setupAgentId: state.setupAgentId,
    agentName: state.agentName,
  });
}

/** The held setup record a saved draft names for this company, if any. */
export function heldSetupAgentIdFor(companyId: string, rawDraft: string | null): string | null {
  try {
    const draft = JSON.parse(rawDraft ?? "null");
    if (draft?.createdCompanyId !== companyId || draft.createdAgentId) return null;
    return typeof draft.setupAgentId === "string" && draft.setupAgentId ? draft.setupAgentId : null;
  } catch {
    return null;
  }
}

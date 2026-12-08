import type { Agent } from "@paperclipai/shared";
import { firstAgentResumeStep } from "./onboarding-state";
import { ONBOARDING_AGENT_STEP } from "./onboarding-route";

type SetupAgent = Pick<Agent, "id" | "companyId" | "pauseReason" | "status"> & Partial<Pick<Agent, "metadata" | "createdByUserId">>;

export function ownedFirstRunDraft<T extends SetupAgent>(companyId: string, agents: T[], userId?: string | null) {
  const live = agents.filter(agent => agent.status !== "terminated");
  if (!userId || live.length !== 1) return undefined;
  const [agent] = live;
  return agent.companyId === companyId && agent.createdByUserId === userId && agent.pauseReason === "setup"
    && (agent.metadata?.firstRunStep === "name" || agent.metadata?.firstRunStep === "connect") ? agent : undefined;
}

/** A new browser enters at naming so the wizard can hydrate the server draft before advancing. */
export function dashboardOnboardingOptions(
  companyId: string,
  agents: SetupAgent[] | undefined,
  rawDraft: string | null,
  userId?: string | null,
): { companyId: string; initialStep: 3 | 4 } | null {
  if (!agents) return null;
  if (agents.length === 0) return { companyId, initialStep: ONBOARDING_AGENT_STEP };
  if (agents.some(agent => agent.pauseReason !== "setup" || agent.status === "terminated")) return null;
  const serverDraft = ownedFirstRunDraft(companyId, agents, userId);
  const freshBrowser = serverDraft ? { companyId, initialStep: ONBOARDING_AGENT_STEP } as const : null;
  try {
    const draft = JSON.parse(rawDraft ?? "null");
    if (draft?.createdCompanyId !== companyId
      || !agents.some(agent => agent.id === draft.setupAgentId && agent.companyId === companyId)) return freshBrowser;
    if (draft.createdAgentId) return null;
    return { companyId, initialStep: firstAgentResumeStep(draft) };
  } catch {
    return freshBrowser;
  }
}

/**
 * Which companies have already been offered onboarding automatically.
 *
 * The dashboard opens onboarding for a company that has no agent. That is an
 * offer, and an offer that reappears after it is declined is not one, so each
 * company gets at most one.
 *
 * Module scope rather than state inside the dashboard, on purpose. A ref dies
 * with the component, so navigating away and back would offer again, and it
 * holds one company, so visiting a second agentless company and returning to
 * the first would too. A page reload does offer again, which is the right
 * scope: that is a new visit rather than the same one continuing.
 */
const offeredCompanyIds = new Set<string>();
const workspaceReportedCompanyIds = new Set<string>();

/** Whether onboarding has already been offered automatically for this company. */
export function hasClaimedOnboardingOffer(companyId: string): boolean {
  return offeredCompanyIds.has(companyId);
}

/**
 * Records an offer, and reports whether it is the first one for this company.
 * Returns false when onboarding has already been offered, in which case the
 * caller must not open it again.
 */
export function claimOnboardingOffer(companyId: string): boolean {
  if (offeredCompanyIds.has(companyId)) return false;
  offeredCompanyIds.add(companyId);
  return true;
}

/** Records a workspace-loaded analytics report once per company per page visit. */
export function claimOnboardingWorkspaceReport(companyId: string): boolean {
  if (workspaceReportedCompanyIds.has(companyId)) return false;
  workspaceReportedCompanyIds.add(companyId);
  return true;
}

/** Forget every offer. For tests, which must not inherit each other's state. */
export function resetOnboardingOffers(): void {
  offeredCompanyIds.clear();
  workspaceReportedCompanyIds.clear();
}

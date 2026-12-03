import type { Agent } from "@paperclipai/shared";

/**
 * FBOS corporate domain helpers.
 *
 * FBOS (Future Business Operating System) is the Future Blessing Ltd operating
 * platform built on the Paperclip control plane. The company model is the
 * subsidiary model: each company is a legal entity in the group, and the
 * executive council below is a *configuration* over existing agents, never a
 * parallel agent runtime. An executive role is only "configured" when a real
 * agent exists for it, so the UI can distinguish a staffed council from an
 * empty one without inventing activity.
 */

export const FBOS_PRODUCT_NAME = "FBOS";
export const FBOS_PRODUCT_FULL_NAME = "Future Business Operating System";
export const FBOS_PARENT_COMPANY = "Future Blessing Ltd";
export const FBOS_TAGLINE = "Intelligence. Automation. Enterprise Control.";
export const FBOS_DEFAULT_CURRENCY = "UGX";
export const FBOS_DEFAULT_TIMEZONE = "Africa/Kampala";

export interface FbosExecutiveRole {
  /** Stable key. Agents may declare it in `metadata.fbosExecutiveRole`. */
  key: string;
  title: string;
  abbreviation: string;
  /** One-line mandate shown on the council card. */
  mandate: string;
  responsibilities: string[];
  /** Title/name fragments used to recognise an existing agent for this seat. */
  matchTerms: string[];
}

export const FBOS_EXECUTIVE_COUNCIL: readonly FbosExecutiveRole[] = [
  {
    key: "executive-assistant",
    title: "AI Executive Assistant",
    abbreviation: "EA",
    mandate: "Supports the founder: priorities, briefings, deadlines and executive summaries.",
    responsibilities: [
      "Prepare the founder's daily briefing",
      "Track decisions and deadlines",
      "Summarise executive activity",
    ],
    matchTerms: ["executive assistant", "chief of staff"],
  },
  {
    key: "managing-director",
    title: "AI Managing Director",
    abbreviation: "MD",
    mandate: "Coordinates group operations and tracks subsidiary performance.",
    responsibilities: [
      "Coordinate the executive departments",
      "Track subsidiary performance",
      "Escalate operational problems",
    ],
    matchTerms: ["managing director", "general manager"],
  },
  {
    key: "chief-technology-officer",
    title: "AI Chief Technology Officer",
    abbreviation: "CTO",
    mandate: "Oversees technology delivery, architecture and technical teams.",
    responsibilities: [
      "Track technology projects",
      "Review architecture proposals",
      "Coordinate engineering delivery",
    ],
    matchTerms: ["chief technology officer", "cto", "head of engineering"],
  },
  {
    key: "chief-financial-officer",
    title: "AI Chief Financial Officer",
    abbreviation: "CFO",
    mandate: "Prepares financial summaries, budgets and risk assessments.",
    responsibilities: [
      "Review budgets and planned spend",
      "Monitor planned versus actual expenditure",
      "Prepare forecasts and flag financial risk",
    ],
    matchTerms: ["chief financial officer", "cfo", "finance director"],
  },
  {
    key: "chief-operating-officer",
    title: "AI Chief Operating Officer",
    abbreviation: "COO",
    mandate: "Monitors operational performance, processes and bottlenecks.",
    responsibilities: [
      "Track operational KPIs",
      "Identify process bottlenecks",
      "Coordinate project delivery",
    ],
    matchTerms: ["chief operating officer", "coo", "head of operations"],
  },
  {
    key: "chief-marketing-officer",
    title: "AI Chief Marketing Officer",
    abbreviation: "CMO",
    mandate: "Plans marketing strategy, campaigns and growth recommendations.",
    responsibilities: [
      "Plan marketing strategy",
      "Coordinate campaigns",
      "Track marketing performance",
    ],
    matchTerms: ["chief marketing officer", "cmo", "marketing director"],
  },
] as const;

/** The seat an agent occupies, if any. Declared metadata wins over title matching. */
export function executiveRoleForAgent(agent: Agent): FbosExecutiveRole | null {
  const declared = agent.metadata?.fbosExecutiveRole;
  if (typeof declared === "string" && declared.trim().length > 0) {
    return FBOS_EXECUTIVE_COUNCIL.find((role) => role.key === declared.trim()) ?? null;
  }
  const haystack = `${agent.title ?? ""} ${agent.name}`.toLowerCase();
  return FBOS_EXECUTIVE_COUNCIL.find((role) => role.matchTerms.some((term) => haystack.includes(term))) ?? null;
}

/** The first agent filling a seat. A seat holds at most one lead in the UI. */
export function findAgentForExecutiveRole(
  agents: readonly Agent[] | undefined,
  role: FbosExecutiveRole,
): Agent | null {
  return (agents ?? []).find((agent) => executiveRoleForAgent(agent)?.key === role.key) ?? null;
}

export function executiveCouncilCoverage(agents: readonly Agent[] | undefined): {
  configured: number;
  total: number;
} {
  const filled = FBOS_EXECUTIVE_COUNCIL.filter((role) => findAgentForExecutiveRole(agents, role) !== null);
  return { configured: filled.length, total: FBOS_EXECUTIVE_COUNCIL.length };
}

/**
 * Honest runtime label for an agent. FBOS never claims an agent is working
 * unless the platform reports it as running; a configured adapter alone is
 * only a configuration, not an execution.
 */
export function agentRuntimeLabel(agent: Agent): string {
  if (agent.status === "running") return "Running";
  if (agent.status === "paused") return "Paused";
  if (agent.status === "error") return "Failed";
  if (agent.lastHeartbeatAt) return "Idle — has run before";
  return "Awaiting first run";
}

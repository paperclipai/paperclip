import { and, inArray, ne, notInArray, or } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import type { AgentLifecycleState } from "@paperclipai/shared";
import { filterReadableAgentsForPrivacy } from "./agent-privacy.js";

const teardownStates = ["terminating", "cleaning_up"] as const;

export function isInvitationTeardown(state: AgentLifecycleState) {
  return teardownStates.some(phase => phase === state);
}

export const invitationCanRecoverHire = and(
  ne(agents.status, "terminated"),
  notInArray(agents.lifecycleState, [...teardownStates, "terminated", "rejected"]),
);

export const invitationCanRemainVisible = or(
  invitationCanRecoverHire,
  inArray(agents.lifecycleState, [...teardownStates]),
);

export async function firstReadablePersonalInvitation(
  database: Db, companyId: string, operatorId: string, candidates: Array<typeof agents.$inferSelect>,
  checkAllForPrivacy = false,
) {
  const checkPrivacy = (agent: typeof agents.$inferSelect) => checkAllForPrivacy || isInvitationTeardown(agent.lifecycleState);
  const readable = await filterReadableAgentsForPrivacy(database, companyId,
    { type: "board", source: "session", userId: operatorId }, candidates.filter(checkPrivacy));
  const readableIds = new Set(readable.map(agent => agent.id));
  return candidates.find(agent => !checkPrivacy(agent) || readableIds.has(agent.id)) ?? null;
}

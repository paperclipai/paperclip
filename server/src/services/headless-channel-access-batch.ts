import { and, eq, inArray, or } from "drizzle-orm";
import { channelAccessMembers } from "@paperclipai/db";
import type { DbOrTx, HeadlessActorContext } from "./headless-common.js";

export interface ChannelAccessCandidate {
  id: string;
  companyId: string;
  visibility: string;
  createdByUserId: string | null;
  createdByAgentId: string | null;
}

/**
 * Batched equivalent of `canAccessChannel` over a list of candidate channels.
 * Preserves company-scope, public/private, creator, admin/local_trusted, and
 * `channel_access_members` semantics using at most one batched DB query.
 */
export async function filterAccessibleChannelsBatch<
  T extends ChannelAccessCandidate,
>(
  dbOrTx: DbOrTx,
  candidates: readonly T[],
  actor: HeadlessActorContext,
): Promise<T[]> {
  if (candidates.length === 0) return [];

  const bypassPrivacy =
    actor.isInstanceAdmin || actor.principalType === "local_trusted";

  const privateNeedingMembership: string[] = [];
  for (const ch of candidates) {
    if (ch.companyId !== actor.companyId) continue;
    if (ch.visibility !== "private") continue;
    if (bypassPrivacy) continue;
    if (actor.agentId && ch.createdByAgentId === actor.agentId) continue;
    if (actor.userId && ch.createdByUserId === actor.userId) continue;
    privateNeedingMembership.push(ch.id);
  }

  const memberChannelIds = new Set<string>();
  if (privateNeedingMembership.length > 0) {
    const subjectConditions = [];
    if (actor.agentId) {
      subjectConditions.push(
        and(
          eq(channelAccessMembers.subjectType, "agent"),
          eq(channelAccessMembers.subjectId, actor.agentId),
        ),
      );
    }
    if (actor.userId) {
      subjectConditions.push(
        and(
          eq(channelAccessMembers.subjectType, "user"),
          eq(channelAccessMembers.subjectId, actor.userId),
        ),
      );
    }

    if (subjectConditions.length > 0) {
      const uniqueChannelIds = Array.from(new Set(privateNeedingMembership));
      const rows = await dbOrTx
        .select({ channelId: channelAccessMembers.channelId })
        .from(channelAccessMembers)
        .where(
          and(
            eq(channelAccessMembers.companyId, actor.companyId),
            inArray(channelAccessMembers.channelId, uniqueChannelIds),
            or(...subjectConditions),
          ),
        );
      for (const row of rows) {
        memberChannelIds.add(row.channelId);
      }
    }
  }

  return candidates.filter((ch) => {
    if (ch.companyId !== actor.companyId) return false;
    if (ch.visibility !== "private") return true;
    if (bypassPrivacy) return true;
    if (actor.agentId && ch.createdByAgentId === actor.agentId) return true;
    if (actor.userId && ch.createdByUserId === actor.userId) return true;
    return memberChannelIds.has(ch.id);
  });
}

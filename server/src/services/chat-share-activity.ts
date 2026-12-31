import { sql } from "drizzle-orm";
import { activityLog } from "@paperclipai/db";

/** Activity entity types whose entries belong to the people they name, not to the company. */
export const PRIVATE_CHAT_ACTIVITY_ENTITY_TYPES: readonly string[] = ["chat_share", "direct_chat"];

export function isPrivateChatActivity(entityType: string): boolean {
  return PRIVATE_CHAT_ACTIVITY_ENTITY_TYPES.includes(entityType);
}

/**
 * Keeps activity entries about a share, or about a conversation between two
 * people, to the person who acted and the people the entry names in
 * `recipientUserIds`. Every reader of the activity log
 * that can return rows of other people applies it; with no viewer, no such
 * entry is returned.
 */
export function privateChatActivityCondition(viewerUserId?: string | null) {
  // Written into the statement as literals, like the other fixed entity-type
  // filters of the activity readers, so the planner sees the same shape.
  const types = sql.raw(PRIVATE_CHAT_ACTIVITY_ENTITY_TYPES.map((type) => `'${type.replace(/[^a-z_]/g, "")}'`).join(", "));
  const ordinary = sql`${activityLog.entityType} not in (${types})`;
  if (!viewerUserId) return sql<boolean>`${ordinary}`;
  // CASE, not OR: the branches are taken in order, so an ordinary row returns
  // at the first one and its `details` are unpacked only for a share entry of
  // another person. The activity feed applies this before its candidate limit.
  return sql<boolean>`(case
    when ${ordinary} then true
    when ${activityLog.actorType} = 'user' and ${activityLog.actorId} = ${viewerUserId} then true
    else coalesce(${activityLog.details} -> 'recipientUserIds', '[]'::jsonb) @> to_jsonb(${viewerUserId}::text)
  end)`;
}

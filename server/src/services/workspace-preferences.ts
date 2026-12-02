import { eq } from "drizzle-orm";
import { userWorkspacePreferences, type Db } from "@paperclipai/db";
import { CHAT_RAIL_PIN_LIMIT, type ChatRailPreferences, type UpdateWorkspacePreference, type WorkspacePreference } from "@paperclipai/shared";
import { persistActivity, publishActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

export function workspacePreferenceService(db: Db) {
  async function get(userId: string): Promise<WorkspacePreference> {
    const row = await db.query.userWorkspacePreferences.findFirst({
      where: eq(userWorkspacePreferences.userId, userId),
    });
    return {
      userId,
      coordinatorWorkspaceEnabled: !(row?.classicWorkspaceEnabled ?? false),
      timeZone: row?.timeZone ?? null,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }
  return {
    get,
    async getChatRail(companyId: string, userId: string): Promise<ChatRailPreferences> {
      const row = await db.query.userWorkspacePreferences.findFirst({
        columns: { chatRailPins: true },
        where: eq(userWorkspacePreferences.userId, userId),
      });
      return { pinnedIds: row?.chatRailPins[companyId] ?? [] };
    },
    async setChatRailPin(companyId: string, userId: string, issueId: string, pinned: boolean): Promise<ChatRailPreferences> {
      const result = await db.transaction(async tx => {
        await tx.insert(userWorkspacePreferences).values({ userId }).onConflictDoNothing();
        const [row] = await tx.select({ pins: userWorkspacePreferences.chatRailPins })
          .from(userWorkspacePreferences).where(eq(userWorkspacePreferences.userId, userId)).for("update");
        const previous = row.pins[companyId] ?? [];
        if (previous.includes(issueId) === pinned) return { pinnedIds: previous };
        const pinnedIds = pinned ? [...previous, issueId].slice(-CHAT_RAIL_PIN_LIMIT) : previous.filter(id => id !== issueId);
        await tx.update(userWorkspacePreferences).set({
          chatRailPins: { ...row.pins, [companyId]: pinnedIds },
          updatedAt: new Date(),
        }).where(eq(userWorkspacePreferences.userId, userId));
        const { publication } = await persistActivity(tx as unknown as Db, {
          companyId, actorType: "user", actorId: userId, action: "chat_rail.pins_updated",
          entityType: "user_preference", entityId: userId,
        });
        return { pinnedIds, publication };
      });
      if (result.publication) {
        try { publishActivity(result.publication); }
        catch (error) { logger.warn({ err: error }, "Could not publish chat rail preference update"); }
      }
      return { pinnedIds: result.pinnedIds };
    },
    /** Updates only the fields the caller supplied. */
    async set(companyId: string, userId: string, update: UpdateWorkspacePreference): Promise<WorkspacePreference> {
      const changes = {
        ...(update.coordinatorWorkspaceEnabled === undefined ? {} : {
          coordinatorWorkspaceEnabled: update.coordinatorWorkspaceEnabled,
          classicWorkspaceEnabled: !update.coordinatorWorkspaceEnabled,
        }),
        ...(update.timeZone === undefined ? {} : { timeZone: update.timeZone }),
      };
      const result = await db.transaction(async tx => {
        const txDb = tx as unknown as Db;
        await tx.insert(userWorkspacePreferences).values({ userId, ...changes })
          .onConflictDoUpdate({
            target: userWorkspacePreferences.userId,
            set: { ...changes, updatedAt: new Date() },
          });
        const { publication } = await persistActivity(txDb, {
          companyId, actorType: "user", actorId: userId,
          action: "workspace_preferences.updated", entityType: "user_preference", entityId: userId,
        });
        return { preference: await workspacePreferenceService(txDb).get(userId), publication };
      });
      // Persistence and its audit are already committed. A live-event failure
      // must not report that the saved personal preference was rolled back.
      try { publishActivity(result.publication); }
      catch (error) { logger.warn({ err: error }, "Could not publish workspace preference update"); }
      return result.preference;
    },
  };
}

import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  companyUserSidebarPreferences,
  userSidebarPreferences,
} from "@paperclipai/db";
import {
  capAgentChatPins,
  parseAgentChatPinKey,
  pruneStaleAgentChatPins,
  type SidebarOrderPreference,
  type SidebarPinnedNavigationPreference,
} from "@paperclipai/shared";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeOrderedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    orderedIds.push(trimmed);
  }
  return orderedIds;
}

function toPreference(orderedIds: unknown, updatedAt: Date | null): SidebarOrderPreference {
  return {
    orderedIds: normalizeOrderedIds(orderedIds),
    updatedAt,
  };
}

function toPinnedNavigation(pins: unknown, updatedAt: Date | null): SidebarPinnedNavigationPreference {
  return {
    pins: pins === null || pins === undefined ? null : capAgentChatPins(normalizeOrderedIds(pins)),
    updatedAt,
  };
}

export function sidebarPreferenceService(db: Db) {
  async function pruneInactiveAgentPins(companyId: string, pins: string[]): Promise<string[]> {
    const candidateIds: string[] = [];
    let hasAgentPins = false;
    for (const key of pins) {
      const parsed = parseAgentChatPinKey(key);
      if (!parsed) continue;
      hasAgentPins = true;
      if (parsed.companyId === companyId && UUID_PATTERN.test(parsed.agentId)) {
        candidateIds.push(parsed.agentId);
      }
    }
    if (!hasAgentPins) return pins;

    const activeRows = candidateIds.length > 0
      ? await db
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.companyId, companyId),
              inArray(agents.id, [...new Set(candidateIds)]),
              ne(agents.status, "terminated"),
            ),
          )
      : [];
    const activeIds = new Set(activeRows.map((row) => row.id));
    return pruneStaleAgentChatPins(pins, activeIds);
  }

  return {
    async getCompanyOrder(userId: string): Promise<SidebarOrderPreference> {
      const row = await db.query.userSidebarPreferences.findFirst({
        where: eq(userSidebarPreferences.userId, userId),
      });
      return toPreference(row?.companyOrder ?? [], row?.updatedAt ?? null);
    },

    async upsertCompanyOrder(userId: string, orderedIds: string[]): Promise<SidebarOrderPreference> {
      const now = new Date();
      const normalized = normalizeOrderedIds(orderedIds);
      const [row] = await db
        .insert(userSidebarPreferences)
        .values({
          userId,
          companyOrder: normalized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [userSidebarPreferences.userId],
          set: {
            companyOrder: normalized,
            updatedAt: now,
          },
        })
        .returning();
      return toPreference(row?.companyOrder ?? normalized, row?.updatedAt ?? now);
    },

    async getProjectOrder(companyId: string, userId: string): Promise<SidebarOrderPreference> {
      const row = await db.query.companyUserSidebarPreferences.findFirst({
        where: and(
          eq(companyUserSidebarPreferences.companyId, companyId),
          eq(companyUserSidebarPreferences.userId, userId),
        ),
      });
      return toPreference(row?.projectOrder ?? [], row?.updatedAt ?? null);
    },

    async upsertProjectOrder(
      companyId: string,
      userId: string,
      orderedIds: string[],
    ): Promise<SidebarOrderPreference> {
      const now = new Date();
      const normalized = normalizeOrderedIds(orderedIds);
      const [row] = await db
        .insert(companyUserSidebarPreferences)
        .values({
          companyId,
          userId,
          projectOrder: normalized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [companyUserSidebarPreferences.companyId, companyUserSidebarPreferences.userId],
          set: {
            projectOrder: normalized,
            updatedAt: now,
          },
        })
        .returning();
      return toPreference(row?.projectOrder ?? normalized, row?.updatedAt ?? now);
    },

    async getPinnedNavigation(companyId: string, userId: string): Promise<SidebarPinnedNavigationPreference> {
      const row = await db.query.companyUserSidebarPreferences.findFirst({
        where: and(
          eq(companyUserSidebarPreferences.companyId, companyId),
          eq(companyUserSidebarPreferences.userId, userId),
        ),
      });
      if (row?.pinnedNavigation === null || row?.pinnedNavigation === undefined) {
        return toPinnedNavigation(null, null);
      }
      const activePins = await pruneInactiveAgentPins(companyId, normalizeOrderedIds(row.pinnedNavigation));
      return toPinnedNavigation(activePins, row.updatedAt);
    },

    async upsertPinnedNavigation(
      companyId: string,
      userId: string,
      pins: string[],
    ): Promise<SidebarPinnedNavigationPreference> {
      const now = new Date();
      const activePins = await pruneInactiveAgentPins(companyId, normalizeOrderedIds(pins));
      const normalized = capAgentChatPins(activePins);
      const [row] = await db
        .insert(companyUserSidebarPreferences)
        .values({
          companyId,
          userId,
          pinnedNavigation: normalized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [companyUserSidebarPreferences.companyId, companyUserSidebarPreferences.userId],
          set: {
            pinnedNavigation: normalized,
            updatedAt: now,
          },
        })
        .returning();
      return toPinnedNavigation(row?.pinnedNavigation ?? normalized, row?.updatedAt ?? now);
    },
  };
}

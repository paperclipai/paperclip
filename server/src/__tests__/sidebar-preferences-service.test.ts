import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { sidebarPreferenceService } from "../services/sidebar-preferences.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-1";

function agentId(n: number) {
  return `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
}

function makeFakeDb(options: {
  storedPins: string[] | null;
  activeAgentIds: string[];
}) {
  let savedPins: string[] | null = options.storedPins;
  const updatedAt = new Date("2026-12-31T20:00:00.000Z");

  const db = {
    query: {
      companyUserSidebarPreferences: {
        findFirst: vi.fn(async () =>
          savedPins === null ? undefined : { pinnedNavigation: savedPins, updatedAt },
        ),
      },
    },
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(async () => options.activeAgentIds.map((id) => ({ id }))),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((vals: { pinnedNavigation?: string[] }) => ({
        onConflictDoUpdate: vi.fn(() => ({
          returning: vi.fn(async () => {
            savedPins = vals.pinnedNavigation ?? [];
            return [{ pinnedNavigation: savedPins, updatedAt }];
          }),
        })),
      })),
    })),
  };

  return {
    db: db as unknown as Db,
    getSavedPins: () => savedPins,
    selectSpy: db.select,
  };
}

describe("sidebarPreferenceService pinned navigation", () => {
  it("caps legacy stored pins at 9 agent chats interleaved with non-agent pins and persists the capped list on save", async () => {
    const activeIds = Array.from({ length: 12 }, (_, i) => agentId(i + 1));
    const storedPins = [
      "/apps",
      ...activeIds.slice(0, 5).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
      `task:${COMPANY_ID}:task-1`,
      ...activeIds.slice(5, 12).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
      `project:${COMPANY_ID}:project-1`,
    ];

    const { db, getSavedPins } = makeFakeDb({ storedPins, activeAgentIds: activeIds });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual([
      "/apps",
      ...activeIds.slice(0, 5).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
      `task:${COMPANY_ID}:task-1`,
      ...activeIds.slice(5, 9).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
      `project:${COMPANY_ID}:project-1`,
    ]);

    const saved = await svc.upsertPinnedNavigation(COMPANY_ID, USER_ID, read.pins!);
    expect(saved.pins).toEqual(read.pins);
    expect(getSavedPins()).toEqual(read.pins);
  });

  it("prunes deleted or terminated agent pins before applying the 9-agent cap", async () => {
    const deletedId = agentId(1);
    const terminatedId = agentId(2);
    const activeIds = Array.from({ length: 10 }, (_, i) => agentId(i + 3));
    const storedPins = [
      "/apps",
      `agent-chat:${COMPANY_ID}:${deletedId}`,
      `agent-chat:${COMPANY_ID}:${terminatedId}`,
      ...activeIds.map((id) => `agent-chat:${COMPANY_ID}:${id}`),
    ];

    const { db } = makeFakeDb({ storedPins, activeAgentIds: activeIds });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual([
      "/apps",
      ...activeIds.slice(0, 9).map((id) => `agent-chat:${COMPANY_ID}:${id}`),
    ]);
  });

  it("skips querying agents when there are no agent-chat pins", async () => {
    const { db, selectSpy } = makeFakeDb({
      storedPins: ["/apps", `task:${COMPANY_ID}:task-1`],
      activeAgentIds: [],
    });
    const svc = sidebarPreferenceService(db);

    const read = await svc.getPinnedNavigation(COMPANY_ID, USER_ID);
    expect(read.pins).toEqual(["/apps", `task:${COMPANY_ID}:task-1`]);
    expect(selectSpy).not.toHaveBeenCalled();
  });
});

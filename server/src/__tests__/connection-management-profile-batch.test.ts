import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  agents,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  toolMcpGateways,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { connectionManagementService } from "../services/connection-management.js";

function makeBatchDb(profileCount: number) {
  const profiles = Array.from({ length: profileCount }, (_, index) => ({
    id: `profile-${index}`,
    companyId: "company-1",
    profileKey: `profile-${index}`,
    name: `Profile ${index}`,
    description: null,
    status: "active",
    defaultAction: "deny",
    newToolsReviewedAt: null,
    metadata: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }));
  const profileEntries = profiles.flatMap((profile, index) => [{
    id: `entry-${index}`,
    companyId: "company-1",
    profileId: profile.id,
    selectorType: "tool_name",
    effect: "include",
    applicationId: null,
    connectionId: null,
    catalogEntryId: null,
    toolName: `tool-${index}`,
    riskLevel: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }]);
  const rows = new Map<unknown, unknown[]>([
    [toolProfiles, profiles],
    [toolProfileBindings, []],
    [toolMcpGateways, []],
    [toolProfileEntries, profileEntries],
    [toolCatalogEntries, profiles.map((_, index) => ({
      connectionId: `connection-${index}`,
      toolName: `tool-${index}`,
      riskLevel: "read",
    }))],
    [toolApplications, []],
    [toolConnections, []],
    [agents, []],
  ]);
  const queryCounts = new Map<unknown, number>();
  const db = {
    select: () => createBuilder(),
    selectDistinct: () => createBuilder(),
  } as unknown as Db;

  function createBuilder() {
    let table: unknown;
    const builder: Record<string, unknown> = {
      from: (selectedTable: unknown) => {
        table = selectedTable;
        queryCounts.set(table, (queryCounts.get(table) ?? 0) + 1);
        return builder;
      },
      where: () => builder,
      then: (
        onFulfilled?: (value: unknown[]) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows.get(table) ?? []).then(onFulfilled, onRejected),
    };
    return builder;
  }

  return { db, profiles, queryCounts };
}

describe("connection-management profile authorization batch", () => {
  it("loads profile authorization facts in a fixed number of queries as profile count grows", async () => {
    const twoProfileDb = makeBatchDb(2);
    const twelveProfileDb = makeBatchDb(12);

    const twoProfileBatch = await connectionManagementService(twoProfileDb.db)
      .loadProfileAuthorizationBatch("company-1", twoProfileDb.profiles.map(profile => profile.id));
    const twelveProfileBatch = await connectionManagementService(twelveProfileDb.db)
      .loadProfileAuthorizationBatch("company-1", twelveProfileDb.profiles.map(profile => profile.id));

    expect(twoProfileBatch.profiles.size).toBe(2);
    expect(twelveProfileBatch.profiles.size).toBe(12);
    for (const table of [toolProfiles, toolProfileBindings, toolMcpGateways, toolProfileEntries, toolCatalogEntries]) {
      expect(twelveProfileDb.queryCounts.get(table)).toBe(twoProfileDb.queryCounts.get(table));
    }
    expect(twelveProfileDb.queryCounts.get(toolProfiles)).toBe(1);
    expect(twelveProfileDb.queryCounts.get(toolProfileBindings)).toBe(1);
    expect(twelveProfileDb.queryCounts.get(toolMcpGateways)).toBe(1);
    expect(twelveProfileDb.queryCounts.get(toolProfileEntries)).toBe(1);
    expect(twelveProfileDb.queryCounts.get(toolCatalogEntries)).toBe(1);
  });
});

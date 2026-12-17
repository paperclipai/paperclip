import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  agents,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { createToolProfileService } from "../services/tool-access/profiles/service.js";
import {
  buildProfileDetails,
  summarizeProfile,
  type ProfileCatalogEntry,
} from "../services/tool-access/profiles/projection.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockDb(tableRows: Map<unknown, () => Promise<unknown[]> | unknown[]>) {
  const queriedTables: unknown[] = [];
  const db = {
    select: () => ({
      from: (table: unknown) => {
        queriedTables.push(table);
        const execute = () => {
          const handler = tableRows.get(table);
          if (!handler) {
            throw new Error(`Unexpected table query: ${String(table)}`);
          }
          return Promise.resolve(handler());
        };
        const builder: Record<string, unknown> = {
          where: () => builder,
          orderBy: () => builder,
          then: (
            onFulfilled?: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => execute().then(onFulfilled, onRejected),
        };
        return builder;
      },
    }),
  } as unknown as Db;
  return { db, queriedTables };
}

const now = new Date("2026-04-10T12:00:00.000Z");
const earlier = new Date("2026-04-01T12:00:00.000Z");
const newer = new Date("2026-04-09T12:00:00.000Z");

function makeProfileRow(overrides: Partial<typeof toolProfiles.$inferSelect> = {}): typeof toolProfiles.$inferSelect {
  return {
    id: "profile-1",
    companyId: "company-1",
    profileKey: "default",
    name: "Default",
    description: null,
    status: "active",
    defaultAction: "allow",
    newToolsReviewedAt: earlier,
    metadata: {},
    createdAt: earlier,
    updatedAt: now,
    ...overrides,
  };
}

function makeCatalogRow(index: number, overrides: Partial<ProfileCatalogEntry> = {}): ProfileCatalogEntry {
  return {
    id: `cat-${index}`,
    applicationId: `app-${index % 3}`,
    connectionId: `conn-${index % 2}`,
    toolName: `tool_${index}`,
    riskLevel: "read",
    status: "active",
    firstSeenAt: earlier,
    ...overrides,
  };
}

describe("tool-access profiles performance and parity", () => {
  it("never queries toolApplications or toolConnections in listProfiles or getProfile", async () => {
    const profileAllow = makeProfileRow({ id: "profile-allow", profileKey: "allow-all", defaultAction: "allow" });
    const profileDeny = makeProfileRow({ id: "profile-deny", profileKey: "deny-empty", defaultAction: "deny" });
    const catalog = [makeCatalogRow(0), makeCatalogRow(1), makeCatalogRow(2)];
    const companyAgents = [{ id: "agent-1" }, { id: "agent-2" }];
    const bindings: Array<typeof toolProfileBindings.$inferSelect> = [
      {
        id: "binding-1",
        companyId: "company-1",
        profileId: "profile-allow",
        targetType: "company",
        targetId: "company-1",
        priority: 100,
        metadata: {},
        createdByAgentId: null,
        createdByUserId: null,
        createdAt: earlier,
        updatedAt: earlier,
      },
    ];

    const tableRows = new Map<unknown, () => unknown[]>([
      [toolProfiles, () => [profileAllow, profileDeny]],
      [toolProfileEntries, () => []],
      [toolProfileBindings, () => bindings],
      [toolCatalogEntries, () => catalog],
      [agents, () => companyAgents],
      [toolApplications, () => {
        throw new Error("toolApplications must not be queried by listProfiles/getProfile");
      }],
      [toolConnections, () => {
        throw new Error("toolConnections must not be queried by listProfiles/getProfile");
      }],
    ]);

    const { db, queriedTables } = makeMockDb(tableRows);
    const service = createToolProfileService(db, () => now);

    const listed = await service.listProfiles("company-1");
    expect(listed).toHaveLength(2);
    expect(queriedTables).not.toContain(toolApplications);
    expect(queriedTables).not.toContain(toolConnections);
    expect(listed[0]?.summary).toEqual({
      accessMode: "all_except",
      allowedToolCount: 3,
      allowedApplicationCount: 3,
      excludedToolCount: 0,
      totalToolCount: 3,
      assignmentCount: 1,
      appliesToAgentCount: 2,
      isCompanyDefault: true,
    });
    expect(listed[1]?.summary).toEqual({
      accessMode: "selected",
      allowedToolCount: 0,
      allowedApplicationCount: 0,
      excludedToolCount: 0,
      totalToolCount: 3,
      assignmentCount: 0,
      appliesToAgentCount: 0,
      isCompanyDefault: false,
    });

    queriedTables.length = 0;
    const single = await service.getProfile("profile-allow", "company-1");
    expect(single.id).toBe("profile-allow");
    expect(queriedTables).not.toContain(toolApplications);
    expect(queriedTables).not.toContain(toolConnections);
  });

  it("coalesces concurrent listProfiles calls per company and cleans up after settle or error", async () => {
    const profileGate = deferred<Array<typeof toolProfiles.$inferSelect>>();
    let profileSelectCalls = 0;
    let shouldFail = false;

    const tableRows = new Map<unknown, () => Promise<unknown[]> | unknown[]>([
      [toolProfiles, () => {
        profileSelectCalls += 1;
        if (shouldFail) return Promise.reject(new Error("db timeout"));
        if (profileSelectCalls === 1) return profileGate.promise;
        return [makeProfileRow({ id: "profile-fresh" })];
      }],
      [toolProfileEntries, () => []],
      [toolProfileBindings, () => []],
      [toolCatalogEntries, () => [makeCatalogRow(0)]],
      [agents, () => [{ id: "agent-1" }]],
    ]);

    const { db } = makeMockDb(tableRows);
    const serviceA = createToolProfileService(db, () => now);
    const serviceB = createToolProfileService(db, () => now);

    const p1 = serviceA.listProfiles("company-1");
    const p2 = serviceB.listProfiles("company-1");
    const pOther = serviceA.listProfiles("company-2");

    await vi.waitFor(() => expect(profileSelectCalls).toBe(2));
    profileGate.resolve([makeProfileRow({ id: "profile-coalesced" })]);

    const [r1, r2, rOther] = await Promise.all([p1, p2, pOther]);
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(r1[0]?.id).toBe("profile-coalesced");
    expect(r2[0]?.id).toBe("profile-coalesced");
    expect(rOther[0]?.id).toBe("profile-fresh");

    // After settlement, a subsequent call runs a fresh query
    shouldFail = true;
    await expect(serviceA.listProfiles("company-1")).rejects.toThrow("db timeout");

    // After rejection, in-flight map is cleaned up so retry succeeds
    shouldFail = false;
    const recovered = await serviceA.listProfiles("company-1");
    expect(recovered[0]?.id).toBe("profile-fresh");
  });

  it("avoids redundant per-profile catalog scans for empty-entry and allow-without-exclude profiles while preserving parity", () => {
    let catalogItemReads = 0;
    const rawCatalog = Array.from({ length: 50 }, (_, index) =>
      makeCatalogRow(index, { firstSeenAt: index % 5 === 0 ? newer : earlier }),
    );
    const trackedCatalog: ProfileCatalogEntry[] = rawCatalog.map((row) => ({
      ...row,
      get id() {
        catalogItemReads += 1;
        return row.id;
      },
    }));

    const profiles = [
      makeProfileRow({ id: "p-allow-1", defaultAction: "allow" }),
      makeProfileRow({ id: "p-allow-2", defaultAction: "allow" }),
      makeProfileRow({ id: "p-deny-empty-1", defaultAction: "deny" }),
      makeProfileRow({ id: "p-deny-empty-2", defaultAction: "deny" }),
    ];
    const agentIds = ["agent-1", "agent-2", "agent-3"];

    const tableRows = new Map<unknown, () => unknown[]>([
      [toolProfiles, () => profiles],
      [toolProfileEntries, () => []],
      [toolProfileBindings, () => []],
      [toolCatalogEntries, () => trackedCatalog],
      [agents, () => agentIds.map((id) => ({ id }))],
    ]);

    const { db } = makeMockDb(tableRows);
    const service = createToolProfileService(db, () => now);

    return service.listProfiles("company-1").then((results) => {
      expect(results).toHaveLength(4);
      // At most 1 pass over catalog (50 reads) for stats, NOT 4 passes (200 reads)
      expect(catalogItemReads).toBeLessThanOrEqual(50);

      for (const [index, profile] of profiles.entries()) {
        const expected = buildProfileDetails({
          profile,
          entries: [],
          bindings: [],
          catalog: rawCatalog,
          agentIds,
        });
        expect(results[index]).toEqual(expected);
      }
    });
  });

  it("preserves exact summarizeProfile parity for mixed include/exclude and allow/deny profiles", () => {
    const catalog: ProfileCatalogEntry[] = [
      makeCatalogRow(0, { applicationId: "app-a", connectionId: "conn-1", toolName: "read_a", riskLevel: "read" }),
      makeCatalogRow(1, { applicationId: "app-a", connectionId: "conn-1", toolName: "write_a", riskLevel: "write" }),
      makeCatalogRow(2, { applicationId: "app-b", connectionId: "conn-2", toolName: "read_b", riskLevel: "read" }),
      makeCatalogRow(3, { applicationId: null, connectionId: "conn-3", toolName: "delete_c", riskLevel: "destructive" }),
    ];
    const agentIds = ["agent-1", "agent-2", "agent-3"];

    const allowWithExclude = summarizeProfile({
      profile: { companyId: "company-1", defaultAction: "allow" },
      entries: [
        {
          selectorType: "risk_level",
          effect: "exclude",
          applicationId: null,
          connectionId: null,
          catalogEntryId: null,
          toolName: null,
          riskLevel: "destructive",
        },
      ],
      bindings: [
        { targetType: "agent", targetId: "agent-1" },
        { targetType: "agent", targetId: "agent-unknown" },
      ],
      catalog,
      agentIds,
    });

    expect(allowWithExclude).toEqual({
      accessMode: "all_except",
      allowedToolCount: 3,
      allowedApplicationCount: 2,
      excludedToolCount: 1,
      totalToolCount: 4,
      assignmentCount: 2,
      appliesToAgentCount: 1,
      isCompanyDefault: false,
    });

    const denyWithIncludeAndExclude = summarizeProfile({
      profile: { companyId: "company-1", defaultAction: "deny" },
      entries: [
        {
          selectorType: "application",
          effect: "include",
          applicationId: "app-a",
          connectionId: null,
          catalogEntryId: null,
          toolName: null,
          riskLevel: null,
        },
        {
          selectorType: "tool_name",
          effect: "exclude",
          applicationId: null,
          connectionId: null,
          catalogEntryId: null,
          toolName: "write_a",
          riskLevel: null,
        },
      ],
      bindings: [{ targetType: "company", targetId: "company-1" }],
      catalog,
      agentIds,
    });

    expect(denyWithIncludeAndExclude).toEqual({
      accessMode: "selected",
      allowedToolCount: 1,
      allowedApplicationCount: 1,
      excludedToolCount: 1,
      totalToolCount: 4,
      assignmentCount: 1,
      appliesToAgentCount: 3,
      isCompanyDefault: true,
    });
  });
});

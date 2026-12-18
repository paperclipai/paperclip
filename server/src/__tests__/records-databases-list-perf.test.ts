import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  recordColumns,
  recordDatabases,
  records,
  recordViews,
  type RecordColumnRow,
  type RecordDatabaseRow,
  type RecordViewRow,
} from "@paperclipai/db";
import { hydrateDatabaseSummariesInTx, listDatabases } from "../services/records/databases-list.js";

function createFakeDb(resolver: (table: unknown, callIndex: number) => Promise<unknown[]>) {
  const tableCalls: unknown[] = [];
  const select = vi.fn(() => {
    let table: unknown = null;
    const chain: Record<string, unknown> = {
      from(t: unknown) {
        table = t;
        return chain;
      },
      innerJoin() { return chain; },
      where() { return chain; },
      orderBy() { return chain; },
      groupBy() { return chain; },
      limit() { return chain; },
      then(onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        const idx = tableCalls.length;
        tableCalls.push(table);
        return resolver(table, idx).then(onFulfilled, onRejected);
      },
    };
    return chain;
  });
  return {
    db: { select } as any,
    tableCalls,
    countFor(target: unknown) {
      return tableCalls.filter((t) => t === target).length;
    },
  };
}

function makeDatabaseRow(overrides: Partial<RecordDatabaseRow> = {}): RecordDatabaseRow {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: randomUUID(),
    companyId: randomUUID(),
    path: "crm/accounts",
    name: "Accounts",
    singularName: "Account",
    description: null,
    icon: null,
    instructions: null,
    useTitleInNaturalKey: true,
    naturalKeyColumnIds: [],
    schemaVersion: 1,
    accessMode: "company_open",
    createdByUserId: "user-owner",
    createdByAgentId: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeColumnRow(overrides: Partial<RecordColumnRow> = {}): RecordColumnRow {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: randomUUID(),
    companyId: randomUUID(),
    databaseId: randomUUID(),
    key: "status",
    name: "Status",
    kind: "text",
    description: null,
    required: false,
    position: 0,
    config: {},
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: true,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeViewRow(overrides: Partial<RecordViewRow> = {}): RecordViewRow {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: randomUUID(), companyId: randomUUID(), databaseId: randomUUID(),
    name: "All", layout: "table", groupByColumnId: null, filters: [], sorts: [],
    visibleColumnIds: null, settings: {}, isDefault: true, position: 0,
    createdAt: now, updatedAt: now, ...overrides,
  };
}

describe("hydrateDatabaseSummariesInTx preloaded relation enrichment", () => {
  it("skips Wave-3 enrichColumnRows DB queries when relation targets and paired columns are in dbRows/activeColRows", async () => {
    const companyId = randomUUID();
    const accountsDb = makeDatabaseRow({ companyId, path: "crm/accounts", name: "Accounts" });
    const dealsDb = makeDatabaseRow({ companyId, path: "crm/deals", name: "Deals" });
    const accountDealsColId = randomUUID();
    const dealAccountColId = randomUUID();
    const parentColId = randomUUID();
    const childColId = randomUUID();

    const activeCols = [
      makeColumnRow({
        id: accountDealsColId, companyId, databaseId: accountsDb.id, key: "deals", name: "Deals",
        kind: "relation", relationTargetDatabaseId: dealsDb.id, pairedColumnId: dealAccountColId,
      }),
      makeColumnRow({
        id: parentColId, companyId, databaseId: accountsDb.id, key: "parent_account", name: "Parent",
        kind: "relation", relationTargetDatabaseId: accountsDb.id, pairedColumnId: childColId,
      }),
      makeColumnRow({
        id: childColId, companyId, databaseId: accountsDb.id, key: "child_accounts", name: "Children",
        kind: "relation", relationTargetDatabaseId: accountsDb.id, pairedColumnId: parentColId, isCanonicalEdgeOwner: false,
      }),
      makeColumnRow({
        id: dealAccountColId, companyId, databaseId: dealsDb.id, key: "account", name: "Account",
        kind: "relation", relationTargetDatabaseId: accountsDb.id, pairedColumnId: accountDealsColId, isCanonicalEdgeOwner: false,
      }),
    ];

    const fake = createFakeDb(async (table) => {
      if (table === recordColumns) return activeCols;
      if (table === recordViews) return [makeViewRow({ companyId, databaseId: accountsDb.id })];
      if (table === records) return [{ databaseId: accountsDb.id, cnt: 3 }];
      return [];
    });

    const summaries = await hydrateDatabaseSummariesInTx(fake.db, companyId, [accountsDb, dealsDb]);

    expect(fake.countFor(recordDatabases)).toBe(0);
    expect(fake.countFor(recordColumns)).toBe(1);
    expect(fake.tableCalls).toHaveLength(3);

    const accounts = summaries.find((d) => d.id === accountsDb.id)!;
    expect(accounts.columns?.find((c) => c.key === "deals")).toMatchObject({
      relationTargetDatabasePath: "crm/deals",
      relationTargetDatabaseName: "Deals",
      pairedColumnKey: "account",
    });
    expect(accounts.columns?.find((c) => c.key === "parent_account")).toMatchObject({
      relationTargetDatabasePath: "crm/accounts",
      relationTargetDatabaseName: "Accounts",
      pairedColumnKey: "child_accounts",
    });
    expect(summaries.find((d) => d.id === dealsDb.id)?.columns?.find((c) => c.key === "account")).toMatchObject({
      relationTargetDatabasePath: "crm/accounts",
      relationTargetDatabaseName: "Accounts",
      pairedColumnKey: "deals",
    });
  });

  it("merges caller preloadedTargetDbById with dbRows and falls back only for unpreloaded, archived, or missing targets", async () => {
    const companyId = randomUUID();
    const renamedDb = makeDatabaseRow({ companyId, path: "ops/renamed", name: "Renamed" });
    const callerOnlyDbId = randomUUID();
    const archivedTargetDbId = randomUUID();
    const missingTargetDbId = randomUUID();
    const archivedPairedColId = randomUUID();
    const missingPairedColId = randomUUID();

    const activeCols = [
      makeColumnRow({ companyId, databaseId: renamedDb.id, key: "self_rel", kind: "relation", relationTargetDatabaseId: renamedDb.id }),
      makeColumnRow({ companyId, databaseId: renamedDb.id, key: "caller_rel", kind: "relation", relationTargetDatabaseId: callerOnlyDbId }),
      makeColumnRow({ companyId, databaseId: renamedDb.id, key: "archived_rel", kind: "relation", relationTargetDatabaseId: archivedTargetDbId, pairedColumnId: archivedPairedColId }),
      makeColumnRow({ companyId, databaseId: renamedDb.id, key: "dangling_rel", kind: "relation", relationTargetDatabaseId: missingTargetDbId, pairedColumnId: missingPairedColId }),
    ];

    let columnCalls = 0;
    const fake = createFakeDb(async (table) => {
      if (table === recordColumns) {
        columnCalls += 1;
        return columnCalls === 1 ? activeCols : [{ id: archivedPairedColId, key: "archived_reverse_key" }];
      }
      if (table === recordDatabases) return [{ id: archivedTargetDbId, path: "archive/legacy", name: "Legacy" }];
      return [];
    });

    const callerPreloaded = new Map([
      [renamedDb.id, { path: "ops/old_name", name: "Old Name" }],
      [callerOnlyDbId, { path: "ops/external", name: "External" }],
    ]);

    const [summary] = await hydrateDatabaseSummariesInTx(fake.db, companyId, [renamedDb], undefined, callerPreloaded);

    expect(fake.countFor(recordDatabases)).toBe(1);
    expect(fake.countFor(recordColumns)).toBe(2);
    expect(summary?.columns?.find((c) => c.key === "self_rel")).toMatchObject({
      relationTargetDatabasePath: "ops/renamed",
      relationTargetDatabaseName: "Renamed",
    });
    expect(summary?.columns?.find((c) => c.key === "caller_rel")).toMatchObject({
      relationTargetDatabasePath: "ops/external",
      relationTargetDatabaseName: "External",
    });
    expect(summary?.columns?.find((c) => c.key === "archived_rel")).toMatchObject({
      relationTargetDatabasePath: "archive/legacy",
      relationTargetDatabaseName: "Legacy",
      pairedColumnKey: "archived_reverse_key",
    });
    expect(summary?.columns?.find((c) => c.key === "dangling_rel")).toMatchObject({
      relationTargetDatabasePath: null,
      relationTargetDatabaseName: null,
      pairedColumnKey: null,
    });
  });

  it("avoids Wave-3 queries in filtered listDatabases when paired columns belong to the filtered databases", async () => {
    const companyId = randomUUID();
    const accountsDb = makeDatabaseRow({ companyId, path: "crm/accounts", name: "Accounts" });
    const dealsDb = makeDatabaseRow({ companyId, path: "crm/deals", name: "Deals" });
    const opsDb = makeDatabaseRow({ companyId, path: "ops/incidents", name: "Incidents" });
    const accountDealsColId = randomUUID();
    const dealAccountColId = randomUUID();

    const crmCols = [
      makeColumnRow({ id: accountDealsColId, companyId, databaseId: accountsDb.id, key: "deals", kind: "relation", relationTargetDatabaseId: dealsDb.id, pairedColumnId: dealAccountColId }),
      makeColumnRow({ id: dealAccountColId, companyId, databaseId: dealsDb.id, key: "account", kind: "relation", relationTargetDatabaseId: accountsDb.id, pairedColumnId: accountDealsColId, isCanonicalEdgeOwner: false }),
    ];

    const fake = createFakeDb(async (table) => {
      if (table === recordDatabases) return [accountsDb, dealsDb, opsDb];
      if (table === recordColumns) return crmCols;
      return [];
    });

    const result = await listDatabases(fake.db, companyId, { includeArchived: false, prefix: "crm" });

    expect(result.databases.map((d) => d.path)).toEqual(["crm/accounts", "crm/deals"]);
    expect(fake.countFor(recordDatabases)).toBe(1);
    expect(fake.countFor(recordColumns)).toBe(1);
  });
});

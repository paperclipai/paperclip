import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  recordColumns,
  recordDatabasePermissions,
  recordDatabases,
  records,
  recordViews,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
  type RecordViewRow,
} from "@paperclipai/db";
import { getDatabase } from "../services/records/databases.js";
import type { RecordServiceActor } from "../services/records/common.js";

function createBarrier(expectedCount: number) {
  let arrived = 0;
  let maxConcurrent = 0;
  let inFlight = 0;
  const waiters: Array<() => void> = [];

  return {
    get maxConcurrent() {
      return maxConcurrent;
    },
    async enter<T>(value: T): Promise<T> {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      arrived += 1;
      if (arrived >= expectedCount) {
        for (const release of waiters.splice(0)) release();
      } else {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(
                `Expected ${expectedCount} concurrent queries, but only ${arrived} arrived`,
              ),
            );
          }, 150);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      inFlight -= 1;
      return value;
    },
  };
}

function createFakeDb(resolver: (table: unknown, callIndex: number) => Promise<unknown[]>) {
  const tableCalls: unknown[] = [];
  const select = vi.fn(() => {
    let table: unknown = null;
    const chain: Record<string, unknown> = {
      from(t: unknown) {
        table = t;
        return chain;
      },
      where() {
        return chain;
      },
      orderBy() {
        return chain;
      },
      limit() {
        return chain;
      },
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
    ownerTeamId: null,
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
    id: randomUUID(),
    companyId: randomUUID(),
    databaseId: randomUUID(),
    name: "All",
    layout: "table",
    groupByColumnId: null,
    filters: [],
    sorts: [],
    visibleColumnIds: null,
    settings: {},
    isDefault: true,
    position: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makePermissionRow(
  overrides: Partial<RecordDatabasePermissionRow> = {},
): RecordDatabasePermissionRow {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: randomUUID(),
    companyId: randomUUID(),
    databaseId: randomUUID(),
    principalType: "user",
    principalId: "user-member",
    canRead: true,
    canCreate: true,
    canUpdate: true,
    canDelete: false,
    canManageSchema: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("getDatabase query reduction and concurrency", () => {
  it("loads permissions once before overlapping columns, views, and record count", async () => {
    const companyId = randomUUID();
    const dbRow = makeDatabaseRow({ companyId });
    const colRow = makeColumnRow({ companyId, databaseId: dbRow.id, key: "owner_name", name: "Owner" });
    const viewRow = makeViewRow({ companyId, databaseId: dbRow.id });
    const permRow = makePermissionRow({ companyId, databaseId: dbRow.id });
    const actor: RecordServiceActor = {
      actorType: "user",
      actorId: "user-member",
      userId: "user-member",
      agentId: null,
      membershipRole: "member",
    };

    const detailBarrier = createBarrier(3);
    const fake = createFakeDb(async (table) => {
      if (table === recordDatabases) return [dbRow];
      if (table === recordDatabasePermissions) return [permRow];
      if (table === recordColumns) return detailBarrier.enter([colRow]);
      if (table === recordViews) return detailBarrier.enter([viewRow]);
      if (table === records) return detailBarrier.enter([{ cnt: 7 }]);
      return [];
    });

    const detail = await getDatabase(fake.db, companyId, dbRow.path, {}, actor);

    expect(detailBarrier.maxConcurrent).toBe(3);
    expect(fake.countFor(recordDatabasePermissions)).toBe(1);
    expect(fake.countFor(recordDatabases)).toBe(1);
    expect(detail.id).toBe(dbRow.id);
    expect(detail.recordCount).toBe(7);
    expect(detail.columns).toHaveLength(1);
    expect(detail.views).toHaveLength(1);
    expect(detail.permissions).toHaveLength(1);
    expect(detail.effectivePermissions?.read).toBe(true);
    expect(detail.effectivePermissions?.delete).toBe(false);
  });

  it("batches active and archived column enrichment into a single lookup and partitions results cleanly", async () => {
    const companyId = randomUUID();
    const dbRow = makeDatabaseRow({ companyId });
    const targetDbA = randomUUID();
    const targetDbB = randomUUID();
    const activeRelCol = makeColumnRow({
      companyId,
      databaseId: dbRow.id,
      key: "account",
      name: "Account",
      kind: "relation",
      relationTargetDatabaseId: targetDbA,
    });
    const archivedRelCol = makeColumnRow({
      companyId,
      databaseId: dbRow.id,
      key: "legacy_account",
      name: "Legacy Account",
      kind: "relation",
      relationTargetDatabaseId: targetDbB,
      archivedAt: new Date("2026-01-02T00:00:00.000Z"),
    });
    const actor: RecordServiceActor = {
      actorType: "user",
      actorId: "user-owner",
      userId: "user-owner",
      agentId: null,
      membershipRole: "owner",
    };

    let recordDatabasesCall = 0;
    const fake = createFakeDb(async (table) => {
      if (table === recordDatabases) {
        recordDatabasesCall += 1;
        if (recordDatabasesCall === 1) return [dbRow];
        return [
          { id: targetDbA, path: "crm/target-a", name: "Target A" },
          { id: targetDbB, path: "crm/target-b", name: "Target B" },
        ];
      }
      if (table === recordColumns) return [activeRelCol, archivedRelCol];
      if (table === recordViews) return [];
      if (table === records) return [{ cnt: 0 }];
      if (table === recordDatabasePermissions) return [];
      return [];
    });

    const detail = await getDatabase(
      fake.db,
      companyId,
      dbRow.path,
      { includeArchivedColumns: true },
      actor,
    );

    expect(fake.countFor(recordDatabases)).toBe(2);
    expect(detail.columns).toHaveLength(1);
    expect(detail.columns[0]?.relationTargetDatabasePath).toBe("crm/target-a");
    expect(detail.archivedColumns).toHaveLength(1);
    expect(detail.archivedColumns?.[0]?.relationTargetDatabasePath).toBe("crm/target-b");

    let emptyArchivedDbCalls = 0;
    const fakeNoArchived = createFakeDb(async (table) => {
      if (table === recordDatabases) {
        emptyArchivedDbCalls += 1;
        if (emptyArchivedDbCalls === 1) return [dbRow];
        return [{ id: targetDbA, path: "crm/target-a", name: "Target A" }];
      }
      if (table === recordColumns) return [activeRelCol];
      if (table === recordViews) return [];
      if (table === records) return [{ cnt: 0 }];
      if (table === recordDatabasePermissions) return [];
      return [];
    });

    const noArchivedDetail = await getDatabase(
      fakeNoArchived.db,
      companyId,
      dbRow.path,
      { includeArchivedColumns: true },
      actor,
    );
    expect(noArchivedDetail.archivedColumns).toEqual([]);
    expect(fakeNoArchived.countFor(recordDatabases)).toBe(2);
  });

  it("fails closed with 404 for missing database and 403 before columns, views, count, or enrichment for unauthorized actors", async () => {
    const companyId = randomUUID();
    const missingFake = createFakeDb(async () => []);

    await expect(
      getDatabase(missingFake.db, companyId, "crm/missing"),
    ).rejects.toMatchObject({ status: 404 });
    expect(missingFake.countFor(recordDatabases)).toBe(1);
    expect(missingFake.countFor(recordDatabasePermissions)).toBe(0);
    expect(missingFake.countFor(recordColumns)).toBe(0);

    const targetDbId = randomUUID();
    const restrictedDb = makeDatabaseRow({ companyId, accessMode: "restricted" });
    const relCol = makeColumnRow({
      companyId,
      databaseId: restrictedDb.id,
      key: "secret_rel",
      name: "Secret",
      kind: "relation",
      relationTargetDatabaseId: targetDbId,
    });
    const restrictedActor: RecordServiceActor = {
      actorType: "user",
      actorId: "user-denied",
      userId: "user-denied",
      agentId: null,
      membershipRole: "member",
    };

    const deniedFake = createFakeDb(async (table) => {
      if (table === recordDatabases) return [restrictedDb];
      if (table === recordColumns) return [relCol];
      if (table === recordViews) return [];
      if (table === records) return [{ cnt: 3 }];
      if (table === recordDatabasePermissions) return [];
      return [];
    });

    await expect(
      getDatabase(deniedFake.db, companyId, restrictedDb.path, { includeArchivedColumns: true }, restrictedActor),
    ).rejects.toMatchObject({
      status: 403,
      details: {
        code: "record_database_permission_denied",
        action: "read",
      },
    });
    expect(deniedFake.countFor(recordDatabasePermissions)).toBe(1);
    expect(deniedFake.countFor(recordDatabases)).toBe(1);
    expect(deniedFake.countFor(recordColumns)).toBe(0);
    expect(deniedFake.countFor(recordViews)).toBe(0);
    expect(deniedFake.countFor(records)).toBe(0);
  });
});

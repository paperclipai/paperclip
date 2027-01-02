import { describe, expect, it } from "vitest";
import type {
  ActivityEvent,
  CompanyRecordDetail,
  RecordDatabaseDetail,
} from "@paperclipai/shared";
import {
  buildRecordActivityItems,
  extractRecordActivityReceipts,
} from "./record-activity-items";

const COMPANY_ID = "comp-1";
const DB_CAMPAIGNS_ID = "db-campaigns";
const DB_DELIVERABLES_ID = "db-deliverables";

function makeDatabase(
  overrides: Partial<RecordDatabaseDetail> & { id: string; path: string; name: string },
): RecordDatabaseDetail {
  return {
    companyId: COMPANY_ID,
    singularName: overrides.name.replace(/s$/, ""),
    description: null,
    instructions: null,
    icon: null,
    accessMode: "company_open",
    naturalKeyColumnIds: [],
    useTitleInNaturalKey: true,
    schemaVersion: 1,
    createdByUserId: null,
    createdByAgentId: null,
    defaultViewId: null,
    archivedAt: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    columns: [
      {
        id: "col-status",
        databaseId: overrides.id,
        companyId: COMPANY_ID,
        key: "status",
        name: "Status",
        description: null,
        kind: "status",
        required: false,
        position: 0,
        relationTargetDatabaseId: null,
        pairedColumnId: null,
        isCanonicalEdgeOwner: false,
        config: {
          options: [
            { id: "opt-ready", key: "ready", label: "Ready", tone: "success", group: "done" },
            { id: "opt-draft", key: "draft", label: "Draft", tone: "info", group: "active" },
          ],
        },
        archivedAt: null,
        createdAt: "2026-12-16T00:00:00.000Z",
        updatedAt: "2026-12-16T00:00:00.000Z",
      },
      {
        id: "col-wave",
        databaseId: overrides.id,
        companyId: COMPANY_ID,
        key: "wave",
        name: "Wave",
        description: null,
        kind: "text",
        required: false,
        position: 1,
        relationTargetDatabaseId: null,
        pairedColumnId: null,
        isCanonicalEdgeOwner: false,
        config: {},
        archivedAt: null,
        createdAt: "2026-12-16T00:00:00.000Z",
        updatedAt: "2026-12-16T00:00:00.000Z",
      },
    ],
    views: [],
    derivedJsonSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: `paperclip://records/${overrides.path}`,
      title: overrides.name,
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    recordCount: 1,
    ...overrides,
  };
}

function makeRecord(
  overrides: Partial<CompanyRecordDetail> & { id: string; title: string; databaseId: string },
): CompanyRecordDetail {
  return {
    companyId: COMPANY_ID,
    databasePath: overrides.databaseId === DB_CAMPAIGNS_ID ? "marketing/campaigns" : "marketing/deliverables",
    properties: { status: "ready", wave: "Wave 1" },
    rawValues: { "col-status": "ready", "col-wave": "Wave 1" },
    recordKey: `rec-${overrides.id}`,
    naturalKeyHash: null,
    documentId: null,
    body: "Launch plan overview for Slack in Paperclip.",
    document: null,
    linkedIssues: [
      {
        linkId: "link-1",
        issueId: "issue-1",
        identifier: "PAP-10529",
        title: "Launch Slack in Paperclip",
        status: "in_progress",
        assigneeAgentId: null,
        assigneeUserId: null,
        relationship: "related",
        note: null,
        createdAt: "2026-12-16T00:00:00.000Z",
      },
    ],
    externalRef: null,
    generation: 1,
    position: 0,
    createdByUserId: null,
    createdByAgentId: "agent-1",
    updatedByUserId: null,
    updatedByAgentId: "agent-1",
    archivedAt: null,
    createdAt: "2026-12-16T01:00:00.000Z",
    updatedAt: "2026-12-16T01:00:00.000Z",
    ...overrides,
  };
}

function makeEvent(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id: "evt-1",
    companyId: COMPANY_ID,
    actorType: "agent",
    actorId: "agent-1",
    action: "record.created",
    entityType: "record",
    entityId: "rec-1",
    agentId: "agent-1",
    runId: "run-1",
    details: {
      databaseId: DB_CAMPAIGNS_ID,
      databasePath: "marketing/campaigns",
      sourceIssueId: "issue-1",
      generation: 1,
    },
    createdAt: new Date("2026-12-16T01:00:00.000Z"),
    ...overrides,
  };
}

describe("record-activity-items", () => {
  const dbCampaigns = makeDatabase({
    id: DB_CAMPAIGNS_ID,
    path: "marketing/campaigns",
    name: "Campaigns",
  });
  const dbDeliverables = makeDatabase({
    id: DB_DELIVERABLES_ID,
    path: "marketing/deliverables",
    name: "Deliverables",
  });
  const dbs = new Map<string, RecordDatabaseDetail>([
    [DB_CAMPAIGNS_ID, dbCampaigns],
    [DB_DELIVERABLES_ID, dbDeliverables],
  ]);

  it("ignores non-record events", () => {
    const receipts = extractRecordActivityReceipts([
      makeEvent({ entityType: "project", action: "project.created" }),
      makeEvent({ entityType: "issue", action: "issue.comment_added" }),
    ]);
    expect(receipts).toEqual([]);
  });

  it("renders a single created record as a SingleRecordCard spotlight", () => {
    const rec = makeRecord({ id: "rec-1", title: "Slack in Paperclip", databaseId: DB_CAMPAIGNS_ID });
    const items = buildRecordActivityItems(
      [makeEvent()],
      new Map([[rec.id, rec]]),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("single");
    if (items[0]?.presentation.variant === "single") {
      expect(items[0].presentation.record.title).toBe("Slack in Paperclip");
      expect(items[0].presentation.record.status?.label).toBe("Ready");
      expect(items[0].presentation.record.linkedTasks?.[0]?.identifier).toBe("PAP-10529");
    }
  });

  it("renders a single updated record with propertyKeys as an UpdatedRecordDiffCard", () => {
    const rec = makeRecord({
      id: "rec-1",
      title: "Slack in Paperclip",
      databaseId: DB_CAMPAIGNS_ID,
      generation: 3,
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          action: "record.updated",
          details: {
            databaseId: DB_CAMPAIGNS_ID,
            databasePath: "marketing/campaigns",
            fields: ["properties", "body"],
            propertyKeys: ["status", "wave"],
            generation: 3,
            archived: false,
          },
        }),
      ],
      new Map([[rec.id, rec]]),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("updated");
    if (items[0]?.presentation.variant === "updated") {
      expect(items[0].presentation.diffs.map((d) => d.key)).toEqual(["status", "wave"]);
      expect(items[0].presentation.notesSummary).toBe("Page body updated");
    }
  });

  it("groups multiple created records in one database into a CreatedRecordsTableCard", () => {
    const rec1 = makeRecord({ id: "rec-1", title: "X Launch Thread", databaseId: DB_DELIVERABLES_ID });
    const rec2 = makeRecord({ id: "rec-2", title: "Docs Quickstart", databaseId: DB_DELIVERABLES_ID });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-1",
          entityId: "rec-1",
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
        makeEvent({
          id: "evt-2",
          entityId: "rec-2",
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
          createdAt: new Date("2026-12-16T01:00:05.000Z"),
        }),
      ],
      new Map([
        [rec1.id, rec1],
        [rec2.id, rec2],
      ]),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("table");
    if (items[0]?.presentation.variant === "table") {
      expect(items[0].presentation.rows).toHaveLength(2);
      expect(items[0].presentation.chipLabel).toBe("+2 created");
    }
  });

  it("builds filtered tableHref with record IDs and filterOverride for table and bulk cards", () => {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const id3 = "33333333-3333-4333-8333-333333333333";
    const rec1 = makeRecord({ id: id1, title: "X Launch Thread", databaseId: DB_DELIVERABLES_ID });
    const rec2 = makeRecord({ id: id2, title: "Docs Quickstart", databaseId: DB_DELIVERABLES_ID });
    const rec3 = makeRecord({ id: id3, title: "Slack Campaign", databaseId: DB_CAMPAIGNS_ID });

    const tableItems = buildRecordActivityItems(
      [
        makeEvent({ id: "evt-1", entityId: id1, details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" } }),
        makeEvent({ id: "evt-2", entityId: id2, details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" } }),
      ],
      new Map([[id1, rec1], [id2, rec2]]),
      dbs,
    );
    expect(tableItems[0]?.presentation.variant).toBe("table");
    if (tableItems[0]?.presentation.variant === "table") {
      const parsed = new URL(tableItems[0].presentation.tableHref!, "https://example.test");
      expect(parsed.pathname).toBe("/databases/marketing/deliverables");
      expect(parsed.searchParams.get("ids")).toBe(`${id1},${id2}`);
      expect(parsed.searchParams.get("filterOverride")).toBe("1");
    }

    const bulkItems = buildRecordActivityItems(
      [
        makeEvent({ id: "evt-1", entityId: id1, details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" } }),
        makeEvent({ id: "evt-3", entityId: id3, details: { databaseId: DB_CAMPAIGNS_ID, databasePath: "marketing/campaigns" } }),
      ],
      new Map([[id1, rec1], [id3, rec3]]),
      dbs,
    );
    expect(bulkItems[0]?.presentation.variant).toBe("bulk");
    if (bulkItems[0]?.presentation.variant === "bulk") {
      const delivGroup = bulkItems[0].presentation.groups.find((g) => g.id === DB_DELIVERABLES_ID);
      const parsed = new URL(delivGroup!.tableHref!, "https://example.test");
      expect(parsed.searchParams.get("ids")).toBe(id1);
      expect(parsed.searchParams.get("filterOverride")).toBe("1");
    }
  });

  it("groups records across multiple databases in the same run into a BulkMutationSummaryCard", () => {
    const rec1 = makeRecord({ id: "rec-1", title: "Slack Campaign", databaseId: DB_CAMPAIGNS_ID });
    const rec2 = makeRecord({ id: "rec-2", title: "X Thread", databaseId: DB_DELIVERABLES_ID });
    const items = buildRecordActivityItems(
      [
        makeEvent({ id: "evt-1", entityId: "rec-1", details: { databaseId: DB_CAMPAIGNS_ID } }),
        makeEvent({ id: "evt-2", entityId: "rec-2", details: { databaseId: DB_DELIVERABLES_ID } }),
      ],
      new Map([
        [rec1.id, rec1],
        [rec2.id, rec2],
      ]),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("bulk");
    if (items[0]?.presentation.variant === "bulk") {
      expect(items[0].presentation.groups).toHaveLength(2);
    }
  });

  it("renders an archived-only burst as a CleanupArchiveCard", () => {
    const rec = makeRecord({
      id: "rec-old",
      title: "Demo Slack stub",
      databaseId: DB_CAMPAIGNS_ID,
      archivedAt: "2026-12-16T01:00:00.000Z",
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          action: "record.updated",
          entityId: "rec-old",
          details: { databaseId: DB_CAMPAIGNS_ID, archived: true },
        }),
      ],
      new Map([[rec.id, rec]]),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("cleanup");
  });

  it("renders a redacted edge notice without leaking restricted databasePath", () => {
    const items = buildRecordActivityItems(
      [
        makeEvent({
          entityId: "rec-secret",
          details: { databaseId: "db-secret", databasePath: "finance/budgets" },
        }),
      ],
      new Map(),
      dbs,
      new Set(["rec-secret"]),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("redacted");
    if (items[0]?.presentation.variant === "redacted") {
      expect(items[0].presentation.notice.databasePath).toBe("Restricted database");
    }
  });

  it("renders server-redacted record receipts directly as a redacted notice", () => {
    const items = buildRecordActivityItems(
      [
        makeEvent({
          entityId: "rec-secret",
          details: { sourceIssueId: "issue-1", redacted: true },
        }),
      ],
      new Map(),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("redacted");
    if (items[0]?.presentation.variant === "redacted") {
      expect(items[0].presentation.notice.databasePath).toBe("Restricted database");
    }
  });

  it("resolves relation properties and column-ID property keys in UpdatedRecordDiffCard", () => {
    const baseDb = dbs.get(DB_DELIVERABLES_ID)!;
    const dbWithRelation: RecordDatabaseDetail = {
      ...baseDb,
      columns: [
        ...baseDb.columns,
        {
          id: "col-rel-campaign",
          companyId: "co-1",
          databaseId: DB_DELIVERABLES_ID,
          key: "campaign",
          name: "Campaign",
          description: null,
          kind: "relation",
          required: false,
          position: 3,
          config: {},
          relationTargetDatabaseId: DB_CAMPAIGNS_ID,
          pairedColumnId: null,
          isCanonicalEdgeOwner: true,
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    };
    const rec = makeRecord({
      id: "rec-rel-1",
      title: "X Launch Thread",
      databaseId: DB_DELIVERABLES_ID,
      properties: { status: "ready", wave: "Wave 1" },
      relationsByColumnId: {
        "col-rel-campaign": [
          {
            id: "camp-1",
            recordKey: "slack-campaign",
            title: "Slack in Paperclip",
            databaseId: DB_CAMPAIGNS_ID,
            databasePath: "marketing/campaigns",
            redacted: false,
          },
        ],
      },
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          action: "record.updated",
          entityId: rec.id,
          details: {
            databaseId: DB_DELIVERABLES_ID,
            propertyKeys: ["col-wave", "col-rel-campaign"],
          },
        }),
      ],
      new Map([[rec.id, rec]]),
      new Map([[DB_DELIVERABLES_ID, dbWithRelation]]),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("updated");
    if (items[0]?.presentation.variant === "updated") {
      expect(items[0].presentation.diffs).toEqual([
        { key: "wave", label: "Wave", kind: "text", after: { text: "Wave 1", mono: false } },
        {
          key: "campaign",
          label: "Campaign",
          kind: "relation",
          after: { text: "Slack in Paperclip" },
        },
      ]);
    }
  });

  it("treats archive followed by restore in the same burst as active rather than cleanup", () => {
    const rec = makeRecord({
      id: "rec-restored",
      title: "Restored Deliverable",
      databaseId: DB_DELIVERABLES_ID,
      archivedAt: null,
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-1",
          action: "record.updated",
          entityId: rec.id,
          createdAt: new Date("2026-12-16T01:00:00.000Z"),
          details: { databaseId: DB_DELIVERABLES_ID, archived: true },
        }),
        makeEvent({
          id: "evt-2",
          action: "record.updated",
          entityId: rec.id,
          createdAt: new Date("2026-12-16T01:00:05.000Z"),
          details: { databaseId: DB_DELIVERABLES_ID, archived: false, fields: ["title"] },
        }),
      ],
      new Map([[rec.id, rec]]),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("updated");
  });

  it("preserves receipt-based totals when a large burst exceeds hydrated records", () => {
    const events = Array.from({ length: 45 }, (_, idx) =>
      makeEvent({
        id: `evt-${idx + 1}`,
        entityId: `rec-${idx + 1}`,
        createdAt: new Date(Date.parse("2026-12-16T01:00:00.000Z") + idx * 100),
        details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
      }),
    );
    const hydrated = new Map<string, CompanyRecordDetail>();
    for (let i = 0; i < 40; i += 1) {
      const rec = makeRecord({
        id: `rec-${i + 1}`,
        title: `Deliverable ${i + 1}`,
        databaseId: DB_DELIVERABLES_ID,
      });
      hydrated.set(rec.id, rec);
    }
    const items = buildRecordActivityItems(events, hydrated, dbs);
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("table");
    if (items[0]?.presentation.variant === "table") {
      expect(items[0].presentation.totalCount).toBe(45);
      expect(items[0].presentation.rows).toHaveLength(40);
      expect(items[0].presentation.headline).toBe("Created 45 deliverables");
      expect(items[0].presentation.chipLabel).toBe("+45 created");
    }
  });

  it("redacts older receipts without databaseId when the cached record's database is denied", () => {
    const rec = makeRecord({
      id: "rec-legacy-1",
      title: "Sensitive Legacy Record",
      databaseId: "db-restricted",
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-legacy-1",
          entityId: rec.id,
          details: { sourceIssueId: "issue-1" },
        }),
      ],
      new Map([[rec.id, rec]]),
      dbs,
      new Set(),
      new Set(["db-restricted"]),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("redacted");
    expect(JSON.stringify(items)).not.toContain("Sensitive Legacy Record");
  });

  it("passes live archive state into cleanup items so already-restored records show Re-archive", () => {
    const archivedRec = makeRecord({
      id: "rec-still-archived",
      title: "Still Archived",
      databaseId: DB_DELIVERABLES_ID,
      archivedAt: "2026-12-16T01:00:00.000Z",
    });
    const restoredRec = makeRecord({
      id: "rec-already-restored",
      title: "Already Restored",
      databaseId: DB_DELIVERABLES_ID,
      archivedAt: null,
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-arch-1",
          action: "record.updated",
          entityId: archivedRec.id,
          createdAt: new Date("2026-12-16T01:00:00.000Z"),
          details: { databaseId: DB_DELIVERABLES_ID, archived: true },
        }),
        makeEvent({
          id: "evt-arch-2",
          action: "record.updated",
          entityId: restoredRec.id,
          createdAt: new Date("2026-12-16T01:00:05.000Z"),
          details: { databaseId: DB_DELIVERABLES_ID, archived: true },
        }),
      ],
      new Map([
        [archivedRec.id, archivedRec],
        [restoredRec.id, restoredRec],
      ]),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("cleanup");
    if (items[0]?.presentation.variant === "cleanup") {
      expect(items[0].presentation.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: archivedRec.id, archived: true }),
          expect.objectContaining({ id: restoredRec.id, archived: false }),
        ]),
      );
    }
  });

  it("labels saved JSON object/array properties as Updated and null/empty values as Cleared", () => {
    const baseDb = dbs.get(DB_DELIVERABLES_ID)!;
    const dbWithJson: RecordDatabaseDetail = {
      ...baseDb,
      columns: [
        ...baseDb.columns,
        {
          id: "col-json-meta",
          companyId: "co-1",
          databaseId: DB_DELIVERABLES_ID,
          key: "metadata",
          name: "Metadata",
          description: null,
          kind: "json",
          config: {},
          relationTargetDatabaseId: null,
          pairedColumnId: null,
          isCanonicalEdgeOwner: false,
          position: 10,
          required: false,
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          id: "col-json-cleared",
          companyId: "co-1",
          databaseId: DB_DELIVERABLES_ID,
          key: "cleared_json",
          name: "Cleared JSON",
          description: null,
          kind: "json",
          config: {},
          relationTargetDatabaseId: null,
          pairedColumnId: null,
          isCanonicalEdgeOwner: false,
          position: 11,
          required: false,
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    };
    const rec = makeRecord({
      id: "rec-json-1",
      title: "JSON Diff Record",
      databaseId: DB_DELIVERABLES_ID,
      properties: {
        metadata: { retries: 3, targets: ["web", "ios"] },
        cleared_json: null,
      },
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-json-1",
          action: "record.updated",
          entityId: rec.id,
          details: {
            databaseId: DB_DELIVERABLES_ID,
            propertyKeys: ["metadata", "cleared_json"],
          },
        }),
      ],
      new Map([[rec.id, rec]]),
      new Map([[DB_DELIVERABLES_ID, dbWithJson]]),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("updated");
    if (items[0]?.presentation.variant === "updated") {
      expect(items[0].presentation.diffs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: "metadata", after: expect.objectContaining({ text: "Updated" }) }),
          expect.objectContaining({ key: "cleared_json", after: expect.objectContaining({ text: "Cleared" }) }),
        ]),
      );
    }
  });

  it("renders an updated card with relation diff for record.relations_unlinked", () => {
    const baseDb = dbs.get(DB_DELIVERABLES_ID)!;
    const dbWithRelation: RecordDatabaseDetail = {
      ...baseDb,
      columns: [
        ...baseDb.columns,
        {
          id: "col-rel-campaign",
          companyId: "co-1",
          databaseId: DB_DELIVERABLES_ID,
          key: "campaign",
          name: "Campaign",
          description: null,
          kind: "relation",
          required: false,
          position: 3,
          config: {},
          relationTargetDatabaseId: DB_CAMPAIGNS_ID,
          pairedColumnId: null,
          isCanonicalEdgeOwner: true,
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    };
    const rec = makeRecord({
      id: "rec-unlinked-1",
      title: "Unlinked Deliverable",
      databaseId: DB_DELIVERABLES_ID,
      relationsByColumnId: { "col-rel-campaign": [] },
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-unlink-1",
          action: "record.relations_unlinked",
          entityId: rec.id,
          details: {
            databaseId: DB_DELIVERABLES_ID,
            databasePath: "marketing/deliverables",
            column: "campaign",
            targetCount: 1,
          },
        }),
      ],
      new Map([[rec.id, rec]]),
      new Map([[DB_DELIVERABLES_ID, dbWithRelation]]),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("updated");
    if (items[0]?.presentation.variant === "updated") {
      expect(items[0].presentation.diffs).toEqual([
        {
          key: "campaign",
          label: "Campaign",
          kind: "relation",
          after: { text: "Cleared" },
        },
      ]);
    }
  });

  it("resolves multi_select option IDs to labels in both update diffs and table rows", () => {
    const baseDb = dbs.get(DB_DELIVERABLES_ID)!;
    const dbWithMultiSelect: RecordDatabaseDetail = {
      ...baseDb,
      columns: [
        ...baseDb.columns,
        {
          id: "col-channels",
          companyId: "co-1",
          databaseId: DB_DELIVERABLES_ID,
          key: "channels",
          name: "Channels",
          description: null,
          kind: "multi_select",
          required: false,
          position: 4,
          config: {
            options: [
              { id: "opt-x", key: "x", label: "X / Twitter" },
              { id: "opt-li", key: "linkedin", label: "LinkedIn" },
            ],
          },
          relationTargetDatabaseId: null,
          pairedColumnId: null,
          isCanonicalEdgeOwner: false,
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    };
    const rec1 = makeRecord({
      id: "rec-ms-1",
      title: "Launch Post",
      databaseId: DB_DELIVERABLES_ID,
      properties: { channels: ["opt-x", "opt-li"] },
    });
    const rec2 = makeRecord({
      id: "rec-ms-2",
      title: "Follow-up Post",
      databaseId: DB_DELIVERABLES_ID,
      properties: { channels: ["opt-li"] },
    });

    // Update diff
    const updatedItems = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-ms-update",
          action: "record.updated",
          entityId: rec1.id,
          details: { databaseId: DB_DELIVERABLES_ID, propertyKeys: ["channels"] },
        }),
      ],
      new Map([[rec1.id, rec1]]),
      new Map([[DB_DELIVERABLES_ID, dbWithMultiSelect]]),
    );
    expect(updatedItems).toHaveLength(1);
    expect(updatedItems[0]?.presentation.variant).toBe("updated");
    if (updatedItems[0]?.presentation.variant === "updated") {
      expect(updatedItems[0].presentation.diffs).toEqual([
        {
          key: "channels",
          label: "Channels",
          kind: "multi_select",
          after: { text: "X / Twitter, LinkedIn", mono: false },
        },
      ]);
    }

    // Batch table
    const tableItems = buildRecordActivityItems(
      [
        makeEvent({ id: "evt-ms-1", entityId: rec1.id, details: { databaseId: DB_DELIVERABLES_ID } }),
        makeEvent({ id: "evt-ms-2", entityId: rec2.id, details: { databaseId: DB_DELIVERABLES_ID } }),
      ],
      new Map([
        [rec1.id, rec1],
        [rec2.id, rec2],
      ]),
      new Map([[DB_DELIVERABLES_ID, dbWithMultiSelect]]),
    );
    expect(tableItems).toHaveLength(1);
    expect(tableItems[0]?.presentation.variant).toBe("table");
    if (tableItems[0]?.presentation.variant === "table") {
      expect(tableItems[0].presentation.rows[0]?.cells.channels?.text).toBe("X / Twitter, LinkedIn");
      expect(tableItems[0].presentation.rows[1]?.cells.channels?.text).toBe("LinkedIn");
    }
  });

  it("formats unresolved multi_select option IDs consistently across summary, table, and diffs", () => {
    const baseDb = dbs.get(DB_DELIVERABLES_ID)!;
    const dbWithMultiSelect: RecordDatabaseDetail = {
      ...baseDb,
      columns: [
        ...baseDb.columns,
        {
          id: "col-channels",
          companyId: "co-1",
          databaseId: DB_DELIVERABLES_ID,
          key: "channels",
          name: "Channels",
          description: null,
          kind: "multi_select",
          required: false,
          position: 4,
          config: {
            options: [{ id: "opt-x", key: "x", label: "X / Twitter" }],
          },
          relationTargetDatabaseId: null,
          pairedColumnId: null,
          isCanonicalEdgeOwner: false,
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    };
    const rec1 = makeRecord({
      id: "rec-ms-unresolved-1",
      title: "Mixed Option Post",
      databaseId: DB_DELIVERABLES_ID,
      properties: { channels: ["opt-x", "opt-legacy"] },
    });
    const rec2 = makeRecord({
      id: "rec-ms-unresolved-2",
      title: "Legacy Option Post",
      databaseId: DB_DELIVERABLES_ID,
      properties: { channels: ["opt-legacy"] },
    });

    const singleItems = buildRecordActivityItems(
      [makeEvent({ id: "evt-ms-u1", entityId: rec1.id, details: { databaseId: DB_DELIVERABLES_ID } })],
      new Map([[rec1.id, rec1]]),
      new Map([[DB_DELIVERABLES_ID, dbWithMultiSelect]]),
    );
    expect(singleItems[0]?.presentation.variant).toBe("single");
    if (singleItems[0]?.presentation.variant === "single") {
      const prop = singleItems[0].presentation.record.properties.find((p) => p.key === "channels");
      expect(prop?.value).toBe("X / Twitter, opt-legacy");
    }

    const updatedItems = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-ms-u2",
          action: "record.updated",
          entityId: rec1.id,
          details: { databaseId: DB_DELIVERABLES_ID, propertyKeys: ["channels"] },
        }),
      ],
      new Map([[rec1.id, rec1]]),
      new Map([[DB_DELIVERABLES_ID, dbWithMultiSelect]]),
    );
    expect(updatedItems).toHaveLength(1);
    expect(updatedItems[0]?.presentation.variant).toBe("updated");
    if (updatedItems[0]?.presentation.variant === "updated") {
      expect(updatedItems[0].presentation.diffs[0]?.after?.text).toBe("X / Twitter, opt-legacy");
    }

    const tableItems = buildRecordActivityItems(
      [
        makeEvent({ id: "evt-ms-t1", entityId: rec1.id, details: { databaseId: DB_DELIVERABLES_ID } }),
        makeEvent({ id: "evt-ms-t2", entityId: rec2.id, details: { databaseId: DB_DELIVERABLES_ID } }),
      ],
      new Map([
        [rec1.id, rec1],
        [rec2.id, rec2],
      ]),
      new Map([[DB_DELIVERABLES_ID, dbWithMultiSelect]]),
    );
    expect(tableItems).toHaveLength(1);
    expect(tableItems[0]?.presentation.variant).toBe("table");
    if (tableItems[0]?.presentation.variant === "table") {
      expect(tableItems[0].presentation.rows[0]?.cells.channels?.text).toBe("X / Twitter, opt-legacy");
      expect(tableItems[0].presentation.rows[1]?.cells.channels?.text).toBe("opt-legacy");
    }
  });

  it("emits a companion restricted notice alongside readable records in a mixed readable + restricted burst", () => {
    const visibleRec = makeRecord({
      id: "rec-open-1",
      title: "Public Launch Post",
      databaseId: DB_DELIVERABLES_ID,
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-open-1",
          entityId: visibleRec.id,
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
        makeEvent({
          id: "evt-secret-1",
          entityId: "rec-secret-1",
          createdAt: new Date("2026-12-16T01:00:05.000Z"),
          details: { databaseId: "db-secret", databasePath: "finance/budgets", redacted: true },
        }),
      ],
      new Map([[visibleRec.id, visibleRec]]),
      dbs,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("single");
    expect(items[0]?.supplementaryNotices).toEqual([
      expect.objectContaining({
        variant: "redacted",
        notice: expect.objectContaining({
          kind: "redacted",
          databasePath: "Restricted database",
          message: "Restricted record",
        }),
      }),
    ]);
    expect(JSON.stringify(items)).not.toContain("finance/budgets");
  });

  it("preserves both omitted limited-preview records and failed Retry state in a mixed failed + omitted burst", () => {
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-omitted-1",
          entityId: "rec-omitted-1",
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
        makeEvent({
          id: "evt-failed-1",
          entityId: "rec-failed-1",
          createdAt: new Date("2026-12-16T01:00:05.000Z"),
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
      ],
      new Map(),
      dbs,
      new Set(),
      new Set(),
      {
        failedRecordErrors: new Map([["rec-failed-1", "Gateway timeout"]]),
        omittedRecordIds: new Set(["rec-omitted-1"]),
      },
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("bulk");
    if (items[0]?.presentation.variant === "bulk") {
      expect(items[0].presentation.groups).toHaveLength(1);
      expect(items[0].presentation.groups[0]?.totalCount).toBe(1);
      expect(items[0].presentation.groups[0]?.rows).toHaveLength(0);
    }
    expect(items[0]?.supplementaryNotices).toEqual([
      expect.objectContaining({
        variant: "error",
        recordIds: ["rec-failed-1"],
        notice: expect.objectContaining({
          kind: "error",
          detail: "Gateway timeout",
        }),
      }),
    ]);
  });

  it("preserves readable records alongside an error Retry notice in a mixed hydrated + failed burst", () => {
    const visibleRec = makeRecord({
      id: "rec-ok-1",
      title: "Loaded Deliverable",
      databaseId: DB_DELIVERABLES_ID,
    });
    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-ok-1",
          entityId: visibleRec.id,
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
        makeEvent({
          id: "evt-err-1",
          entityId: "rec-err-1",
          createdAt: new Date("2026-12-16T01:00:05.000Z"),
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
      ],
      new Map([[visibleRec.id, visibleRec]]),
      dbs,
      new Set(),
      new Set(),
      {
        failedRecordErrors: new Map([["rec-err-1", "Temporary 503 error"]]),
      },
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("single");
    if (items[0]?.presentation.variant === "single") {
      expect(items[0].presentation.record.id).toBe("rec-ok-1");
    }
    expect(items[0]?.supplementaryNotices).toEqual([
      expect.objectContaining({
        variant: "error",
        recordIds: ["rec-err-1"],
        notice: expect.objectContaining({
          kind: "error",
          detail: "Temporary 503 error",
        }),
      }),
    ]);
  });

  it("excludes archived record IDs from tableHref in mixed single-DB bursts", () => {
    const activeId = "11111111-1111-4111-8111-111111111111";
    const archivedInRunId = "22222222-2222-4222-8222-222222222222";
    const archivedLaterId = "33333333-3333-4333-8333-333333333333";

    const activeRec = makeRecord({
      id: activeId,
      title: "Active Deliverable",
      databaseId: DB_DELIVERABLES_ID,
    });
    const archivedInRunRec = makeRecord({
      id: archivedInRunId,
      title: "Archived In Run",
      databaseId: DB_DELIVERABLES_ID,
      archivedAt: "2026-12-16T01:00:02.000Z",
    });
    const archivedLaterRec = makeRecord({
      id: archivedLaterId,
      title: "Archived Later",
      databaseId: DB_DELIVERABLES_ID,
      archivedAt: "2026-12-16T02:00:00.000Z",
    });

    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-active",
          action: "record.updated",
          entityId: activeId,
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
        makeEvent({
          id: "evt-arch-run",
          action: "record.updated",
          entityId: archivedInRunId,
          createdAt: new Date("2026-12-16T01:00:02.000Z"),
          details: {
            databaseId: DB_DELIVERABLES_ID,
            databasePath: "marketing/deliverables",
            archived: true,
          },
        }),
        makeEvent({
          id: "evt-arch-later",
          action: "record.updated",
          entityId: archivedLaterId,
          createdAt: new Date("2026-12-16T01:00:03.000Z"),
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
      ],
      new Map([
        [activeId, activeRec],
        [archivedInRunId, archivedInRunRec],
        [archivedLaterId, archivedLaterRec],
      ]),
      dbs,
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("table");
    if (items[0]?.presentation.variant === "table") {
      expect(items[0].presentation.tableHref).toBe(
        `/databases/marketing/deliverables?ids=${encodeURIComponent(activeId)}&filterOverride=1`,
      );
    }
  });

  it("excludes archived IDs from mixed bulk groups and uses unfiltered database href for archive-only groups", () => {
    const activeDelivId = "11111111-1111-4111-8111-111111111111";
    const archivedDelivId = "22222222-2222-4222-8222-222222222222";
    const archivedCampaignId = "33333333-3333-4333-8333-333333333333";

    const activeDeliv = makeRecord({
      id: activeDelivId,
      title: "Active Deliverable",
      databaseId: DB_DELIVERABLES_ID,
    });
    const archivedDeliv = makeRecord({
      id: archivedDelivId,
      title: "Archived Deliverable",
      databaseId: DB_DELIVERABLES_ID,
      archivedAt: "2026-12-16T01:00:02.000Z",
    });
    const archivedCampaign = makeRecord({
      id: archivedCampaignId,
      title: "Archived Campaign",
      databaseId: DB_CAMPAIGNS_ID,
      databasePath: "marketing/campaigns",
      archivedAt: "2026-12-16T01:00:03.000Z",
    });

    const items = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-b1",
          action: "record.updated",
          entityId: activeDelivId,
          details: { databaseId: DB_DELIVERABLES_ID, databasePath: "marketing/deliverables" },
        }),
        makeEvent({
          id: "evt-b2",
          action: "record.updated",
          entityId: archivedDelivId,
          createdAt: new Date("2026-12-16T01:00:02.000Z"),
          details: {
            databaseId: DB_DELIVERABLES_ID,
            databasePath: "marketing/deliverables",
            archived: true,
          },
        }),
        makeEvent({
          id: "evt-b3",
          action: "record.updated",
          entityId: archivedCampaignId,
          createdAt: new Date("2026-12-16T01:00:03.000Z"),
          details: {
            databaseId: DB_CAMPAIGNS_ID,
            databasePath: "marketing/campaigns",
            archived: true,
          },
        }),
      ],
      new Map([
        [activeDelivId, activeDeliv],
        [archivedDelivId, archivedDeliv],
        [archivedCampaignId, archivedCampaign],
      ]),
      dbs,
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.presentation.variant).toBe("bulk");
    if (items[0]?.presentation.variant === "bulk") {
      const delivGroup = items[0].presentation.groups.find((g) => g.id === DB_DELIVERABLES_ID);
      const campaignGroup = items[0].presentation.groups.find((g) => g.id === DB_CAMPAIGNS_ID);
      expect(delivGroup?.tableHref).toBe(
        `/databases/marketing/deliverables?ids=${encodeURIComponent(activeDelivId)}&filterOverride=1`,
      );
      expect(campaignGroup?.tableHref).toBe("/databases/marketing/campaigns");
    }
  });

  it("extracts image, video, and thumbnail previews into single, updated, table, and bulk items", () => {
    const assetsDb = makeDatabase({
      id: "db-assets",
      path: "marketing/assets",
      name: "Assets",
      columns: [
        ...makeDatabase({ id: "db-assets", path: "marketing/assets", name: "Assets" }).columns,
        {
          id: "col-thumb",
          databaseId: "db-assets",
          companyId: COMPANY_ID,
          key: "thumbnail",
          name: "Thumbnail",
          description: null,
          kind: "files",
          required: false,
          position: 2,
          relationTargetDatabaseId: null,
          pairedColumnId: null,
          isCanonicalEdgeOwner: false,
          config: {},
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          id: "col-media",
          databaseId: "db-assets",
          companyId: COMPANY_ID,
          key: "media",
          name: "Media",
          description: null,
          kind: "files",
          required: false,
          position: 3,
          relationTargetDatabaseId: null,
          pairedColumnId: null,
          isCanonicalEdgeOwner: false,
          config: {},
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          id: "col-thumb-url",
          databaseId: "db-assets",
          companyId: COMPANY_ID,
          key: "thumbnail_url",
          name: "Thumbnail URL",
          description: null,
          kind: "url",
          required: false,
          position: 4,
          relationTargetDatabaseId: null,
          pairedColumnId: null,
          isCanonicalEdgeOwner: false,
          config: {},
          archivedAt: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
    });
    const dbs = new Map<string, RecordDatabaseDetail>([["db-assets", assetsDb]]);

    const imgRecord = makeRecord({
      id: "rec-img",
      title: "Docs Graphic",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      attachmentsByColumnId: {
        "col-media": [
          {
            id: "att-1",
            assetId: "asset-img-1",
            columnId: "col-media",
            filename: "docs-hero.png",
            contentType: "image/png",
            byteSize: 42_000,
            mediaKind: "image",
            contentPath: "/api/assets/asset-img-1/content",
            createdAt: "2026-12-16T01:00:00.000Z",
          },
        ],
      },
    });

    const videoWithThumbRecord = makeRecord({
      id: "rec-video",
      title: "Launch Reel",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      attachmentsByColumnId: {
        "col-thumb": [
          {
            id: "att-thumb",
            assetId: "asset-thumb-1",
            columnId: "col-thumb",
            filename: "reel-poster.png",
            contentType: "image/png",
            byteSize: 18_000,
            mediaKind: "image",
            contentPath: "/api/assets/asset-thumb-1/content",
            createdAt: "2026-12-16T01:00:00.000Z",
          },
        ],
        "col-media": [
          {
            id: "att-vid",
            assetId: "asset-vid-1",
            columnId: "col-media",
            filename: "launch-reel.mp4",
            contentType: "video/mp4",
            byteSize: 2_400_000,
            mediaKind: "video",
            contentPath: "/api/assets/asset-vid-1/content",
            createdAt: "2026-12-16T01:00:00.000Z",
          },
        ],
      },
    });

    const pageVideoRecord = makeRecord({
      id: "rec-page-video",
      title: "Page Attachment Clip",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      attachments: [
        {
          id: "att-page-vid",
          assetId: "asset-page-vid-1",
          columnId: null,
          filename: "clip.webm",
          contentType: "video/webm",
          byteSize: 900_000,
          mediaKind: "video",
          contentPath: "/api/assets/asset-page-vid-1/content",
          createdAt: "2026-12-16T01:00:00.000Z",
        },
      ],
    });

    const urlThumbRecord = makeRecord({
      id: "rec-url-thumb",
      title: "External Thumbnail",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      properties: { status: "ready", thumbnail_url: "https://cdn.example.com/thumb.webp" },
      rawValues: { "col-status": "ready", "col-thumb-url": "https://cdn.example.com/thumb.webp" },
    });

    const unsafeUrlRecord = makeRecord({
      id: "rec-unsafe",
      title: "Unsafe URL Record",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      properties: { status: "ready", thumbnail_url: "javascript:alert(1)" },
      rawValues: { "col-status": "ready", "col-thumb-url": "javascript:alert(1)" },
      attachmentsByColumnId: {
        "col-media": [
          {
            id: "att-pdf",
            assetId: "asset-pdf-1",
            columnId: "col-media",
            filename: "brief.pdf",
            contentType: "application/pdf",
            byteSize: 12_000,
            mediaKind: "document",
            contentPath: "/api/assets/asset-pdf-1/content",
            createdAt: "2026-12-16T01:00:00.000Z",
          },
        ],
      },
    });

    const bodyImageRecord = makeRecord({
      id: "rec-body-img",
      title: "Body Local Image",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      body: "Here is the graphic:\n![Hero graphic](/api/assets/asset-body-1/content)",
    });

    // Single record spotlight gets image media
    const singleItems = buildRecordActivityItems(
      [
        makeEvent({
          id: "evt-single-img",
          action: "record.created",
          entityId: "rec-img",
          details: { databaseId: "db-assets", databasePath: "marketing/assets" },
        }),
      ],
      new Map([["rec-img", imgRecord]]),
      dbs,
    );
    expect(singleItems[0]?.presentation.variant).toBe("single");
    if (singleItems[0]?.presentation.variant === "single") {
      expect(singleItems[0].presentation.record.media).toMatchObject({
        kind: "image",
        url: "/api/assets/asset-img-1/content",
        label: "docs-hero.png",
      });
    }

    // Table presentation carries all row media variants and omits non-media / unsafe URLs
    const tableItems = buildRecordActivityItems(
      [
        makeEvent({ id: "evt-t1", action: "record.updated", entityId: "rec-img", details: { databaseId: "db-assets" } }),
        makeEvent({ id: "evt-t2", action: "record.updated", entityId: "rec-video", details: { databaseId: "db-assets" } }),
        makeEvent({ id: "evt-t3", action: "record.updated", entityId: "rec-page-video", details: { databaseId: "db-assets" } }),
        makeEvent({ id: "evt-t4", action: "record.updated", entityId: "rec-url-thumb", details: { databaseId: "db-assets" } }),
        makeEvent({ id: "evt-t5", action: "record.updated", entityId: "rec-unsafe", details: { databaseId: "db-assets" } }),
        makeEvent({ id: "evt-t6", action: "record.updated", entityId: "rec-body-img", details: { databaseId: "db-assets" } }),
      ],
      new Map([
        ["rec-img", imgRecord],
        ["rec-video", videoWithThumbRecord],
        ["rec-page-video", pageVideoRecord],
        ["rec-url-thumb", urlThumbRecord],
        ["rec-unsafe", unsafeUrlRecord],
        ["rec-body-img", bodyImageRecord],
      ]),
      dbs,
    );

    expect(tableItems[0]?.presentation.variant).toBe("table");
    if (tableItems[0]?.presentation.variant === "table") {
      const byId = new Map(tableItems[0].presentation.rows.map((r) => [r.id, r]));
      expect(byId.get("rec-img")?.media).toMatchObject({
        kind: "image",
        url: "/api/assets/asset-img-1/content",
      });
      expect(byId.get("rec-video")?.media).toMatchObject({
        kind: "video",
        url: "/api/assets/asset-vid-1/content",
        posterUrl: "/api/assets/asset-thumb-1/content",
        label: "launch-reel.mp4",
      });
      expect(byId.get("rec-video")?.media?.attachments?.[0]?.assetId).toBe("asset-vid-1");
      expect(byId.get("rec-page-video")?.media).toMatchObject({
        kind: "video",
        url: "/api/assets/asset-page-vid-1/content",
        label: "clip.webm",
      });
      expect(byId.get("rec-page-video")?.media?.posterUrl).toBeUndefined();
      expect(byId.get("rec-url-thumb")?.media).toMatchObject({
        kind: "image",
        url: "https://cdn.example.com/thumb.webp",
      });
      expect(byId.get("rec-unsafe")?.media).toBeUndefined();
      expect(byId.get("rec-body-img")?.media).toMatchObject({
        kind: "image",
        url: "/api/assets/asset-body-1/content",
        label: "Hero graphic",
      });
    }
  });

  it("parses Markdown image nodes accurately while ignoring code blocks and supporting titles and references", () => {
    const assetsDb = makeDatabase({
      id: "db-assets",
      path: "marketing/assets",
      name: "Assets",
    });
    const dbs = new Map<string, RecordDatabaseDetail>([["db-assets", assetsDb]]);

    const codeOnlyRecord = makeRecord({
      id: "rec-code-only",
      title: "Code Example Only",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      body: [
        "Use `![inline](/api/assets/asset-inline-code/content)` or:",
        "```md",
        "![fenced](/api/assets/asset-fenced-code/content)",
        "```",
      ].join("\n"),
    });

    const titledImageRecord = makeRecord({
      id: "rec-titled-img",
      title: "Titled Image",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      body: 'See ![Launch Hero](/api/assets/asset-titled-1/content "Launch Hero Title").',
    });

    const refImageRecord = makeRecord({
      id: "rec-ref-img",
      title: "Reference Image",
      databaseId: "db-assets",
      databasePath: "marketing/assets",
      body: "See ![Ref Banner][banner-ref]\n\n[banner-ref]: /api/assets/asset-ref-1/content",
    });

    const items = buildRecordActivityItems(
      [
        makeEvent({ id: "evt-m1", action: "record.updated", entityId: "rec-code-only", details: { databaseId: "db-assets" } }),
        makeEvent({ id: "evt-m2", action: "record.updated", entityId: "rec-titled-img", details: { databaseId: "db-assets" } }),
        makeEvent({ id: "evt-m3", action: "record.updated", entityId: "rec-ref-img", details: { databaseId: "db-assets" } }),
      ],
      new Map([
        ["rec-code-only", codeOnlyRecord],
        ["rec-titled-img", titledImageRecord],
        ["rec-ref-img", refImageRecord],
      ]),
      dbs,
    );

    expect(items[0]?.presentation.variant).toBe("table");
    if (items[0]?.presentation.variant === "table") {
      const byId = new Map(items[0].presentation.rows.map((r) => [r.id, r]));
      expect(byId.get("rec-code-only")?.media).toBeUndefined();
      expect(byId.get("rec-titled-img")?.media).toMatchObject({
        kind: "image",
        url: "/api/assets/asset-titled-1/content",
        label: "Launch Hero",
      });
      expect(byId.get("rec-ref-img")?.media).toMatchObject({
        kind: "image",
        url: "/api/assets/asset-ref-1/content",
        label: "Ref Banner",
      });
    }
  });
});

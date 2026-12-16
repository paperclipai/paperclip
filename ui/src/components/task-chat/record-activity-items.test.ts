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

  it("renders a redacted edge notice when record access is denied", () => {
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
      expect(items[0].presentation.notice.databasePath).toBe("finance/budgets");
    }
  });
});

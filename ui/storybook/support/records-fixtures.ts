import {
  classifyRecordAttachmentMediaKind,
  computeRecordNaturalKeyHash,
  deriveRecordDatabaseFolders,
  deriveRecordDatabaseJsonSchema,
  instanceExperimentalSettingsSchema,
  instanceGeneralSettingsSchema,
  matchesRecordDatabasePrefix,
  mergeNormalizedRecordValues,
  normalizeRecordPropertiesInput,
  projectRecordPropertiesOutput,
  slugifyRecordColumnKey,
  type CompanyRecord,
  type CompanyRecordDetail,
  type CreateCompanyRecordDto,
  type CreateRecordColumnDto,
  type CreateRecordDatabaseDto,
  type CreateRecordViewDto,
  type IssueStatus,
  type PutRecordDatabasePermissionsDto,
  type QueryCompanyRecordsDto,
  type RecordColumn,
  type RecordColumnConfig,
  type RecordDatabase,
  type RecordDatabaseDetail,
  type RecordDatabasePermission,
  type RecordDocumentSummary,
  type RecordFilterClause,
  type RecordHydratedAttachment,
  type RecordHydratedRelationItem,
  type RecordIssueLinkRelationship,
  type RecordLinkedIssueSummary,
  type RecordOptionTone,
  type RecordPermissionAction,
  type RecordPermissionPrincipalType,
  type RecordSelectOption,
  type RecordSortClause,
  type RecordStatusGroup,
  type RecordStatusOption,
  type RecordView,
  type RecordViewSettings,
  type UpdateCompanyRecordDto,
  type UpdateRecordColumnDto,
  type UpdateRecordDatabaseDto,
  type UpsertCompanyRecordDto,
} from "@paperclipai/shared";
import { createElement } from "react";
import { Route, Routes } from "@/lib/router";
import {
  RecordDatabases,
  RecordDetail,
  RecordPathRoute,
} from "@/pages/RecordDatabases";
import { storybookAgents, storybookCompanies } from "../fixtures/paperclipData";
import {
  prepareFixtureApi,
  type FixtureRoute,
  type FixtureState,
} from "./capability-gaps/api";

export interface SeededRecordAssetMeta {
  assetId: string;
  filename: string;
  contentType: string;
  byteSize: number;
  contentPath: string;
  createdAt: string;
}

const NIGHT_PILLS_VIDEO_URL = new URL(
  "../fixtures/artifact-media/night-pills.mp4",
  import.meta.url,
).href;
const TICKET_BOARD_VIDEO_URL = new URL(
  "../fixtures/artifact-media/ticket-board.mp4",
  import.meta.url,
).href;
const PAPER_TRAIL_VIDEO_URL = new URL(
  "../fixtures/artifact-media/paper-trail.mp4",
  import.meta.url,
).href;

export const SEEDED_ASSET_IDS = {
  autonomousHeroImage: "11111111-1111-4111-8111-111111111101",
  autonomousWalkthroughVideo: "11111111-1111-4111-8111-111111111102",
  autonomousSpecPdf: "11111111-1111-4111-8111-111111111103",
  recordsVsIssuesCoverImage: "11111111-1111-4111-8111-111111111104",
  costControlsDemoVideo: "11111111-1111-4111-8111-111111111105",
  costControlsCsv: "11111111-1111-4111-8111-111111111106",
  mayaResumePdf: "11111111-1111-4111-8111-111111111107",
  inlineNoteHandoffVideo: "11111111-1111-4111-8111-111111111108",
  inlineNoteChecklistPdf: "11111111-1111-4111-8111-111111111109",
  inlineNoteArchitectureImage: "11111111-1111-4111-8111-111111111110",
} as const;

export const DEFAULT_SEEDED_RECORD_ASSETS: ReadonlyArray<SeededRecordAssetMeta> = [
  {
    assetId: SEEDED_ASSET_IDS.autonomousHeroImage,
    filename: "autonomous-control-plane.jpg",
    contentType: "image/jpeg",
    byteSize: 284 * 1024,
    contentPath: "/project-skills-evidence/sources-desktop.jpg",
    createdAt: "2026-12-09T14:10:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.autonomousWalkthroughVideo,
    filename: "control-plane-walkthrough.mp4",
    contentType: "video/mp4",
    byteSize: 1840 * 1024,
    contentPath: NIGHT_PILLS_VIDEO_URL,
    createdAt: "2026-12-09T15:20:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.autonomousSpecPdf,
    filename: "governance-spec-v2.pdf",
    contentType: "application/pdf",
    byteSize: 412 * 1024,
    contentPath: "/project-skills-evidence/versions.json",
    createdAt: "2026-12-10T10:00:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.recordsVsIssuesCoverImage,
    filename: "single-edge-relations.jpg",
    contentType: "image/jpeg",
    byteSize: 196 * 1024,
    contentPath: "/project-skills-evidence/routine-execution-reviewed.jpg",
    createdAt: "2026-12-08T11:15:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.costControlsDemoVideo,
    filename: "budget-hard-stop-demo.mp4",
    contentType: "video/mp4",
    byteSize: 2420 * 1024,
    contentPath: TICKET_BOARD_VIDEO_URL,
    createdAt: "2026-11-29T16:40:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.costControlsCsv,
    filename: "q4-token-attribution.csv",
    contentType: "text/csv",
    byteSize: 68 * 1024,
    contentPath: "/project-skills-evidence/execution-v2-marker.txt",
    createdAt: "2026-11-30T09:15:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.mayaResumePdf,
    filename: "maya-lin-systems-cv.pdf",
    contentType: "application/pdf",
    byteSize: 340 * 1024,
    contentPath: "/project-skills-evidence/versions.json",
    createdAt: "2026-12-03T09:05:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.inlineNoteArchitectureImage,
    filename: "control-plane-overview.png",
    contentType: "image/png",
    byteSize: 228 * 1024,
    contentPath: "/project-skills-evidence/automatic-attachment.png",
    createdAt: "2026-12-10T16:00:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.inlineNoteHandoffVideo,
    filename: "agent-handoff-demo.mp4",
    contentType: "video/mp4",
    byteSize: 1460 * 1024,
    contentPath: PAPER_TRAIL_VIDEO_URL,
    createdAt: "2026-12-10T16:05:00.000Z",
  },
  {
    assetId: SEEDED_ASSET_IDS.inlineNoteChecklistPdf,
    filename: "editorial-review-checklist.pdf",
    contentType: "application/pdf",
    byteSize: 128 * 1024,
    contentPath: "/project-skills-evidence/versions.json",
    createdAt: "2026-12-10T16:10:00.000Z",
  },
];

export const INLINE_MEDIA_MARKDOWN_SECTION = `
## 4. Visual walkthrough & review packet

![Control plane overview](/project-skills-evidence/automatic-attachment.png)

Watch the recorded multi-agent handoff reel and verify the editorial checklist below before publishing.
`;

export function toHydratedAttachment(
  meta: SeededRecordAssetMeta,
  columnId: string | null,
  bindingId?: string,
): RecordHydratedAttachment {
  return {
    id: bindingId ?? `att-${meta.assetId}`,
    assetId: meta.assetId,
    columnId,
    filename: meta.filename,
    contentType: meta.contentType,
    byteSize: meta.byteSize,
    mediaKind: classifyRecordAttachmentMediaKind(meta.contentType),
    contentPath: meta.contentPath,
    createdAt: meta.createdAt,
  };
}

export function createUploadedFixtureAssetMeta(params: {
  assetId: string;
  file: File;
  forInlineMarkdown: boolean;
  timestamp: string;
}): SeededRecordAssetMeta {
  const { assetId, file, forInlineMarkdown, timestamp } = params;
  const contentType = file.type || "application/octet-stream";
  const mediaKind = classifyRecordAttachmentMediaKind(contentType);

  let contentPath: string;
  if (forInlineMarkdown && mediaKind === "image") {
    contentPath = "/project-skills-evidence/automatic-attachment.png";
  } else if (mediaKind === "video") {
    contentPath = NIGHT_PILLS_VIDEO_URL;
  } else if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    contentPath = URL.createObjectURL(file);
  } else {
    contentPath = `/api/assets/${assetId}/content`;
  }

  return {
    assetId,
    filename: file.name || "uploaded-file",
    contentType,
    byteSize: file.size || 1024,
    contentPath,
    createdAt: timestamp,
  };
}

export const RECORDS_STORYBOOK_COMPANY_ID = "company-storybook";
const BASE_TIMESTAMP = "2026-12-10T16:30:00.000Z";

export const AUTONOMOUS_COMPANY_POST_RECORD_ID = "rec-post-autonomous-company";
export const RECORDS_VS_ISSUES_POST_RECORD_ID = "rec-post-records-vs-issues";
export const SEARCH_QUERY_ORCHESTRATION_RECORD_ID = "rec-query-orchestration";
export const GOOGLE_ANTIGRAVITY_CAMPAIGN_RECORD_ID = "rec-campaign-google-antigravity";

export interface RecordsFixtureSeedOptions {
  state?: FixtureState;
  emptyDatabases?: boolean;
  emptyRecordsForPaths?: string[];
  /** Override which view starts as `isDefault` on a given database path. */
  defaultViewByDatabase?: Record<string, "table" | "board" | "filtered">;
  /** Optional initial view settings override for the Blog Posts Board view. */
  boardViewSettings?: RecordViewSettings;
  /** Optional initial visible column IDs override for the Blog Posts Board view. */
  boardVisibleColumnIds?: string[] | null;
  /** Force `409` generation conflict on record PATCH/PUT mutations. */
  simulateGenerationConflict?: boolean;
  /** Seed specific database paths as private (`restricted`) with optional initial grants. */
  privateDatabasePaths?: Record<
    string,
    {
      grants?: Array<{
        principalType: RecordPermissionPrincipalType;
        principalId: string;
        level?: "view" | "edit" | "manage";
      }>;
    }
  >;
  /** Simulate an owner/editor (`"owner"`) or a view-only shared teammate (`"view_only"`). */
  viewerRole?: "owner" | "view_only";
  /** Database paths that are private and unreadable by the simulated viewer (hidden from list, redacted in cross-database relations). */
  unreadableDatabasePaths?: string[];
  /** Seed inline Markdown image, playable video, and PDF attachments on the Autonomous Company blog post record. */
  seedInlineMediaOnAutonomousPost?: boolean;
  /** Seed Marketing Campaigns + Waves/Assets/Deliverables/Publications databases for multi-relation table previews. */
  seedMarketingCampaign?: boolean;
  /** Folder prefixes to mark as restricted (`accessMode: "restricted"`) in folder list responses. */
  privateFolderPrefixes?: string[];
  /** Additional lightweight databases to seed in the databases index (e.g. for multi-group table previews). */
  extraDatabases?: Array<
    Partial<RecordDatabase> & Pick<RecordDatabase, "id" | "path" | "name">
  >;
}

interface CanonicalRelationEdge {
  canonicalColumnId: string;
  fromRecordId: string;
  toRecordId: string;
}

interface StoredRecordRow {
  id: string;
  companyId: string;
  databaseId: string;
  title: string;
  rawValues: Record<string, unknown>;
  recordKey: string | null;
  document: RecordDocumentSummary | null;
  linkedIssues: RecordLinkedIssueSummary[];
  externalRef: CompanyRecord["externalRef"];
  generation: number;
  position: number;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  updatedByUserId: string | null;
  updatedByAgentId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StoredDatabaseEntry {
  database: RecordDatabase;
  columns: RecordColumn[];
  views: RecordView[];
  permissions: RecordDatabasePermission[];
}

function makeStatusOpt(
  id: string,
  key: string,
  label: string,
  group: RecordStatusGroup,
  tone: RecordOptionTone,
): RecordStatusOption {
  return { id, key, label, group, tone };
}

function makeSelectOpt(
  id: string,
  key: string,
  label: string,
  tone: RecordOptionTone,
): RecordSelectOption {
  return { id, key, label, tone };
}

function makeColumn(
  databaseId: string,
  position: number,
  partial: Pick<RecordColumn, "id" | "key" | "name" | "kind"> & {
    description?: string | null;
    config?: RecordColumnConfig;
    required?: boolean;
    relationTargetDatabaseId?: string | null;
    relationTargetDatabasePath?: string | null;
    relationTargetDatabaseName?: string | null;
    pairedColumnId?: string | null;
    pairedColumnKey?: string | null;
    isCanonicalEdgeOwner?: boolean;
  },
): RecordColumn {
  return {
    id: partial.id,
    companyId: RECORDS_STORYBOOK_COMPANY_ID,
    databaseId,
    key: partial.key,
    name: partial.name,
    description: partial.description ?? null,
    kind: partial.kind,
    config: partial.config ?? {},
    required: partial.required ?? false,
    position,
    relationTargetDatabaseId: partial.relationTargetDatabaseId ?? null,
    relationTargetDatabasePath: partial.relationTargetDatabasePath ?? null,
    relationTargetDatabaseName: partial.relationTargetDatabaseName ?? null,
    pairedColumnId: partial.pairedColumnId ?? null,
    pairedColumnKey: partial.pairedColumnKey ?? null,
    isCanonicalEdgeOwner: partial.isCanonicalEdgeOwner ?? false,
    archivedAt: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: BASE_TIMESTAMP,
  };
}

const AUTONOMOUS_COMPANY_MARKDOWN_BODY = `# How to run an autonomous software company

Modern agent teams fail when **durable company state** is trapped inside ephemeral task threads. Separating **Records** (persistent domain nouns) from **Tasks** (imperative execution units) gives both humans and agents a shared source of truth.

## 1. Model persistent nouns in Record Databases

- Store evergreen domain entities in lazy slash-path folders such as \`aeo/search-queries\`, \`aeo/competitors\`, and \`hiring/candidates\`.
- Configure natural keys so recurring research routines can run \`pc records upsert\` idempotently without creating duplicate rows.
- Use bidirectional relations to connect target search queries directly to editorial drafts and competitor benchmarks.

## 2. Bridge nouns to execution tasks

| Layer | Responsibility | Example |
| --- | --- | --- |
| **Record** | Durable state, properties, and revisioned prose | \`autonomous-company-guide\` (*Blog Posts*) |
| **Task** | Single-assignee work item with checkout & budget | \`PAP-142\` — Draft architecture breakdown |

## 3. Revisioned review checklist

1. Confirm target search queries have verified monthly volume and ranking baseline (\`PAP-142\`).
2. Capture dark-mode product screenshots and benchmark citations (\`PAP-145\`).
3. Publish final draft once board review moves status from **In Review** to **Published**.
`;

const RECORDS_VS_ISSUES_MARKDOWN_BODY = `# Record Databases vs Issue Trackers for AI Teams

Overloading \`issues\` with passive domain nouns collides with single-assignee checkout leases, watchdog timers, and dependency graphs whenever zero or multiple concurrent tasks operate on the same entity.

## Key takeaways

- **Immutable column IDs**: renaming a column or status option is an \`O(1)\` metadata edit that never rewrites existing rows.
- **Canonical single-edge relations**: linking a query to a blog post updates both databases atomically with zero double-write drift.
`;

const ZERO_DRIFT_COSTS_MARKDOWN_BODY = `# Zero-drift cost controls for autonomous engineering orgs

Hard-stop monthly budgets, per-run token attribution, and structured state keep multi-agent engineering organizations predictable at scale.
`;

const KNOWN_TASKS: Record<
  string,
  { issueId: string; identifier: string; title: string; status: IssueStatus; assigneeAgentId: string | null }
> = {
  "PAP-142": {
    issueId: "issue-pap-142",
    identifier: "PAP-142",
    title: "Draft architecture breakdown and governance checklist",
    status: "done",
    assigneeAgentId: "agent-codex",
  },
  "PAP-145": {
    issueId: "issue-pap-145",
    identifier: "PAP-145",
    title: "Verify benchmark citations and capture UI screenshots",
    status: "in_progress",
    assigneeAgentId: "agent-qa",
  },
  "PAP-148": {
    issueId: "issue-pap-148",
    identifier: "PAP-148",
    title: "Compare single-edge relation storage against dual-write schemas",
    status: "in_review",
    assigneeAgentId: "agent-codex",
  },
  "PAP-119": {
    issueId: "issue-pap-119",
    identifier: "PAP-119",
    title: "Publish Q4 autonomous cost governance benchmark",
    status: "done",
    assigneeAgentId: "agent-cto",
  },
  "PAP-156": {
    issueId: "issue-pap-156",
    identifier: "PAP-156",
    title: "Audit top SERP snippets for AI agent orchestration",
    status: "todo",
    assigneeAgentId: "agent-codex",
  },
};

function buildInitialStore(options: RecordsFixtureSeedOptions) {
  if (options.emptyDatabases) {
    return {
      databases: [] as StoredDatabaseEntry[],
      records: [] as StoredRecordRow[],
      edges: [] as CanonicalRelationEdge[],
    };
  }

  const dbSearchQueriesId = "db-aeo-search-queries";
  const dbCompetitorsId = "db-aeo-competitors";
  const dbBlogPostsId = "db-aeo-blog-posts";
  const dbBacklinksId = "db-aeo-research-backlinks";
  const dbCandidatesId = "db-hiring-candidates";

  // Search Queries columns
  const sqColumns: RecordColumn[] = [
    makeColumn(dbSearchQueriesId, 0, {
      id: "col-sq-status",
      key: "status",
      name: "Status",
      kind: "status",
      config: {
        defaultOptionId: "opt-sq-status-candidate",
        options: [
          makeStatusOpt("opt-sq-status-candidate", "candidate", "Candidate", "not_started", "neutral"),
          makeStatusOpt("opt-sq-status-tracking", "tracking", "Tracking", "active", "info"),
          makeStatusOpt("opt-sq-status-ranking", "ranking", "Top 10", "done", "success"),
          makeStatusOpt("opt-sq-status-paused", "paused", "Paused", "cancelled", "muted"),
        ],
      },
    }),
    makeColumn(dbSearchQueriesId, 1, {
      id: "col-sq-intent",
      key: "intent",
      name: "Intent",
      kind: "select",
      config: {
        options: [
          makeSelectOpt("opt-sq-intent-commercial", "commercial", "Commercial", "accent"),
          makeSelectOpt("opt-sq-intent-informational", "informational", "Informational", "info"),
          makeSelectOpt("opt-sq-intent-transactional", "transactional", "Transactional", "success"),
        ],
      },
    }),
    makeColumn(dbSearchQueriesId, 2, {
      id: "col-sq-volume",
      key: "monthly_volume",
      name: "Monthly Volume",
      kind: "number",
      config: { format: "integer" },
    }),
    makeColumn(dbSearchQueriesId, 3, {
      id: "col-sq-rank",
      key: "current_rank",
      name: "Current Rank",
      kind: "number",
      config: { format: "integer" },
    }),
    makeColumn(dbSearchQueriesId, 4, {
      id: "col-sq-blog-posts",
      key: "blog_posts",
      name: "Blog Posts",
      kind: "relation",
      config: { cardinality: "many" },
      relationTargetDatabaseId: dbBlogPostsId,
      relationTargetDatabasePath: "aeo/blog-posts",
      relationTargetDatabaseName: "Blog Posts",
      pairedColumnId: "col-bp-target-queries",
      pairedColumnKey: "target_queries",
      isCanonicalEdgeOwner: false,
    }),
    makeColumn(dbSearchQueriesId, 5, {
      id: "col-sq-ai-overview",
      key: "ai_overview",
      name: "AI Overview",
      kind: "boolean",
    }),
    makeColumn(dbSearchQueriesId, 6, {
      id: "col-sq-owner",
      key: "owner_agent",
      name: "Owner Agent",
      kind: "agent",
    }),
    makeColumn(dbSearchQueriesId, 7, {
      id: "col-sq-competitors",
      key: "competitors",
      name: "Competitors",
      kind: "relation",
      config: { cardinality: "many" },
      relationTargetDatabaseId: dbCompetitorsId,
      relationTargetDatabasePath: "aeo/competitors",
      relationTargetDatabaseName: "Competitors",
      pairedColumnId: "col-comp-queries",
      pairedColumnKey: "ranked_queries",
      isCanonicalEdgeOwner: true,
    }),
  ];

  // Competitors columns
  const compColumns: RecordColumn[] = [
    makeColumn(dbCompetitorsId, 0, {
      id: "col-comp-status",
      key: "status",
      name: "Status",
      kind: "status",
      config: {
        defaultOptionId: "opt-comp-watching",
        options: [
          makeStatusOpt("opt-comp-watching", "watching", "Watching", "not_started", "neutral"),
          makeStatusOpt("opt-comp-tracking", "tracking", "Tracking", "active", "info"),
          makeStatusOpt("opt-comp-benchmarked", "benchmarked", "Benchmarked", "done", "success"),
        ],
      },
    }),
    makeColumn(dbCompetitorsId, 1, {
      id: "col-comp-category",
      key: "category",
      name: "Category",
      kind: "select",
      config: {
        options: [
          makeSelectOpt("opt-comp-cat-framework", "framework", "Agent Framework", "info"),
          makeSelectOpt("opt-comp-cat-orchestrator", "orchestrator", "Workflow Orchestrator", "accent"),
          makeSelectOpt("opt-comp-cat-suite", "enterprise_suite", "Enterprise Suite", "warning"),
        ],
      },
    }),
    makeColumn(dbCompetitorsId, 2, {
      id: "col-comp-website",
      key: "website",
      name: "Website",
      kind: "url",
    }),
    makeColumn(dbCompetitorsId, 3, {
      id: "col-comp-reviewed",
      key: "last_reviewed",
      name: "Last Reviewed",
      kind: "date",
    }),
    makeColumn(dbCompetitorsId, 4, {
      id: "col-comp-queries",
      key: "ranked_queries",
      name: "Ranked Queries",
      kind: "relation",
      config: { cardinality: "many" },
      relationTargetDatabaseId: dbSearchQueriesId,
      relationTargetDatabasePath: "aeo/search-queries",
      relationTargetDatabaseName: "Search Queries",
      pairedColumnId: "col-sq-competitors",
      pairedColumnKey: "competitors",
      isCanonicalEdgeOwner: false,
    }),
  ];

  // Blog Posts columns
  const bpColumns: RecordColumn[] = [
    makeColumn(dbBlogPostsId, 0, {
      id: "col-bp-status",
      key: "status",
      name: "Status",
      kind: "status",
      required: false,
      config: {
        defaultOptionId: "opt-bp-idea",
        options: [
          makeStatusOpt("opt-bp-idea", "idea", "Idea", "not_started", "neutral"),
          makeStatusOpt("opt-bp-drafting", "drafting", "Drafting", "active", "info"),
          makeStatusOpt("opt-bp-in-review", "in_review", "In Review", "active", "accent"),
          makeStatusOpt("opt-bp-published", "published", "Published", "done", "success"),
        ],
      },
    }),
    makeColumn(dbBlogPostsId, 1, {
      id: "col-bp-format",
      key: "content_format",
      name: "Format",
      kind: "select",
      config: {
        options: [
          makeSelectOpt("opt-bp-fmt-playbook", "playbook", "Operator Playbook", "info"),
          makeSelectOpt("opt-bp-fmt-deep-dive", "deep_dive", "Architecture Deep Dive", "accent"),
          makeSelectOpt("opt-bp-fmt-benchmark", "benchmark", "Benchmark Report", "warning"),
        ],
      },
    }),
    makeColumn(dbBlogPostsId, 2, {
      id: "col-bp-words",
      key: "word_count",
      name: "Word Count",
      kind: "number",
      config: { format: "integer" },
    }),
    makeColumn(dbBlogPostsId, 3, {
      id: "col-bp-publish-date",
      key: "target_publish_date",
      name: "Target Publish",
      kind: "date",
    }),
    makeColumn(dbBlogPostsId, 4, {
      id: "col-bp-editor",
      key: "editor",
      name: "Editor",
      kind: "user",
    }),
    makeColumn(dbBlogPostsId, 5, {
      id: "col-bp-target-queries",
      key: "target_queries",
      name: "Target Queries",
      kind: "relation",
      config: { cardinality: "many" },
      relationTargetDatabaseId: dbSearchQueriesId,
      relationTargetDatabasePath: "aeo/search-queries",
      relationTargetDatabaseName: "Search Queries",
      pairedColumnId: "col-sq-blog-posts",
      pairedColumnKey: "blog_posts",
      isCanonicalEdgeOwner: true,
    }),
    makeColumn(dbBlogPostsId, 6, {
      id: "col-bp-media",
      key: "media",
      name: "Media",
      kind: "files",
      config: { multiple: true },
    }),
  ];

  // Backlinks columns (nested lazy folder aeo/research/backlinks)
  const blColumns: RecordColumn[] = [
    makeColumn(dbBacklinksId, 0, {
      id: "col-bl-status",
      key: "status",
      name: "Status",
      kind: "status",
      config: {
        defaultOptionId: "opt-bl-prospect",
        options: [
          makeStatusOpt("opt-bl-prospect", "prospect", "Prospect", "not_started", "neutral"),
          makeStatusOpt("opt-bl-outreach", "outreach", "Outreach Active", "active", "info"),
          makeStatusOpt("opt-bl-live", "live", "Link Live", "done", "success"),
        ],
      },
    }),
    makeColumn(dbBacklinksId, 1, {
      id: "col-bl-url",
      key: "referring_url",
      name: "Referring URL",
      kind: "url",
    }),
    makeColumn(dbBacklinksId, 2, {
      id: "col-bl-da",
      key: "domain_rating",
      name: "Domain Rating",
      kind: "number",
      config: { format: "integer" },
    }),
  ];

  // Hiring Candidates columns
  const candColumns: RecordColumn[] = [
    makeColumn(dbCandidatesId, 0, {
      id: "col-cand-status",
      key: "status",
      name: "Status",
      kind: "status",
      config: {
        defaultOptionId: "opt-cand-sourcing",
        options: [
          makeStatusOpt("opt-cand-sourcing", "sourcing", "Sourcing", "not_started", "neutral"),
          makeStatusOpt("opt-cand-interviewing", "interviewing", "Interviewing", "active", "info"),
          makeStatusOpt("opt-cand-offer", "offer", "Offer", "active", "accent"),
          makeStatusOpt("opt-cand-hired", "hired", "Hired", "done", "success"),
        ],
      },
    }),
    makeColumn(dbCandidatesId, 1, {
      id: "col-cand-role",
      key: "role",
      name: "Role",
      kind: "select",
      config: {
        options: [
          makeSelectOpt("opt-cand-role-sys", "systems_engineer", "Senior Systems Engineer", "info"),
          makeSelectOpt("opt-cand-role-runtime", "runtime_engineer", "Agent Runtime Engineer", "accent"),
          makeSelectOpt("opt-cand-role-design", "product_designer", "Staff Product Designer", "success"),
        ],
      },
    }),
    makeColumn(dbCandidatesId, 2, {
      id: "col-cand-portfolio",
      key: "portfolio",
      name: "Portfolio URL",
      kind: "url",
    }),
    makeColumn(dbCandidatesId, 3, {
      id: "col-cand-email",
      key: "email",
      name: "Email",
      kind: "email",
    }),
    makeColumn(dbCandidatesId, 4, {
      id: "col-cand-resume",
      key: "resume",
      name: "Resume",
      kind: "files",
      config: { multiple: false, accept: "documents" },
    }),
  ];

  const sqDefaultMode = options.defaultViewByDatabase?.["aeo/search-queries"] ?? "table";
  const bpDefaultMode = options.defaultViewByDatabase?.["aeo/blog-posts"] ?? "table";

  const sqViews: RecordView[] = [
    {
      id: "view-sq-all",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbSearchQueriesId,
      name: "All queries",
      layout: "table",
      groupByColumnId: null,
      filters: [],
      sorts: [{ field: "position", direction: "asc" }],
      visibleColumnIds: null,
      position: 0,
      isDefault: sqDefaultMode === "table",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: BASE_TIMESTAMP,
    },
    {
      id: "view-sq-high-volume",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbSearchQueriesId,
      name: "High-volume tracking",
      layout: "table",
      groupByColumnId: null,
      filters: [
        { field: "status", operator: "eq", value: "tracking" },
        { field: "monthly_volume", operator: "gte", value: 800 },
      ],
      sorts: [{ field: "monthly_volume", direction: "desc" }],
      visibleColumnIds: null,
      position: 1,
      isDefault: sqDefaultMode === "filtered",
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: BASE_TIMESTAMP,
    },
    {
      id: "view-sq-board",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbSearchQueriesId,
      name: "By status",
      layout: "board",
      groupByColumnId: "col-sq-status",
      filters: [],
      sorts: [{ field: "monthly_volume", direction: "desc" }],
      visibleColumnIds: null,
      position: 2,
      isDefault: sqDefaultMode === "board",
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: BASE_TIMESTAMP,
    },
  ];

  const bpViews: RecordView[] = [
    {
      id: "view-bp-table",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBlogPostsId,
      name: "Editorial table",
      layout: "table",
      groupByColumnId: null,
      filters: [],
      sorts: [{ field: "position", direction: "asc" }],
      visibleColumnIds: null,
      position: 0,
      isDefault: bpDefaultMode === "table",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: BASE_TIMESTAMP,
    },
    {
      id: "view-bp-board",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBlogPostsId,
      name: "By status",
      layout: "board",
      groupByColumnId: "col-bp-status",
      filters: [],
      sorts: [{ field: "position", direction: "asc" }],
      visibleColumnIds:
        options.boardVisibleColumnIds !== undefined
          ? options.boardVisibleColumnIds
          : ["col-bp-format", "col-bp-publish-date", "col-bp-editor"],
      settings: {
        colorColumns: true,
        cardLayout: "list",
        cardSize: "medium",
        ...(options.boardViewSettings ?? {}),
      },
      position: 1,
      isDefault: bpDefaultMode === "board",
      createdAt: "2026-12-01T09:05:00.000Z",
      updatedAt: BASE_TIMESTAMP,
    },
  ];

  const databases: StoredDatabaseEntry[] = [
    {
      database: {
        id: dbSearchQueriesId,
        companyId: RECORDS_STORYBOOK_COMPANY_ID,
        path: "aeo/search-queries",
        name: "Search Queries",
        singularName: "search query",
        description:
          "Target SEO and AEO search queries with monthly volume, SERP intent, ranking progress, and linked content.",
        icon: "search",
        instructions:
          "Deduplicate queries by normalized lowercase title. Set status to Tracking before commissioning a new blog post draft.",
        useTitleInNaturalKey: true,
        naturalKeyColumnIds: [],
        accessMode: "company_open",
        schemaVersion: 3,
        createdByUserId: "user-board",
        createdByAgentId: null,
        archivedAt: null,
        createdAt: "2026-12-01T09:00:00.000Z",
        updatedAt: "2026-12-10T16:15:00.000Z",
      },
      columns: sqColumns,
      views: sqViews,
      permissions: [],
    },
    {
      database: {
        id: dbCompetitorsId,
        companyId: RECORDS_STORYBOOK_COMPANY_ID,
        path: "aeo/competitors",
        name: "Competitors",
        singularName: "competitor",
        description:
          "Tracked AI orchestration and agent-platform competitors, positioning categories, and overlapping search queries.",
        icon: "compass",
        instructions:
          "Refresh pricing and positioning notes monthly; link overlapping queries whenever a competitor enters the top 10.",
        useTitleInNaturalKey: true,
        naturalKeyColumnIds: [],
        accessMode: "company_open",
        schemaVersion: 2,
        createdByUserId: "user-board",
        createdByAgentId: null,
        archivedAt: null,
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-09T18:20:00.000Z",
      },
      columns: compColumns,
      views: [
        {
          id: "view-comp-all",
          companyId: RECORDS_STORYBOOK_COMPANY_ID,
          databaseId: dbCompetitorsId,
          name: "All competitors",
          layout: "table",
          groupByColumnId: null,
          filters: [],
          sorts: [{ field: "position", direction: "asc" }],
          visibleColumnIds: null,
          position: 0,
          isDefault: true,
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: BASE_TIMESTAMP,
        },
      ],
      permissions: [],
    },
    {
      database: {
        id: dbBlogPostsId,
        companyId: RECORDS_STORYBOOK_COMPANY_ID,
        path: "aeo/blog-posts",
        name: "Blog Posts",
        singularName: "blog post",
        description:
          "Editorial pipeline of AEO technical guides, playbooks, and benchmark reports backed by revisioned Markdown drafts.",
        icon: "file-text",
        instructions:
          "Every post in Drafting or In Review must link at least one target query from aeo/search-queries and store its Markdown draft in the record document body.",
        useTitleInNaturalKey: false,
        naturalKeyColumnIds: [],
        accessMode: "company_open",
        schemaVersion: 4,
        createdByUserId: "user-board",
        createdByAgentId: null,
        archivedAt: null,
        createdAt: "2026-12-02T11:00:00.000Z",
        updatedAt: "2026-12-10T16:30:00.000Z",
      },
      columns: bpColumns,
      views: bpViews,
      permissions: [],
    },
    {
      database: {
        id: dbBacklinksId,
        companyId: RECORDS_STORYBOOK_COMPANY_ID,
        path: "aeo/research/backlinks",
        name: "Backlink Targets",
        singularName: "backlink target",
        description:
          "High-authority developer publications and open-source roundups tracked for organic citation outreach.",
        icon: "link",
        instructions: "Record domain rating and exact referring article URL before opening outreach tasks.",
        useTitleInNaturalKey: false,
        naturalKeyColumnIds: ["col-bl-url"],
        accessMode: "company_open",
        schemaVersion: 1,
        createdByUserId: null,
        createdByAgentId: "agent-codex",
        archivedAt: null,
        createdAt: "2026-12-04T14:00:00.000Z",
        updatedAt: "2026-12-08T12:10:00.000Z",
      },
      columns: blColumns,
      views: [
        {
          id: "view-bl-all",
          companyId: RECORDS_STORYBOOK_COMPANY_ID,
          databaseId: dbBacklinksId,
          name: "All targets",
          layout: "table",
          groupByColumnId: null,
          filters: [],
          sorts: [{ field: "domain_rating", direction: "desc" }],
          visibleColumnIds: null,
          position: 0,
          isDefault: true,
          createdAt: "2026-12-04T14:00:00.000Z",
          updatedAt: BASE_TIMESTAMP,
        },
      ],
      permissions: [],
    },
    {
      database: {
        id: dbCandidatesId,
        companyId: RECORDS_STORYBOOK_COMPANY_ID,
        path: "hiring/candidates",
        name: "Candidates",
        singularName: "candidate",
        description:
          "Engineering and product design applicants across sourcing, technical interviews, and active offers.",
        icon: "users",
        instructions:
          "Keep interview rubrics and portfolio review notes in each candidate's Markdown document page.",
        useTitleInNaturalKey: false,
        naturalKeyColumnIds: ["col-cand-email"],
        accessMode: "restricted",
        schemaVersion: 2,
        createdByUserId: "user-board",
        createdByAgentId: null,
        archivedAt: null,
        createdAt: "2026-12-03T08:30:00.000Z",
        updatedAt: "2026-12-10T14:45:00.000Z",
      },
      columns: candColumns,
      views: [
        {
          id: "view-cand-all",
          companyId: RECORDS_STORYBOOK_COMPANY_ID,
          databaseId: dbCandidatesId,
          name: "Pipeline table",
          layout: "table",
          groupByColumnId: null,
          filters: [],
          sorts: [{ field: "position", direction: "asc" }],
          visibleColumnIds: null,
          position: 0,
          isDefault: true,
          createdAt: "2026-12-03T08:30:00.000Z",
          updatedAt: BASE_TIMESTAMP,
        },
        {
          id: "view-cand-board",
          companyId: RECORDS_STORYBOOK_COMPANY_ID,
          databaseId: dbCandidatesId,
          name: "Hiring stages",
          layout: "board",
          groupByColumnId: "col-cand-status",
          filters: [],
          sorts: [{ field: "position", direction: "asc" }],
          visibleColumnIds: null,
          position: 1,
          isDefault: false,
          createdAt: "2026-12-03T08:35:00.000Z",
          updatedAt: BASE_TIMESTAMP,
        },
      ],
      permissions: [],
    },
  ];

  const emptyPaths = new Set(
    (options.emptyRecordsForPaths ?? []).map((p) => p.trim().toLowerCase()),
  );

  const rawRecords: StoredRecordRow[] = [
    // Search Queries
    {
      id: SEARCH_QUERY_ORCHESTRATION_RECORD_ID,
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbSearchQueriesId,
      title: "open source AI agent orchestration",
      recordKey: "ai-agent-orchestration",
      rawValues: {
        "col-sq-status": "opt-sq-status-tracking",
        "col-sq-intent": "opt-sq-intent-commercial",
        "col-sq-volume": 2400,
        "col-sq-rank": 6,
        "col-sq-ai-overview": true,
        "col-sq-owner": "agent-codex",
      },
      document: null,
      linkedIssues: [
        {
          linkId: "link-sq-1",
          ...KNOWN_TASKS["PAP-156"],
          assigneeUserId: null,
          relationship: "work",
          note: null,
          createdAt: "2026-12-09T10:00:00.000Z",
        },
      ],
      externalRef: null,
      generation: 3,
      position: 0,
      createdByUserId: null,
      createdByAgentId: "agent-codex",
      updatedByUserId: "user-board",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-10T15:10:00.000Z",
    },
    {
      id: "rec-query-control-plane",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbSearchQueriesId,
      title: "autonomous company control plane",
      recordKey: "autonomous-control-plane",
      rawValues: {
        "col-sq-status": "opt-sq-status-ranking",
        "col-sq-intent": "opt-sq-intent-commercial",
        "col-sq-volume": 1350,
        "col-sq-rank": 3,
        "col-sq-ai-overview": true,
        "col-sq-owner": "agent-codex",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 2,
      position: 1,
      createdByUserId: "user-board",
      createdByAgentId: null,
      updatedByUserId: null,
      updatedByAgentId: "agent-codex",
      archivedAt: null,
      createdAt: "2026-12-02T11:00:00.000Z",
      updatedAt: "2026-12-10T13:40:00.000Z",
    },
    {
      id: "rec-query-budget-governance",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbSearchQueriesId,
      title: "multi-agent budget hard stop governance",
      recordKey: "agent-budget-governance",
      rawValues: {
        "col-sq-status": "opt-sq-status-tracking",
        "col-sq-intent": "opt-sq-intent-informational",
        "col-sq-volume": 880,
        "col-sq-rank": 11,
        "col-sq-ai-overview": false,
        "col-sq-owner": "agent-qa",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 2,
      position: 2,
      createdByUserId: null,
      createdByAgentId: "agent-qa",
      updatedByUserId: null,
      updatedByAgentId: "agent-qa",
      archivedAt: null,
      createdAt: "2026-12-03T14:20:00.000Z",
      updatedAt: "2026-12-09T17:05:00.000Z",
    },
    {
      id: "rec-query-structured-state",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbSearchQueriesId,
      title: "structured state vs task queues for AI agents",
      recordKey: "structured-state-vs-tasks",
      rawValues: {
        "col-sq-status": "opt-sq-status-candidate",
        "col-sq-intent": "opt-sq-intent-informational",
        "col-sq-volume": 640,
        "col-sq-rank": 22,
        "col-sq-ai-overview": true,
        "col-sq-owner": "agent-codex",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 3,
      createdByUserId: "user-product",
      createdByAgentId: null,
      updatedByUserId: "user-product",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-05T09:15:00.000Z",
      updatedAt: "2026-12-08T11:30:00.000Z",
    },
    {
      id: "rec-query-self-hosted-runner",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbSearchQueriesId,
      title: "self-hosted AI team workflow runner",
      recordKey: "self-hosted-team-runner",
      rawValues: {
        "col-sq-status": "opt-sq-status-paused",
        "col-sq-intent": "opt-sq-intent-transactional",
        "col-sq-volume": 1950,
        "col-sq-rank": 18,
        "col-sq-ai-overview": false,
        "col-sq-owner": "agent-cto",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 4,
      createdByUserId: "user-board",
      createdByAgentId: null,
      updatedByUserId: "user-board",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-05T16:00:00.000Z",
      updatedAt: "2026-12-07T09:00:00.000Z",
    },

    // Competitors
    {
      id: "rec-comp-langgraph",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbCompetitorsId,
      title: "LangGraph",
      recordKey: "langgraph",
      rawValues: {
        "col-comp-status": "opt-comp-tracking",
        "col-comp-category": "opt-comp-cat-framework",
        "col-comp-website": "https://langchain-ai.github.io/langgraph",
        "col-comp-reviewed": "2026-12-04",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 2,
      position: 0,
      createdByUserId: "user-board",
      createdByAgentId: null,
      updatedByUserId: null,
      updatedByAgentId: "agent-codex",
      archivedAt: null,
      createdAt: "2026-12-01T10:15:00.000Z",
      updatedAt: "2026-12-09T18:20:00.000Z",
    },
    {
      id: "rec-comp-crewai",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbCompetitorsId,
      title: "CrewAI",
      recordKey: "crewai",
      rawValues: {
        "col-comp-status": "opt-comp-benchmarked",
        "col-comp-category": "opt-comp-cat-orchestrator",
        "col-comp-website": "https://www.crewai.com",
        "col-comp-reviewed": "2026-12-06",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 2,
      position: 1,
      createdByUserId: "user-board",
      createdByAgentId: null,
      updatedByUserId: "user-board",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-01T10:20:00.000Z",
      updatedAt: "2026-12-08T14:00:00.000Z",
    },
    {
      id: "rec-comp-autogen",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbCompetitorsId,
      title: "AutoGen Studio",
      recordKey: "autogen-studio",
      rawValues: {
        "col-comp-status": "opt-comp-watching",
        "col-comp-category": "opt-comp-cat-framework",
        "col-comp-website": "https://microsoft.github.io/autogen",
        "col-comp-reviewed": "2026-11-26",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 2,
      createdByUserId: null,
      createdByAgentId: "agent-qa",
      updatedByUserId: null,
      updatedByAgentId: "agent-qa",
      archivedAt: null,
      createdAt: "2026-12-02T09:00:00.000Z",
      updatedAt: "2026-12-06T11:00:00.000Z",
    },

    // Blog Posts (covers Idea, Drafting, In Review, Published, and Unset!)
    {
      id: AUTONOMOUS_COMPANY_POST_RECORD_ID,
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBlogPostsId,
      title: "How to run an autonomous software company",
      recordKey: "autonomous-company-guide",
      rawValues: {
        "col-bp-status": "opt-bp-in-review",
        "col-bp-format": "opt-bp-fmt-playbook",
        "col-bp-words": 2840,
        "col-bp-publish-date": "2026-12-18",
        "col-bp-editor": "user-board",
        "col-bp-media": [
          SEEDED_ASSET_IDS.autonomousHeroImage,
          SEEDED_ASSET_IDS.autonomousWalkthroughVideo,
          SEEDED_ASSET_IDS.autonomousSpecPdf,
        ],
      },
      document: {
        documentId: "doc-post-autonomous-company",
        format: "markdown",
        body: options.seedInlineMediaOnAutonomousPost
          ? `${AUTONOMOUS_COMPANY_MARKDOWN_BODY}${INLINE_MEDIA_MARKDOWN_SECTION}`
          : AUTONOMOUS_COMPANY_MARKDOWN_BODY,
        latestRevisionId: "rev-post-autonomous-3",
        latestRevisionNumber: 3,
        updatedAt: "2026-12-10T16:25:00.000Z",
        updatedByUserId: null,
        updatedByAgentId: "agent-codex",
      },
      linkedIssues: [
        {
          linkId: "link-bp-142",
          ...KNOWN_TASKS["PAP-142"],
          assigneeUserId: null,
          relationship: "work",
          note: "Primary editorial draft",
          createdAt: "2026-12-06T12:00:00.000Z",
        },
        {
          linkId: "link-bp-145",
          ...KNOWN_TASKS["PAP-145"],
          assigneeUserId: null,
          relationship: "output",
          note: "Screenshots & citation audit",
          createdAt: "2026-12-09T15:30:00.000Z",
        },
      ],
      externalRef: {
        provider: "github",
        objectType: "pull_request",
        externalId: "website#418",
        url: "https://github.com/paperclipai/website/pull/418",
        syncedAt: "2026-12-10T16:25:00.000Z",
      },
      generation: 4,
      position: 0,
      createdByUserId: "user-board",
      createdByAgentId: null,
      updatedByUserId: null,
      updatedByAgentId: "agent-codex",
      archivedAt: null,
      createdAt: "2026-12-03T11:00:00.000Z",
      updatedAt: "2026-12-10T16:30:00.000Z",
    },
    {
      id: RECORDS_VS_ISSUES_POST_RECORD_ID,
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBlogPostsId,
      title: "Record Databases vs Issue Trackers for AI Teams",
      recordKey: "records-vs-issues",
      rawValues: {
        "col-bp-status": "opt-bp-drafting",
        "col-bp-format": "opt-bp-fmt-deep-dive",
        "col-bp-words": 1920,
        "col-bp-publish-date": "2026-12-22",
        "col-bp-editor": "user-product",
        "col-bp-media": [SEEDED_ASSET_IDS.recordsVsIssuesCoverImage],
      },
      document: {
        documentId: "doc-post-records-vs-issues",
        format: "markdown",
        body: RECORDS_VS_ISSUES_MARKDOWN_BODY,
        latestRevisionId: "rev-post-rvi-2",
        latestRevisionNumber: 2,
        updatedAt: "2026-12-10T11:20:00.000Z",
        updatedByUserId: "user-product",
        updatedByAgentId: null,
      },
      linkedIssues: [
        {
          linkId: "link-bp-148",
          ...KNOWN_TASKS["PAP-148"],
          assigneeUserId: null,
          relationship: "work",
          note: null,
          createdAt: "2026-12-08T09:45:00.000Z",
        },
      ],
      externalRef: null,
      generation: 2,
      position: 1,
      createdByUserId: "user-product",
      createdByAgentId: null,
      updatedByUserId: "user-product",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-05T13:00:00.000Z",
      updatedAt: "2026-12-10T11:20:00.000Z",
    },
    {
      id: "rec-post-zero-drift-costs",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBlogPostsId,
      title: "Zero-drift cost controls for autonomous engineering orgs",
      recordKey: "zero-drift-cost-controls",
      rawValues: {
        "col-bp-status": "opt-bp-published",
        "col-bp-format": "opt-bp-fmt-benchmark",
        "col-bp-words": 3150,
        "col-bp-publish-date": "2026-11-30",
        "col-bp-editor": "user-board",
        "col-bp-media": [
          SEEDED_ASSET_IDS.costControlsDemoVideo,
          SEEDED_ASSET_IDS.costControlsCsv,
        ],
      },
      document: {
        documentId: "doc-post-zero-drift",
        format: "markdown",
        body: ZERO_DRIFT_COSTS_MARKDOWN_BODY,
        latestRevisionId: "rev-post-zdc-5",
        latestRevisionNumber: 5,
        updatedAt: "2026-11-30T18:00:00.000Z",
        updatedByUserId: "user-board",
        updatedByAgentId: null,
      },
      linkedIssues: [
        {
          linkId: "link-bp-119",
          ...KNOWN_TASKS["PAP-119"],
          assigneeUserId: null,
          relationship: "origin",
          note: null,
          createdAt: "2026-11-25T10:00:00.000Z",
        },
      ],
      externalRef: null,
      generation: 5,
      position: 2,
      createdByUserId: "user-board",
      createdByAgentId: null,
      updatedByUserId: "user-board",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-11-20T10:00:00.000Z",
      updatedAt: "2026-11-30T18:00:00.000Z",
    },
    {
      id: "rec-post-lazy-folders",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBlogPostsId,
      title: "Lazy slash-path folders for agent state organization",
      recordKey: "lazy-slash-path-folders",
      rawValues: {
        "col-bp-status": "opt-bp-idea",
        "col-bp-format": "opt-bp-fmt-deep-dive",
        "col-bp-words": 480,
        "col-bp-publish-date": "2027-01-09",
        "col-bp-editor": "user-product",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 3,
      createdByUserId: null,
      createdByAgentId: "agent-codex",
      updatedByUserId: null,
      updatedByAgentId: "agent-codex",
      archivedAt: null,
      createdAt: "2026-12-08T16:00:00.000Z",
      updatedAt: "2026-12-08T16:00:00.000Z",
    },
    {
      id: "rec-post-connector-sync-notes",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBlogPostsId,
      title: "Migrating connector sync tables into Record Databases",
      recordKey: "connector-sync-migration",
      rawValues: {
        "col-bp-format": "opt-bp-fmt-playbook",
        "col-bp-words": 310,
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 4,
      createdByUserId: null,
      createdByAgentId: "agent-qa",
      updatedByUserId: null,
      updatedByAgentId: "agent-qa",
      archivedAt: null,
      createdAt: "2026-12-10T09:30:00.000Z",
      updatedAt: "2026-12-10T09:30:00.000Z",
    },

    // Backlinks
    {
      id: "rec-bl-oss-digest",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBacklinksId,
      title: "OSS AI Infrastructure Weekly",
      recordKey: "oss-ai-weekly",
      rawValues: {
        "col-bl-status": "opt-bl-live",
        "col-bl-url": "https://oss-ai-weekly.example.com/2026/agent-control-planes",
        "col-bl-da": 74,
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 0,
      createdByUserId: null,
      createdByAgentId: "agent-codex",
      updatedByUserId: null,
      updatedByAgentId: "agent-codex",
      archivedAt: null,
      createdAt: "2026-12-04T15:00:00.000Z",
      updatedAt: "2026-12-08T12:10:00.000Z",
    },
    {
      id: "rec-bl-systems-journal",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbBacklinksId,
      title: "Autonomous Systems Engineering Review",
      recordKey: "systems-eng-review",
      rawValues: {
        "col-bl-status": "opt-bl-outreach",
        "col-bl-url": "https://systems-review.example.com/structured-agent-memory",
        "col-bl-da": 68,
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 1,
      createdByUserId: null,
      createdByAgentId: "agent-codex",
      updatedByUserId: null,
      updatedByAgentId: "agent-codex",
      archivedAt: null,
      createdAt: "2026-12-05T15:00:00.000Z",
      updatedAt: "2026-12-08T11:00:00.000Z",
    },

    // Hiring Candidates
    {
      id: "rec-cand-maya-lin",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbCandidatesId,
      title: "Maya Lin",
      recordKey: "maya-lin",
      rawValues: {
        "col-cand-status": "opt-cand-offer",
        "col-cand-role": "opt-cand-role-sys",
        "col-cand-portfolio": "https://mayalin.dev",
        "col-cand-email": "maya@mayalin.dev",
        "col-cand-resume": [SEEDED_ASSET_IDS.mayaResumePdf],
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 3,
      position: 0,
      createdByUserId: "user-board",
      createdByAgentId: null,
      updatedByUserId: "user-board",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-10T14:45:00.000Z",
    },
    {
      id: "rec-cand-devon-brooks",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbCandidatesId,
      title: "Devon Brooks",
      recordKey: "devon-brooks",
      rawValues: {
        "col-cand-status": "opt-cand-interviewing",
        "col-cand-role": "opt-cand-role-runtime",
        "col-cand-portfolio": "https://devonbrooks.io",
        "col-cand-email": "devon@devonbrooks.io",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 2,
      position: 1,
      createdByUserId: "user-board",
      createdByAgentId: null,
      updatedByUserId: "user-product",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-04T11:30:00.000Z",
      updatedAt: "2026-12-09T16:15:00.000Z",
    },
    {
      id: "rec-cand-elena-rostova",
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbCandidatesId,
      title: "Elena Rostova",
      recordKey: "elena-rostova",
      rawValues: {
        "col-cand-status": "opt-cand-sourcing",
        "col-cand-role": "opt-cand-role-design",
        "col-cand-portfolio": "https://elenarostova.design",
        "col-cand-email": "elena@elenarostova.design",
      },
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 2,
      createdByUserId: "user-product",
      createdByAgentId: null,
      updatedByUserId: "user-product",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-07T10:00:00.000Z",
      updatedAt: "2026-12-07T10:00:00.000Z",
    },
  ];

  const extraDatabases: StoredDatabaseEntry[] = [];
  const extraRecords: StoredRecordRow[] = [];
  const extraEdges: CanonicalRelationEdge[] = [];

  if (options.seedMarketingCampaign) {
    const dbCampaignsId = "db-marketing-campaigns";
    const dbWavesId = "db-marketing-waves";
    const dbAssetsId = "db-marketing-assets";
    const dbDeliverablesId = "db-marketing-deliverables";
    const dbPublicationsId = "db-marketing-publications";

    const campaignColumns: RecordColumn[] = [
      makeColumn(dbCampaignsId, 0, {
        id: "col-camp-status",
        key: "status",
        name: "Status",
        kind: "status",
        config: {
          defaultOptionId: "opt-camp-planning",
          options: [
            makeStatusOpt("opt-camp-planning", "planning", "Planning", "not_started", "neutral"),
            makeStatusOpt("opt-camp-launching", "launching", "Launching", "active", "warning"),
            makeStatusOpt("opt-camp-live", "live", "Live", "done", "success"),
          ],
        },
      }),
      makeColumn(dbCampaignsId, 1, {
        id: "col-camp-tier",
        key: "tier",
        name: "Tier",
        kind: "select",
        config: {
          options: [
            makeSelectOpt("opt-camp-tier1", "tier_1", "Tier 1 — Flagship", "accent"),
            makeSelectOpt("opt-camp-tier2", "tier_2", "Tier 2 — Notable", "info"),
            makeSelectOpt("opt-camp-tier3", "tier_3", "Tier 3 — Incremental", "neutral"),
          ],
        },
      }),
      makeColumn(dbCampaignsId, 2, {
        id: "col-camp-launch-date",
        key: "launch_date",
        name: "Launch Date",
        kind: "date",
      }),
      makeColumn(dbCampaignsId, 3, {
        id: "col-camp-owner",
        key: "owner",
        name: "Owner",
        kind: "user",
      }),
      makeColumn(dbCampaignsId, 4, {
        id: "col-camp-slug",
        key: "slug",
        name: "Slug",
        kind: "text",
      }),
      makeColumn(dbCampaignsId, 5, {
        id: "col-camp-source-refs",
        key: "source_refs",
        name: "Source Refs",
        kind: "url",
      }),
      makeColumn(dbCampaignsId, 6, {
        id: "col-camp-waves",
        key: "waves",
        name: "Waves",
        kind: "relation",
        config: { cardinality: "many" },
        relationTargetDatabaseId: dbWavesId,
        relationTargetDatabasePath: "marketing/waves",
        relationTargetDatabaseName: "Waves",
        pairedColumnId: "col-wave-campaign",
        pairedColumnKey: "campaign",
        isCanonicalEdgeOwner: true,
      }),
      makeColumn(dbCampaignsId, 7, {
        id: "col-camp-assets",
        key: "assets",
        name: "Assets",
        kind: "relation",
        config: { cardinality: "many" },
        relationTargetDatabaseId: dbAssetsId,
        relationTargetDatabasePath: "marketing/assets",
        relationTargetDatabaseName: "Assets",
        pairedColumnId: "col-asset-campaign",
        pairedColumnKey: "campaign",
        isCanonicalEdgeOwner: true,
      }),
      makeColumn(dbCampaignsId, 8, {
        id: "col-camp-deliverables",
        key: "deliverables",
        name: "Deliverables",
        kind: "relation",
        config: { cardinality: "many" },
        relationTargetDatabaseId: dbDeliverablesId,
        relationTargetDatabasePath: "marketing/deliverables",
        relationTargetDatabaseName: "Deliverables",
        pairedColumnId: "col-deliv-campaign",
        pairedColumnKey: "campaign",
        isCanonicalEdgeOwner: true,
      }),
      makeColumn(dbCampaignsId, 9, {
        id: "col-camp-publications",
        key: "publications",
        name: "Publications",
        kind: "relation",
        config: { cardinality: "many" },
        relationTargetDatabaseId: dbPublicationsId,
        relationTargetDatabasePath: "marketing/publications",
        relationTargetDatabaseName: "Publications",
        pairedColumnId: "col-pub-campaign",
        pairedColumnKey: "campaign",
        isCanonicalEdgeOwner: true,
      }),
    ];

    const waveColumns: RecordColumn[] = [
      makeColumn(dbWavesId, 0, {
        id: "col-wave-status",
        key: "status",
        name: "Status",
        kind: "status",
        config: {
          defaultOptionId: "opt-wave-planned",
          options: [
            makeStatusOpt("opt-wave-planned", "planned", "Planned", "not_started", "neutral"),
            makeStatusOpt("opt-wave-active", "active", "Active", "active", "info"),
            makeStatusOpt("opt-wave-shipped", "shipped", "Shipped", "done", "success"),
          ],
        },
      }),
      makeColumn(dbWavesId, 1, {
        id: "col-wave-window",
        key: "window",
        name: "Window",
        kind: "text",
      }),
      makeColumn(dbWavesId, 2, {
        id: "col-wave-date",
        key: "target_date",
        name: "Target Date",
        kind: "date",
      }),
      makeColumn(dbWavesId, 3, {
        id: "col-wave-campaign",
        key: "campaign",
        name: "Campaign",
        kind: "relation",
        config: { cardinality: "one" },
        relationTargetDatabaseId: dbCampaignsId,
        relationTargetDatabasePath: "marketing/campaigns",
        relationTargetDatabaseName: "Campaigns",
        pairedColumnId: "col-camp-waves",
        pairedColumnKey: "waves",
        isCanonicalEdgeOwner: false,
      }),
    ];

    const assetColumns: RecordColumn[] = [
      makeColumn(dbAssetsId, 0, {
        id: "col-asset-status",
        key: "status",
        name: "Status",
        kind: "status",
        config: {
          defaultOptionId: "opt-asset-briefed",
          options: [
            makeStatusOpt("opt-asset-briefed", "briefed", "Briefed", "not_started", "neutral"),
            makeStatusOpt("opt-asset-editing", "editing", "In Production", "active", "info"),
            makeStatusOpt("opt-asset-ready", "ready", "Ready", "done", "success"),
          ],
        },
      }),
      makeColumn(dbAssetsId, 1, {
        id: "col-asset-format",
        key: "format",
        name: "Format",
        kind: "select",
        config: {
          options: [
            makeSelectOpt("opt-asset-fmt-clip", "clip", "Video Clip", "accent"),
            makeSelectOpt("opt-asset-fmt-card", "card", "Social Card", "info"),
            makeSelectOpt("opt-asset-fmt-shots", "screenshots", "Screenshots", "neutral"),
          ],
        },
      }),
      makeColumn(dbAssetsId, 2, {
        id: "col-asset-owner",
        key: "owner_agent",
        name: "Owner",
        kind: "agent",
      }),
      makeColumn(dbAssetsId, 3, {
        id: "col-asset-campaign",
        key: "campaign",
        name: "Campaign",
        kind: "relation",
        config: { cardinality: "one" },
        relationTargetDatabaseId: dbCampaignsId,
        relationTargetDatabasePath: "marketing/campaigns",
        relationTargetDatabaseName: "Campaigns",
        pairedColumnId: "col-camp-assets",
        pairedColumnKey: "assets",
        isCanonicalEdgeOwner: false,
      }),
    ];

    const deliverableColumns: RecordColumn[] = [
      makeColumn(dbDeliverablesId, 0, {
        id: "col-deliv-status",
        key: "status",
        name: "Status",
        kind: "status",
        config: {
          defaultOptionId: "opt-deliv-draft",
          options: [
            makeStatusOpt("opt-deliv-draft", "draft", "Draft", "not_started", "neutral"),
            makeStatusOpt("opt-deliv-review", "review", "In Review", "active", "accent"),
            makeStatusOpt("opt-deliv-approved", "approved", "Approved", "done", "success"),
          ],
        },
      }),
      makeColumn(dbDeliverablesId, 1, {
        id: "col-deliv-type",
        key: "type",
        name: "Type",
        kind: "select",
        config: {
          options: [
            makeSelectOpt("opt-deliv-docs", "docs", "Docs Guide", "info"),
            makeSelectOpt("opt-deliv-thread", "thread", "Launch Thread", "accent"),
            makeSelectOpt("opt-deliv-post", "post", "Social Post", "warning"),
            makeSelectOpt("opt-deliv-newsletter", "newsletter", "Newsletter", "success"),
          ],
        },
      }),
      makeColumn(dbDeliverablesId, 2, {
        id: "col-deliv-due",
        key: "due_date",
        name: "Due Date",
        kind: "date",
      }),
      makeColumn(dbDeliverablesId, 3, {
        id: "col-deliv-campaign",
        key: "campaign",
        name: "Campaign",
        kind: "relation",
        config: { cardinality: "one" },
        relationTargetDatabaseId: dbCampaignsId,
        relationTargetDatabasePath: "marketing/campaigns",
        relationTargetDatabaseName: "Campaigns",
        pairedColumnId: "col-camp-deliverables",
        pairedColumnKey: "deliverables",
        isCanonicalEdgeOwner: false,
      }),
    ];

    const publicationColumns: RecordColumn[] = [
      makeColumn(dbPublicationsId, 0, {
        id: "col-pub-status",
        key: "status",
        name: "Status",
        kind: "status",
        config: {
          defaultOptionId: "opt-pub-scheduled",
          options: [
            makeStatusOpt("opt-pub-scheduled", "scheduled", "Scheduled", "active", "info"),
            makeStatusOpt("opt-pub-published", "published", "Published", "done", "success"),
            makeStatusOpt("opt-pub-draft", "draft", "Draft", "not_started", "neutral"),
          ],
        },
      }),
      makeColumn(dbPublicationsId, 1, {
        id: "col-pub-channel",
        key: "channel",
        name: "Channel",
        kind: "select",
        config: {
          options: [
            makeSelectOpt("opt-pub-x", "x", "X (@paperclip)", "neutral"),
            makeSelectOpt("opt-pub-linkedin", "linkedin", "LinkedIn", "info"),
            makeSelectOpt("opt-pub-discord", "discord", "Discord", "accent"),
            makeSelectOpt("opt-pub-docs", "docs", "Docs / Blog", "success"),
            makeSelectOpt("opt-pub-newsletter", "newsletter", "Newsletter", "warning"),
          ],
        },
      }),
      makeColumn(dbPublicationsId, 2, {
        id: "col-pub-day",
        key: "launch_offset",
        name: "Day",
        kind: "text",
      }),
      makeColumn(dbPublicationsId, 3, {
        id: "col-pub-date",
        key: "publish_date",
        name: "Publish Date",
        kind: "date",
      }),
      makeColumn(dbPublicationsId, 4, {
        id: "col-pub-campaign",
        key: "campaign",
        name: "Campaign",
        kind: "relation",
        config: { cardinality: "one" },
        relationTargetDatabaseId: dbCampaignsId,
        relationTargetDatabasePath: "marketing/campaigns",
        relationTargetDatabaseName: "Campaigns",
        pairedColumnId: "col-camp-publications",
        pairedColumnKey: "publications",
        isCanonicalEdgeOwner: false,
      }),
    ];

    const makeDefaultTableView = (dbId: string, viewId: string, name: string): RecordView => ({
      id: viewId,
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId: dbId,
      name,
      layout: "table",
      groupByColumnId: null,
      filters: [],
      sorts: [{ field: "position", direction: "asc" }],
      visibleColumnIds: null,
      position: 0,
      isDefault: true,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: BASE_TIMESTAMP,
    });

    const makeDbMeta = (
      id: string,
      path: string,
      name: string,
      singularName: string,
      description: string,
    ): RecordDatabase => ({
      id,
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      path,
      name,
      singularName,
      description,
      icon: null,
      instructions: null,
      useTitleInNaturalKey: true,
      naturalKeyColumnIds: [],
      accessMode: "company_open",
      schemaVersion: 1,
      createdByUserId: "user-product",
      createdByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: BASE_TIMESTAMP,
    });

    extraDatabases.push(
      {
        database: makeDbMeta(
          dbCampaignsId,
          "marketing/campaigns",
          "Campaigns",
          "Campaign",
          "Launch campaigns coordinating waves, creative assets, deliverables, and channel publications.",
        ),
        columns: campaignColumns,
        views: [makeDefaultTableView(dbCampaignsId, "view-camp-all", "All campaigns")],
        permissions: [],
      },
      {
        database: makeDbMeta(
          dbWavesId,
          "marketing/waves",
          "Waves",
          "Wave",
          "Phased rollout waves for a launch campaign.",
        ),
        columns: waveColumns,
        views: [makeDefaultTableView(dbWavesId, "view-wave-all", "All waves")],
        permissions: [],
      },
      {
        database: makeDbMeta(
          dbAssetsId,
          "marketing/assets",
          "Assets",
          "Asset",
          "Creative media assets, clips, and screenshot sets.",
        ),
        columns: assetColumns,
        views: [makeDefaultTableView(dbAssetsId, "view-asset-all", "All assets")],
        permissions: [],
      },
      {
        database: makeDbMeta(
          dbDeliverablesId,
          "marketing/deliverables",
          "Deliverables",
          "Deliverable",
          "Written docs, threads, blog posts, and newsletter blurbs.",
        ),
        columns: deliverableColumns,
        views: [makeDefaultTableView(dbDeliverablesId, "view-deliv-all", "All deliverables")],
        permissions: [],
      },
      {
        database: makeDbMeta(
          dbPublicationsId,
          "marketing/publications",
          "Publications",
          "Publication",
          "Scheduled and live channel publications.",
        ),
        columns: publicationColumns,
        views: [makeDefaultTableView(dbPublicationsId, "view-pub-all", "All publications")],
        permissions: [],
      },
    );

    const makeSimpleRow = (
      id: string,
      databaseId: string,
      title: string,
      rawValues: Record<string, unknown>,
      position: number,
      extra?: Partial<StoredRecordRow>,
    ): StoredRecordRow => ({
      id,
      companyId: RECORDS_STORYBOOK_COMPANY_ID,
      databaseId,
      title,
      rawValues,
      recordKey: null,
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position,
      createdByUserId: "user-product",
      createdByAgentId: null,
      updatedByUserId: "user-product",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: BASE_TIMESTAMP,
      ...extra,
    });

    extraRecords.push(
      makeSimpleRow(
        GOOGLE_ANTIGRAVITY_CAMPAIGN_RECORD_ID,
        dbCampaignsId,
        "Google Antigravity in Paperclip",
        {
          "col-camp-status": "opt-camp-launching",
          "col-camp-tier": "opt-camp-tier2",
          "col-camp-slug": "google-antigravity",
        },
        0,
        {
          recordKey: "google-antigravity",
          externalRef: {
            provider: "notion",
            externalId: "4260f65a-309c-8101-87df-fde15354d4df",
            url: "https://notion.so/4260f65a309c810187dffde15354d4df",
          },
          document: {
            documentId: "doc-campaign-antigravity",
            format: "markdown",
            body: `## Metadata\n\n- **Campaign slug:** \`google-antigravity\`\n- **Core message:** Run Google Antigravity agents natively inside Paperclip with Google Sign-In or Gemini API key, read-only \`/plan\` reviews, and mixed-fleet orchestration alongside Claude Code and Codex.\n\n## Launch notes\n\nWave 1 lands on launch day with the harness setup guide, founder story, and X/LinkedIn announcement cards.`,
            latestRevisionId: "rev-camp-1",
            latestRevisionNumber: 1,
            updatedAt: BASE_TIMESTAMP,
            updatedByUserId: "user-product",
            updatedByAgentId: null,
          },
        },
      ),
      makeSimpleRow(
        "rec-campaign-records-v1",
        dbCampaignsId,
        "Record Databases Launch",
        {
          "col-camp-status": "opt-camp-live",
          "col-camp-tier": "opt-camp-tier1",
          "col-camp-launch-date": "2026-12-11",
          "col-camp-slug": "record-databases",
        },
        1,
      ),
      // Waves
      makeSimpleRow(
        "rec-wave-1",
        dbWavesId,
        "Google Antigravity — Wave 1: Launch Day",
        { "col-wave-status": "opt-wave-shipped", "col-wave-window": "D+0", "col-wave-date": "2026-12-14" },
        0,
      ),
      makeSimpleRow(
        "rec-wave-2",
        dbWavesId,
        "Google Antigravity — Wave 2: Workflows & Tutorials",
        { "col-wave-status": "opt-wave-active", "col-wave-window": "D+3 to D+5", "col-wave-date": "2026-12-17" },
        1,
      ),
      makeSimpleRow(
        "rec-wave-3",
        dbWavesId,
        "Google Antigravity — Wave 3: Tips & Proof (Optional)",
        { "col-wave-status": "opt-wave-planned", "col-wave-window": "D+9", "col-wave-date": "2026-12-23" },
        2,
      ),
      // Assets
      makeSimpleRow(
        "rec-asset-1",
        dbAssetsId,
        "Google Antigravity Announcement Card (16:9 + 1:1)",
        { "col-asset-status": "opt-asset-ready", "col-asset-format": "opt-asset-fmt-card", "col-asset-owner": "agent-codex" },
        0,
      ),
      makeSimpleRow(
        "rec-asset-2",
        dbAssetsId,
        "Antigravity Read-Only /plan Approval Clip",
        { "col-asset-status": "opt-asset-editing", "col-asset-format": "opt-asset-fmt-clip", "col-asset-owner": "agent-qa" },
        1,
      ),
      makeSimpleRow(
        "rec-asset-3",
        dbAssetsId,
        "Google Antigravity Square Feature Loop",
        { "col-asset-status": "opt-asset-ready", "col-asset-format": "opt-asset-fmt-clip", "col-asset-owner": "agent-codex" },
        2,
      ),
      makeSimpleRow(
        "rec-asset-4",
        dbAssetsId,
        "Google Antigravity Setup & Runtime UI Screenshots (Set of 3)",
        { "col-asset-status": "opt-asset-ready", "col-asset-format": "opt-asset-fmt-shots", "col-asset-owner": "agent-qa" },
        3,
      ),
      // Deliverables
      makeSimpleRow(
        "rec-deliv-1",
        dbDeliverablesId,
        "Google Antigravity Harness Setup & Reference",
        { "col-deliv-status": "opt-deliv-approved", "col-deliv-type": "opt-deliv-docs", "col-deliv-due": "2026-12-14" },
        0,
      ),
      makeSimpleRow(
        "rec-deliv-2",
        dbDeliverablesId,
        "Founder Launch Story: Why We Pinned Antigravity ACP 1.5.2 in Paperclip",
        { "col-deliv-status": "opt-deliv-review", "col-deliv-type": "opt-deliv-thread", "col-deliv-due": "2026-12-14" },
        1,
      ),
      makeSimpleRow(
        "rec-deliv-3",
        dbDeliverablesId,
        "X Launch Thread: Hire Google Antigravity Agents in Paperclip",
        { "col-deliv-status": "opt-deliv-approved", "col-deliv-type": "opt-deliv-thread", "col-deliv-due": "2026-12-14" },
        2,
      ),
      makeSimpleRow(
        "rec-deliv-4",
        dbDeliverablesId,
        "Newsletter Launch Blurb: Google Antigravity in Paperclip",
        { "col-deliv-status": "opt-deliv-draft", "col-deliv-type": "opt-deliv-newsletter", "col-deliv-due": "2026-12-15" },
        3,
      ),
      // Publications
      makeSimpleRow(
        "rec-pub-1",
        dbPublicationsId,
        "X (@paperclip) — Google Antigravity Launch Thread (D+0)",
        { "col-pub-status": "opt-pub-published", "col-pub-channel": "opt-pub-x", "col-pub-day": "D+0", "col-pub-date": "2026-12-14" },
        0,
      ),
      makeSimpleRow(
        "rec-pub-2",
        dbPublicationsId,
        "LinkedIn (Paperclip) — Google Antigravity Agents in Paperclip (D+0)",
        { "col-pub-status": "opt-pub-published", "col-pub-channel": "opt-pub-linkedin", "col-pub-day": "D+0", "col-pub-date": "2026-12-14" },
        1,
      ),
      makeSimpleRow(
        "rec-pub-3",
        dbPublicationsId,
        "Discord (#announcements) — Google Antigravity Launch Announcement (D+0)",
        { "col-pub-status": "opt-pub-published", "col-pub-channel": "opt-pub-discord", "col-pub-day": "D+0", "col-pub-date": "2026-12-14" },
        2,
      ),
      makeSimpleRow(
        "rec-pub-4",
        dbPublicationsId,
        "Newsletter — Google Antigravity Launch Blurb (D+1)",
        { "col-pub-status": "opt-pub-scheduled", "col-pub-channel": "opt-pub-newsletter", "col-pub-day": "D+1", "col-pub-date": "2026-12-15" },
        3,
      ),
      makeSimpleRow(
        "rec-pub-5",
        dbPublicationsId,
        "Docs — Tutorial: Antigravity Read-Only /plan Mode (D+3)",
        { "col-pub-status": "opt-pub-draft", "col-pub-channel": "opt-pub-docs", "col-pub-day": "D+3", "col-pub-date": "2026-12-17" },
        4,
      ),
    );

    for (const waveId of ["rec-wave-1", "rec-wave-2", "rec-wave-3"]) {
      extraEdges.push({
        canonicalColumnId: "col-camp-waves",
        fromRecordId: GOOGLE_ANTIGRAVITY_CAMPAIGN_RECORD_ID,
        toRecordId: waveId,
      });
    }
    for (const assetId of ["rec-asset-1", "rec-asset-2", "rec-asset-3", "rec-asset-4"]) {
      extraEdges.push({
        canonicalColumnId: "col-camp-assets",
        fromRecordId: GOOGLE_ANTIGRAVITY_CAMPAIGN_RECORD_ID,
        toRecordId: assetId,
      });
    }
    for (const delivId of ["rec-deliv-1", "rec-deliv-2", "rec-deliv-3", "rec-deliv-4"]) {
      extraEdges.push({
        canonicalColumnId: "col-camp-deliverables",
        fromRecordId: GOOGLE_ANTIGRAVITY_CAMPAIGN_RECORD_ID,
        toRecordId: delivId,
      });
    }
    for (const pubId of ["rec-pub-1", "rec-pub-2", "rec-pub-3", "rec-pub-4", "rec-pub-5"]) {
      extraEdges.push({
        canonicalColumnId: "col-camp-publications",
        fromRecordId: GOOGLE_ANTIGRAVITY_CAMPAIGN_RECORD_ID,
        toRecordId: pubId,
      });
    }
  }

  if (options.extraDatabases?.length) {
    for (const extra of options.extraDatabases) {
      extraDatabases.push({
        database: {
          companyId: RECORDS_STORYBOOK_COMPANY_ID,
          singularName: "record",
          description: null,
          icon: null,
          instructions: null,
          useTitleInNaturalKey: false,
          naturalKeyColumnIds: [],
          accessMode: "company_open",
          schemaVersion: 1,
          createdByUserId: "user-board",
          createdByAgentId: null,
          archivedAt: null,
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: BASE_TIMESTAMP,
          ...extra,
        },
        columns: [],
        views: [],
        permissions: [],
      });
    }
  }

  const allDatabases = [...databases, ...extraDatabases];
  const allRawRecords = [...rawRecords, ...extraRecords];
  const dbById = new Map(allDatabases.map((entry) => [entry.database.id, entry.database]));
  const records = allRawRecords.filter((rec) => {
    const db = dbById.get(rec.databaseId);
    return db ? !emptyPaths.has(db.path.toLowerCase()) : true;
  });
  const activeRecordIds = new Set(records.map((r) => r.id));

  // Canonical single-edge bidirectional relations
  const edges: CanonicalRelationEdge[] = [
    // Blog Posts (col-bp-target-queries, canonical) <-> Search Queries (col-sq-blog-posts)
    {
      canonicalColumnId: "col-bp-target-queries",
      fromRecordId: AUTONOMOUS_COMPANY_POST_RECORD_ID,
      toRecordId: SEARCH_QUERY_ORCHESTRATION_RECORD_ID,
    },
    {
      canonicalColumnId: "col-bp-target-queries",
      fromRecordId: AUTONOMOUS_COMPANY_POST_RECORD_ID,
      toRecordId: "rec-query-control-plane",
    },
    {
      canonicalColumnId: "col-bp-target-queries",
      fromRecordId: RECORDS_VS_ISSUES_POST_RECORD_ID,
      toRecordId: "rec-query-control-plane",
    },
    {
      canonicalColumnId: "col-bp-target-queries",
      fromRecordId: RECORDS_VS_ISSUES_POST_RECORD_ID,
      toRecordId: "rec-query-structured-state",
    },
    {
      canonicalColumnId: "col-bp-target-queries",
      fromRecordId: "rec-post-zero-drift-costs",
      toRecordId: "rec-query-budget-governance",
    },
    {
      canonicalColumnId: "col-bp-target-queries",
      fromRecordId: "rec-post-lazy-folders",
      toRecordId: "rec-query-structured-state",
    },
    // Search Queries (col-sq-competitors, canonical) <-> Competitors (col-comp-queries)
    {
      canonicalColumnId: "col-sq-competitors",
      fromRecordId: SEARCH_QUERY_ORCHESTRATION_RECORD_ID,
      toRecordId: "rec-comp-langgraph",
    },
    {
      canonicalColumnId: "col-sq-competitors",
      fromRecordId: SEARCH_QUERY_ORCHESTRATION_RECORD_ID,
      toRecordId: "rec-comp-crewai",
    },
    {
      canonicalColumnId: "col-sq-competitors",
      fromRecordId: "rec-query-budget-governance",
      toRecordId: "rec-comp-autogen",
    },
    ...extraEdges,
  ].filter(
    (edge) =>
      activeRecordIds.has(edge.fromRecordId) &&
      activeRecordIds.has(edge.toRecordId),
  );

  return { databases: allDatabases, records, edges };
}

/**
 * Shared route host rendering the real production Record Databases pages
 * across both company-prefixed (`/PAP/databases/*`) and unprefixed (`/databases/*`) routes.
 */
export function RecordsStorybookHost() {
  const databasesEl = createElement(RecordDatabases);
  const detailEl = createElement(RecordDetail);
  const pathRouteEl = createElement(RecordPathRoute);

  return createElement(
    "div",
    { className: "min-h-screen bg-background p-6 text-foreground" },
    createElement(
      Routes,
      null,
      createElement(
        Route,
        { path: "/:companyPrefix" },
        createElement(Route, { path: "databases", element: databasesEl }),
        createElement(Route, { path: "databases/item/:recordId", element: detailEl }),
        createElement(Route, { path: "databases/*", element: pathRouteEl }),
        createElement(Route, { path: "records", element: databasesEl }),
        createElement(Route, { path: "records/item/:recordId", element: detailEl }),
        createElement(Route, { path: "records/*", element: pathRouteEl }),
      ),
      createElement(Route, { path: "/databases", element: databasesEl }),
      createElement(Route, { path: "/databases/item/:recordId", element: detailEl }),
      createElement(Route, { path: "/databases/*", element: pathRouteEl }),
      createElement(Route, { path: "/records", element: databasesEl }),
      createElement(Route, { path: "/records/item/:recordId", element: detailEl }),
      createElement(Route, { path: "/records/*", element: pathRouteEl }),
    ),
  );
}

/**
 * Installs an interactive in-memory `/api/companies/:companyId/record-databases*`
 * and `/api/companies/:companyId/records*` fixture API backed by `@paperclipai/shared`
 * schema compilation, derived folder trees, bidirectional single-edge relations,
 * linked tasks, and revisioned Markdown documents.
 */
export function installRecordsStorybookFixtures(
  options: RecordsFixtureSeedOptions = {},
) {
  const store = buildInitialStore(options);
  let nextSequence = 100;
  const nextId = (prefix: string) => {
    nextSequence += 1;
    return `${prefix}-${nextSequence}`;
  };

  const assetsById = new Map<string, SeededRecordAssetMeta>(
    DEFAULT_SEEDED_RECORD_ASSETS.map((meta) => [meta.assetId, { ...meta }]),
  );
  const inlineAttachmentsByRecordId = new Map<string, RecordHydratedAttachment[]>();
  if (options.seedInlineMediaOnAutonomousPost) {
    inlineAttachmentsByRecordId.set(AUTONOMOUS_COMPANY_POST_RECORD_ID, [
      toHydratedAttachment(
        assetsById.get(SEEDED_ASSET_IDS.inlineNoteArchitectureImage)!,
        null,
        "att-inline-arch-img",
      ),
      toHydratedAttachment(
        assetsById.get(SEEDED_ASSET_IDS.inlineNoteHandoffVideo)!,
        null,
        "att-inline-handoff-video",
      ),
      toHydratedAttachment(
        assetsById.get(SEEDED_ASSET_IDS.inlineNoteChecklistPdf)!,
        null,
        "att-inline-checklist-pdf",
      ),
    ]);
  }

  if (options.privateDatabasePaths) {
    for (const [rawPath, spec] of Object.entries(options.privateDatabasePaths)) {
      const normalizedPath = rawPath.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
      const target = store.databases.find(
        (entry) => entry.database.path.toLowerCase() === normalizedPath,
      );
      if (!target) continue;
      target.database.accessMode = "restricted";
      target.permissions = (spec.grants ?? []).map((grant) => {
        const level = grant.level ?? "edit";
        return {
          id: nextId("db-perm"),
          companyId: RECORDS_STORYBOOK_COMPANY_ID,
          databaseId: target.database.id,
          principalType: grant.principalType,
          principalId: grant.principalId,
          canRead: true,
          canCreate: level !== "view",
          canUpdate: level !== "view",
          canDelete: level !== "view",
          canManageSchema: level === "manage",
          createdAt: BASE_TIMESTAMP,
          updatedAt: BASE_TIMESTAMP,
        };
      });
    }
  }

  const unreadablePathSet = new Set(
    (options.unreadableDatabasePaths ?? []).map((p) =>
      p.trim().toLowerCase().replace(/^\/+|\/+$/g, ""),
    ),
  );

  const isDatabaseReadable = (entry: StoredDatabaseEntry): boolean =>
    !unreadablePathSet.has(entry.database.path.toLowerCase());

  const computeEffectivePermissions = (
    entry: StoredDatabaseEntry,
  ): Record<RecordPermissionAction, boolean> => {
    if (!isDatabaseReadable(entry)) {
      return {
        read: false,
        create: false,
        update: false,
        delete: false,
        manage_schema: false,
      };
    }
    if (options.viewerRole === "view_only") {
      return {
        read: true,
        create: false,
        update: false,
        delete: false,
        manage_schema: false,
      };
    }
    return {
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    };
  };

  const findDbEntry = (rawRef: string, includeArchived = false): StoredDatabaseEntry | null => {
    const decoded = decodeURIComponent(rawRef).trim().toLowerCase().replace(/^\/+|\/+$/g, "");
    return (
      store.databases.find((entry) => {
        if (!includeArchived && entry.database.archivedAt != null) return false;
        return (
          entry.database.id.toLowerCase() === decoded ||
          entry.database.path.toLowerCase() === decoded
        );
      }) ?? null
    );
  };

  const countActiveRecords = (databaseId: string): number =>
    store.records.filter(
      (rec) => rec.databaseId === databaseId && rec.archivedAt == null,
    ).length;

  const hydrateDatabaseSummary = (entry: StoredDatabaseEntry): RecordDatabase => {
    const activeColumns = entry.columns.filter((col) => col.archivedAt == null);
    const defaultView =
      entry.views.find((v) => v.isDefault) ?? entry.views[0] ?? null;
    const activeRecordCount = countActiveRecords(entry.database.id);
    return {
      ...entry.database,
      columns: activeColumns,
      views: entry.views,
      defaultViewId: defaultView?.id ?? null,
      recordCount: activeRecordCount > 0 ? activeRecordCount : (entry.database.recordCount ?? 0),
      columnCount: activeColumns.length,
      effectivePermissions: computeEffectivePermissions(entry),
    };
  };

  const hydrateDatabaseDetail = (
    entry: StoredDatabaseEntry,
    includeArchivedColumns = false,
  ): RecordDatabaseDetail => {
    const activeColumns = entry.columns.filter((col) => col.archivedAt == null);
    const archivedColumns = entry.columns.filter((col) => col.archivedAt != null);
    const summary = hydrateDatabaseSummary(entry);
    return {
      ...summary,
      columns: includeArchivedColumns ? entry.columns : activeColumns,
      archivedColumns,
      views: entry.views,
      derivedJsonSchema: deriveRecordDatabaseJsonSchema(entry.database, activeColumns),
      recordCount: summary.recordCount ?? 0,
      permissions: entry.permissions,
      effectivePermissions: computeEffectivePermissions(entry),
    };
  };

  const buildRelationsByColumnId = (
    record: StoredRecordRow,
    dbEntry: StoredDatabaseEntry,
  ): Record<string, RecordHydratedRelationItem[]> => {
    const result: Record<string, RecordHydratedRelationItem[]> = {};
    for (const col of dbEntry.columns) {
      if (col.kind !== "relation" || col.archivedAt != null) continue;
      const canonicalColId = col.isCanonicalEdgeOwner
        ? col.id
        : col.pairedColumnId ?? col.id;
      const targetIds: string[] = [];

      if (col.isCanonicalEdgeOwner || (col.pairedColumnId && col.id === canonicalColId)) {
        for (const edge of store.edges) {
          if (edge.canonicalColumnId === canonicalColId && edge.fromRecordId === record.id) {
            targetIds.push(edge.toRecordId);
          }
        }
      } else {
        for (const edge of store.edges) {
          if (edge.canonicalColumnId === canonicalColId && edge.toRecordId === record.id) {
            targetIds.push(edge.fromRecordId);
          }
        }
      }

      const items: RecordHydratedRelationItem[] = [];
      for (const targetId of targetIds) {
        const targetRec = store.records.find(
          (r) => r.id === targetId && r.archivedAt == null,
        );
        if (!targetRec) continue;
        const targetDb = store.databases.find(
          (d) => d.database.id === targetRec.databaseId,
        );
        if (targetDb && !isDatabaseReadable(targetDb)) {
          items.push({
            id: targetRec.id,
            recordKey: null,
            title: "Private record",
            databaseId: targetRec.databaseId,
            redacted: true,
          });
        } else {
          items.push({
            id: targetRec.id,
            recordKey: targetRec.recordKey,
            title: targetRec.title,
            databaseId: targetRec.databaseId,
            databasePath: targetDb?.database.path,
          });
        }
      }
      result[col.id] = items;
    }
    return result;
  };

  const buildAttachmentsForRecord = (
    row: StoredRecordRow,
    activeCols: readonly RecordColumn[],
  ): {
    attachmentsByColumnId: Record<string, RecordHydratedAttachment[]>;
    allAttachments: RecordHydratedAttachment[];
  } => {
    const attachmentsByColumnId: Record<string, RecordHydratedAttachment[]> = {};
    const allAttachments: RecordHydratedAttachment[] = [];

    for (const col of activeCols) {
      if (col.kind !== "files") continue;
      const raw = row.rawValues[col.id];
      const ids = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string")
        : typeof raw === "string" && raw
          ? [raw]
          : [];
      const hydrated = ids
        .map((id) => assetsById.get(id))
        .filter((meta): meta is SeededRecordAssetMeta => Boolean(meta))
        .map((meta) => toHydratedAttachment(meta, col.id, `att-${row.id}-${col.id}-${meta.assetId}`));
      attachmentsByColumnId[col.id] = hydrated;
      allAttachments.push(...hydrated);
    }

    const inlineItems = inlineAttachmentsByRecordId.get(row.id) ?? [];
    allAttachments.push(...inlineItems);
    return { attachmentsByColumnId, allAttachments };
  };

  const hydrateRecord = (
    row: StoredRecordRow,
    includeBody = false,
  ): CompanyRecord => {
    const dbEntry = store.databases.find((d) => d.database.id === row.databaseId);
    const activeCols = (dbEntry?.columns ?? []).filter((c) => c.archivedAt == null);
    const relationsByColumnId = dbEntry ? buildRelationsByColumnId(row, dbEntry) : {};
    const { attachmentsByColumnId } = buildAttachmentsForRecord(row, activeCols);
    const properties = projectRecordPropertiesOutput(
      activeCols,
      row.rawValues,
      relationsByColumnId,
      attachmentsByColumnId,
    );
    const naturalKeyHash = dbEntry
      ? computeRecordNaturalKeyHash({
          useTitleInNaturalKey: dbEntry.database.useTitleInNaturalKey,
          naturalKeyColumnIds: dbEntry.database.naturalKeyColumnIds,
          title: row.title,
          values: row.rawValues,
          columns: activeCols,
        })
      : null;

    return {
      id: row.id,
      companyId: row.companyId,
      databaseId: row.databaseId,
      databasePath: dbEntry?.database.path,
      title: row.title,
      properties,
      rawValues: { ...row.rawValues },
      relationsByColumnId,
      attachmentsByColumnId,
      recordKey: row.recordKey,
      naturalKeyHash,
      documentId: row.document?.documentId ?? null,
      hasBody: Boolean(row.document?.body && row.document.body.trim().length > 0),
      ...(includeBody ? { body: row.document?.body ?? null } : {}),
      externalRef: row.externalRef,
      generation: row.generation,
      position: row.position,
      linkedIssueCount: row.linkedIssues.length,
      createdByUserId: row.createdByUserId,
      createdByAgentId: row.createdByAgentId,
      updatedByUserId: row.updatedByUserId,
      updatedByAgentId: row.updatedByAgentId,
      archivedAt: row.archivedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  };

  const hydrateRecordDetail = (row: StoredRecordRow): CompanyRecordDetail => {
    const dbEntry = store.databases.find((d) => d.database.id === row.databaseId);
    const activeCols = (dbEntry?.columns ?? []).filter((c) => c.archivedAt == null);
    const { allAttachments } = buildAttachmentsForRecord(row, activeCols);
    return {
      ...hydrateRecord(row, true),
      body: row.document?.body ?? null,
      document: row.document ? { ...row.document } : null,
      linkedIssues: row.linkedIssues.map((issue) => ({ ...issue })),
      attachments: allAttachments,
      databaseAccessMode: dbEntry?.database.accessMode,
      effectivePermissions: dbEntry ? computeEffectivePermissions(dbEntry) : undefined,
    };
  };

  const setRelationTargets = (
    sourceRow: StoredRecordRow,
    col: RecordColumn,
    targetRefs: readonly string[],
    mode: "replace" | "add" | "remove",
  ) => {
    if (col.kind !== "relation" || !col.relationTargetDatabaseId) return;
    const canonicalColId = col.isCanonicalEdgeOwner
      ? col.id
      : col.pairedColumnId ?? col.id;
    const isForward = col.isCanonicalEdgeOwner || col.id === canonicalColId;

    const resolvedTargetIds = targetRefs
      .map((ref) => {
        const clean = ref.trim().toLowerCase();
        const found = store.records.find(
          (r) =>
            r.databaseId === col.relationTargetDatabaseId &&
            r.archivedAt == null &&
            (r.id.toLowerCase() === clean ||
              r.recordKey?.toLowerCase() === clean ||
              r.title.toLowerCase() === clean),
        );
        return found?.id ?? null;
      })
      .filter((id): id is string => Boolean(id));

    if (mode === "replace") {
      store.edges = store.edges.filter((edge) => {
        if (edge.canonicalColumnId !== canonicalColId) return true;
        return isForward
          ? edge.fromRecordId !== sourceRow.id
          : edge.toRecordId !== sourceRow.id;
      });
    }

    if (mode === "remove") {
      const removeSet = new Set(resolvedTargetIds);
      store.edges = store.edges.filter((edge) => {
        if (edge.canonicalColumnId !== canonicalColId) return true;
        return isForward
          ? !(edge.fromRecordId === sourceRow.id && removeSet.has(edge.toRecordId))
          : !(edge.toRecordId === sourceRow.id && removeSet.has(edge.fromRecordId));
      });
      return;
    }

    if (col.config.cardinality === "one" && resolvedTargetIds.length > 0) {
      store.edges = store.edges.filter((edge) => {
        if (edge.canonicalColumnId !== canonicalColId) return true;
        return isForward
          ? edge.fromRecordId !== sourceRow.id
          : edge.toRecordId !== sourceRow.id;
      });
    }

    for (const targetId of resolvedTargetIds) {
      const fromRecordId = isForward ? sourceRow.id : targetId;
      const toRecordId = isForward ? targetId : sourceRow.id;
      const exists = store.edges.some(
        (e) =>
          e.canonicalColumnId === canonicalColId &&
          e.fromRecordId === fromRecordId &&
          e.toRecordId === toRecordId,
      );
      if (!exists) {
        store.edges.push({ canonicalColumnId: canonicalColId, fromRecordId, toRecordId });
      }
    }
  };

  const matchesFilterClause = (
    rec: CompanyRecord,
    dbEntry: StoredDatabaseEntry,
    clause: RecordFilterClause,
  ): boolean => {
    const col = dbEntry.columns.find(
      (c) => c.key === clause.field || c.id === clause.field,
    );
    let candidate: unknown;
    if (clause.field === "title") candidate = rec.title;
    else if (clause.field === "recordKey") candidate = rec.recordKey;
    else if (clause.field === "hasLinkedTasks") candidate = (rec.linkedIssueCount ?? 0) > 0;
    else if (clause.field === "createdAt") candidate = rec.createdAt;
    else if (clause.field === "updatedAt") candidate = rec.updatedAt;
    else if (col) {
      if (col.kind === "relation") {
        const items = rec.relationsByColumnId?.[col.id] ?? [];
        candidate = items.flatMap((i) =>
          [i.id, i.recordKey, i.title].filter((x): x is string => Boolean(x)),
        );
      } else {
        candidate = rec.properties[col.key];
      }
    } else {
      candidate = rec.properties[clause.field];
    }

    const isEmpty =
      candidate === null ||
      candidate === undefined ||
      candidate === "" ||
      (Array.isArray(candidate) && candidate.length === 0);

    if (clause.operator === "is_empty") return isEmpty;
    if (clause.operator === "is_not_empty") return !isEmpty;

    const target = clause.value;
    const candStr = String(candidate ?? "").toLowerCase();
    const targetStr = String(target ?? "").toLowerCase();

    switch (clause.operator) {
      case "eq":
        if (typeof candidate === "boolean") return candidate === Boolean(target);
        if (typeof candidate === "number") return candidate === Number(target);
        if (Array.isArray(candidate)) {
          return candidate.some((v) => String(v).toLowerCase() === targetStr);
        }
        return candStr === targetStr;
      case "neq":
        if (typeof candidate === "boolean") return candidate !== Boolean(target);
        if (typeof candidate === "number") return candidate !== Number(target);
        return candStr !== targetStr;
      case "contains":
        if (Array.isArray(candidate)) {
          return candidate.some((v) => String(v).toLowerCase().includes(targetStr));
        }
        return candStr.includes(targetStr);
      case "not_contains":
        if (Array.isArray(candidate)) {
          return !candidate.some((v) => String(v).toLowerCase().includes(targetStr));
        }
        return !candStr.includes(targetStr);
      case "in": {
        const list = Array.isArray(target)
          ? target.map((v) => String(v).toLowerCase())
          : targetStr.split(",").map((v) => v.trim());
        return list.includes(candStr);
      }
      case "not_in": {
        const list = Array.isArray(target)
          ? target.map((v) => String(v).toLowerCase())
          : targetStr.split(",").map((v) => v.trim());
        return !list.includes(candStr);
      }
      case "gt":
        return Number(candidate) > Number(target);
      case "gte":
        return Number(candidate) >= Number(target);
      case "lt":
        return Number(candidate) < Number(target);
      case "lte":
        return Number(candidate) <= Number(target);
      default:
        return true;
    }
  };

  const sortHydratedRecords = (
    list: CompanyRecord[],
    dbEntry: StoredDatabaseEntry,
    sorts: readonly RecordSortClause[],
  ): CompanyRecord[] => {
    const clauses =
      sorts.length > 0 ? sorts : [{ field: "position", direction: "asc" as const }];
    return list.slice().sort((a, b) => {
      for (const sort of clauses) {
        const dir = sort.direction === "desc" ? -1 : 1;
        const col = dbEntry.columns.find(
          (c) => c.key === sort.field || c.id === sort.field,
        );
        const readVal = (rec: CompanyRecord): string | number => {
          if (sort.field === "position") return rec.position;
          if (sort.field === "title") return rec.title.toLowerCase();
          if (sort.field === "recordKey") return (rec.recordKey ?? "").toLowerCase();
          if (sort.field === "createdAt") return rec.createdAt;
          if (sort.field === "updatedAt") return rec.updatedAt;
          const val = col ? rec.properties[col.key] : rec.properties[sort.field];
          if (typeof val === "number") return val;
          if (typeof val === "boolean") return val ? 1 : 0;
          return val == null ? "" : String(val).toLowerCase();
        };
        const va = readVal(a);
        const vb = readVal(b);
        if (va < vb) return -1 * dir;
        if (va > vb) return 1 * dir;
      }
      return a.position - b.position;
    });
  };

  const runRecordQuery = (
    dbEntry: StoredDatabaseEntry,
    query: QueryCompanyRecordsDto & { q?: string; status?: string },
  ) => {
    const hydrated = store.records
      .filter(
        (r) =>
          r.databaseId === dbEntry.database.id &&
          (query.includeArchived ? true : r.archivedAt == null),
      )
      .map((r) => hydrateRecord(r, Boolean(query.includeBody)));

    const searchNeedle = (query.search ?? query.q ?? "").trim().toLowerCase();
    const filtered = hydrated.filter((rec) => {
      if (query.status) {
        const recStatus = String(rec.properties.status ?? "").toLowerCase();
        if (recStatus !== query.status.trim().toLowerCase()) return false;
      }
      if (searchNeedle) {
        const propText = Object.values(rec.properties)
          .map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v ?? "")))
          .join(" ")
          .toLowerCase();
        const matched =
          rec.title.toLowerCase().includes(searchNeedle) ||
          (rec.recordKey?.toLowerCase().includes(searchNeedle) ?? false) ||
          propText.includes(searchNeedle);
        if (!matched) return false;
      }
      for (const clause of query.filters ?? []) {
        if (!matchesFilterClause(rec, dbEntry, clause)) return false;
      }
      return true;
    });

    const sorted = sortHydratedRecords(filtered, dbEntry, query.sorts ?? []);
    const limit = Math.min(200, Math.max(1, Number(query.limit ?? 100)));
    return {
      records: sorted.slice(0, limit),
      nextCursor: null,
      totalCount: sorted.length,
    };
  };

  const buildColumnsFromInputs = (
    databaseId: string,
    inputs: readonly CreateRecordColumnDto[],
    startPosition = 0,
  ): RecordColumn[] =>
    inputs.map((colDto, index) => {
      const colId = nextId("col");
      const key = slugifyRecordColumnKey(colDto.key || colDto.name);
      const optionsList = (colDto.config?.options ?? []).map((opt, optIdx) => {
        const optId = opt.id ?? nextId(`opt-${optIdx}`);
        const optKey = (opt.key ?? opt.label)
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "_");
        return colDto.kind === "status"
          ? makeStatusOpt(
              optId,
              optKey,
              opt.label,
              opt.group ?? "active",
              opt.tone ?? "info",
            )
          : makeSelectOpt(optId, optKey, opt.label, opt.tone ?? "neutral");
      });
      const defaultOpt =
        colDto.kind === "status"
          ? optionsList.find(
              (o) =>
                o.key === colDto.config?.defaultOptionKey ||
                o.id === colDto.config?.defaultOptionId,
            ) ?? optionsList[0]
          : undefined;

      const config: RecordColumnConfig = {
        ...(colDto.config?.multiline !== undefined
          ? { multiline: colDto.config.multiline }
          : {}),
        ...(colDto.config?.format ? { format: colDto.config.format } : {}),
        ...(colDto.config?.currencyCode
          ? { currencyCode: colDto.config.currencyCode }
          : {}),
        ...(colDto.config?.precision !== undefined
          ? { precision: colDto.config.precision }
          : {}),
        ...(colDto.config?.includeTime !== undefined
          ? { includeTime: colDto.config.includeTime }
          : {}),
        ...(colDto.config?.multiple !== undefined
          ? { multiple: colDto.config.multiple }
          : {}),
        ...(colDto.config?.cardinality
          ? { cardinality: colDto.config.cardinality }
          : {}),
        ...(optionsList.length > 0 ? { options: optionsList } : {}),
        ...(defaultOpt ? { defaultOptionId: defaultOpt.id } : {}),
      };

      return makeColumn(databaseId, startPosition + index, {
        id: colId,
        key,
        name: colDto.name.trim(),
        kind: colDto.kind,
        description: colDto.description ?? null,
        config,
        required: Boolean(colDto.required),
      });
    });

  const experimentalPayload = () =>
    instanceExperimentalSettingsSchema.parse({
      enableIsolatedWorkspaces: true,
    });

  const routes: FixtureRoute[] = [
    {
      path: "/api/instance/settings/experimental",
      state: "ready",
      read: () => experimentalPayload(),
    },
    {
      path: "/api/instance/settings",
      state: "ready",
      read: () => ({
        id: "00000000-0000-4000-8000-000000000001",
        defaultEnvironmentId: null,
        general: instanceGeneralSettingsSchema.parse({}),
        experimental: experimentalPayload(),
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: BASE_TIMESTAMP,
      }),
    },
    {
      path: "/api/companies",
      state: "ready",
      read: () => storybookCompanies,
    },
    {
      path: /^\/api\/companies\/[^/]+\/agents$/,
      state: "ready",
      read: () => storybookAgents,
    },
    {
      path: /^\/api\/companies\/[^/]+\/user-directory$/,
      state: "ready",
      read: () => ({
        users: [
          {
            principalId: "user-board",
            status: "active",
            user: {
              id: "user-board",
              email: "riley@paperclip.local",
              name: "Riley Board",
              image: null,
            },
          },
          {
            principalId: "user-product",
            status: "active",
            user: {
              id: "user-product",
              email: "morgan@paperclip.local",
              name: "Morgan Patel",
              image: null,
            },
          },
          {
            principalId: "user-design",
            status: "active",
            user: {
              id: "user-design",
              email: "jordan@paperclip.local",
              name: "Jordan Chen",
              image: null,
            },
          },
          {
            principalId: "user-ops",
            status: "active",
            user: {
              id: "user-ops",
              email: "maya@paperclip.local",
              name: "Maya Lin",
              image: null,
            },
          },
        ],
      }),
    },

    // List & Create Record Databases
    {
      path: /^\/api\/companies\/[^/]+\/record-databases$/,
      read: ({ method, url, body }) => {
        if (method === "POST") {
          const dto = body as unknown as CreateRecordDatabaseDto;
          const dbId = nextId("db");
          const normalizedPath = dto.path.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
          const columns = buildColumnsFromInputs(dbId, dto.columns ?? []);
          const statusCol = columns.find((c) => c.kind === "status");
          const views: RecordView[] = [
            {
              id: nextId("view"),
              companyId: RECORDS_STORYBOOK_COMPANY_ID,
              databaseId: dbId,
              name: "All records",
              layout: "table",
              groupByColumnId: null,
              filters: [],
              sorts: [{ field: "position", direction: "asc" }],
              visibleColumnIds: null,
              position: 0,
              isDefault: true,
              createdAt: BASE_TIMESTAMP,
              updatedAt: BASE_TIMESTAMP,
            },
            ...(statusCol
              ? [
                  {
                    id: nextId("view"),
                    companyId: RECORDS_STORYBOOK_COMPANY_ID,
                    databaseId: dbId,
                    name: "By status",
                    layout: "board" as const,
                    groupByColumnId: statusCol.id,
                    filters: [],
                    sorts: [{ field: "position", direction: "asc" as const }],
                    visibleColumnIds: null,
                    position: 1,
                    isDefault: false,
                    createdAt: BASE_TIMESTAMP,
                    updatedAt: BASE_TIMESTAMP,
                  },
                ]
              : []),
          ];
          const entry: StoredDatabaseEntry = {
            database: {
              id: dbId,
              companyId: RECORDS_STORYBOOK_COMPANY_ID,
              path: normalizedPath,
              name: dto.name.trim(),
              singularName: dto.singularName?.trim() || null,
              description: dto.description?.trim() || null,
              icon: dto.icon ?? null,
              instructions: dto.instructions?.trim() || null,
              useTitleInNaturalKey: Boolean(dto.useTitleInNaturalKey),
              naturalKeyColumnIds: dto.naturalKeyColumnIds ?? [],
              accessMode: dto.accessMode ?? "company_open",
              schemaVersion: 1,
              createdByUserId: "user-board",
              createdByAgentId: null,
              archivedAt: null,
              createdAt: BASE_TIMESTAMP,
              updatedAt: BASE_TIMESTAMP,
            },
            columns,
            views,
            permissions: [],
          };
          store.databases.push(entry);
          return hydrateDatabaseDetail(entry);
        }

        const includeArchived = url.searchParams.get("includeArchived") === "true";
        const prefix = url.searchParams.get("prefix");
        const activeEntries = store.databases.filter(
          (entry) =>
            isDatabaseReadable(entry) &&
            (includeArchived ? true : entry.database.archivedAt == null),
        );
        const allSummaries = activeEntries.map(hydrateDatabaseSummary);
        const filtered = prefix
          ? allSummaries.filter((db) => matchesRecordDatabasePrefix(db.path, prefix))
          : allSummaries;
        const privateFolderSet = new Set(
          (options.privateFolderPrefixes ?? []).map((p) =>
            p.trim().toLowerCase().replace(/^\/+|\/+$/g, ""),
          ),
        );
        const annotateFolderAccess = (
          nodes: ReturnType<typeof deriveRecordDatabaseFolders>,
          inheritedRestricted = false,
        ): ReturnType<typeof deriveRecordDatabaseFolders> =>
          nodes.map((node) => {
            const isRestricted =
              inheritedRestricted || privateFolderSet.has(node.path.toLowerCase());
            return {
              ...node,
              ...(isRestricted ? { accessMode: "restricted" as const } : {}),
              children: annotateFolderAccess(node.children, isRestricted),
            };
          });
        return {
          databases: filtered,
          folders: annotateFolderAccess(deriveRecordDatabaseFolders(allSummaries)),
        };
      },
    },

    // Get / Put Record Database Permissions
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)\/permissions$/,
      read: ({ method, url, body }) => {
        const rawRef = url.pathname.split("/").at(-2) ?? "";
        const entry = findDbEntry(rawRef, true);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }
        if (!isDatabaseReadable(entry)) {
          return Response.json({ error: "Permission denied" }, { status: 403 });
        }
        if (method === "PUT") {
          const dto = body as unknown as PutRecordDatabasePermissionsDto;
          if (dto.accessMode) {
            entry.database.accessMode = dto.accessMode;
            entry.database.updatedAt = BASE_TIMESTAMP;
          }
          entry.permissions = (dto.permissions ?? []).map((grant) => ({
            id: nextId("db-perm"),
            companyId: RECORDS_STORYBOOK_COMPANY_ID,
            databaseId: entry.database.id,
            principalType: grant.principalType,
            principalId: grant.principalId,
            canRead: grant.canRead ?? true,
            canCreate: grant.canCreate ?? true,
            canUpdate: grant.canUpdate ?? true,
            canDelete: grant.canDelete ?? true,
            canManageSchema: grant.canManageSchema ?? false,
            createdAt: BASE_TIMESTAMP,
            updatedAt: BASE_TIMESTAMP,
          }));
        }
        return {
          databaseId: entry.database.id,
          accessMode: entry.database.accessMode,
          permissions: entry.permissions,
          effectivePermissions: computeEffectivePermissions(entry),
        };
      },
    },

    // Bulk Folder Rename
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/folders\/rename$/,
      method: "POST",
      read: ({ body }) => {
        const fromPrefix = String(body.fromPrefix ?? "")
          .trim()
          .toLowerCase()
          .replace(/^\/+|\/+$/g, "");
        const toPrefix = String(body.toPrefix ?? "")
          .trim()
          .toLowerCase()
          .replace(/^\/+|\/+$/g, "");
        const moved: RecordDatabase[] = [];

        for (const entry of store.databases) {
          if (entry.database.archivedAt != null) continue;
          if (entry.database.path.startsWith(`${fromPrefix}/`)) {
            const suffix = entry.database.path.slice(fromPrefix.length);
            entry.database = {
              ...entry.database,
              path: `${toPrefix}${suffix}`,
              updatedAt: new Date().toISOString(),
            };
            moved.push(hydrateDatabaseSummary(entry));
          }
        }
        return {
          fromPrefix,
          toPrefix,
          movedCount: moved.length,
          databases: moved,
        };
      },
    },

    // Get / Update single Record Database
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)$/,
      read: ({ method, url, body }) => {
        const rawRef = url.pathname.split("/").at(-1) ?? "";
        const entry = findDbEntry(rawRef, true);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }
        if (method === "PATCH") {
          const dto = body as unknown as UpdateRecordDatabaseDto;
          entry.database = {
            ...entry.database,
            ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
            ...(dto.path !== undefined
              ? { path: dto.path.trim().toLowerCase().replace(/^\/+|\/+$/g, "") }
              : {}),
            ...(dto.singularName !== undefined ? { singularName: dto.singularName } : {}),
            ...(dto.description !== undefined ? { description: dto.description } : {}),
            ...(dto.instructions !== undefined ? { instructions: dto.instructions } : {}),
            ...(dto.accessMode !== undefined ? { accessMode: dto.accessMode } : {}),
            ...(dto.archived !== undefined
              ? { archivedAt: dto.archived ? BASE_TIMESTAMP : null }
              : {}),
            updatedAt: BASE_TIMESTAMP,
          };
        }
        return hydrateDatabaseDetail(
          entry,
          url.searchParams.get("includeArchivedColumns") === "true",
        );
      },
    },

    // Add Column (with automatic bidirectional relation pairing!)
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)\/columns$/,
      method: "POST",
      read: ({ url, body }) => {
        const rawRef = url.pathname.split("/").at(-2) ?? "";
        const entry = findDbEntry(rawRef);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }
        const dto = body as unknown as CreateRecordColumnDto;
        const [created] = buildColumnsFromInputs(
          entry.database.id,
          [dto],
          entry.columns.length,
        );
        if (!created) {
          return Response.json({ error: "Invalid column definition" }, { status: 400 });
        }

        let pairedColumn: RecordColumn | null = null;
        if (dto.kind === "relation") {
          const targetRef =
            dto.relationTargetDatabaseId ?? dto.relationTargetDatabase ?? entry.database.id;
          const targetEntry = findDbEntry(targetRef) ?? entry;
          const reverseName =
            dto.reverseColumnName?.trim() ||
            (targetEntry.database.id === entry.database.id
              ? `Related ${created.name}`
              : entry.database.name);
          const reverseKey = slugifyRecordColumnKey(
            dto.reverseColumnKey?.trim() || reverseName,
          );
          const pairedId = nextId("col-paired");

          created.relationTargetDatabaseId = targetEntry.database.id;
          created.relationTargetDatabasePath = targetEntry.database.path;
          created.relationTargetDatabaseName = targetEntry.database.name;
          created.pairedColumnId = pairedId;
          created.pairedColumnKey = reverseKey;
          created.isCanonicalEdgeOwner = true;
          created.config = { cardinality: dto.config?.cardinality ?? "many" };

          pairedColumn = makeColumn(targetEntry.database.id, targetEntry.columns.length, {
            id: pairedId,
            key: reverseKey,
            name: reverseName,
            kind: "relation",
            config: { cardinality: dto.reverseCardinality ?? "many" },
            relationTargetDatabaseId: entry.database.id,
            relationTargetDatabasePath: entry.database.path,
            relationTargetDatabaseName: entry.database.name,
            pairedColumnId: created.id,
            pairedColumnKey: created.key,
            isCanonicalEdgeOwner: false,
          });

          entry.columns.push(created);
          targetEntry.columns.push(pairedColumn);
          targetEntry.database.schemaVersion += 1;
        } else {
          entry.columns.push(created);
        }

        entry.database.schemaVersion += 1;
        return {
          column: created,
          pairedColumn,
          database: hydrateDatabaseDetail(entry),
        };
      },
    },

    // Update / Archive Column
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)\/columns\/([^/]+)$/,
      method: "PATCH",
      read: ({ url, body }) => {
        const parts = url.pathname.split("/");
        const rawDbRef = parts.at(-3) ?? "";
        const rawColRef = decodeURIComponent(parts.at(-1) ?? "");
        const entry = findDbEntry(rawDbRef);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }
        const col = entry.columns.find(
          (c) => c.id === rawColRef || c.key === rawColRef,
        );
        if (!col) {
          return Response.json({ error: "Column not found" }, { status: 404 });
        }
        const dto = body as unknown as UpdateRecordColumnDto;
        if (dto.name !== undefined) col.name = dto.name.trim();
        if (dto.key !== undefined) col.key = slugifyRecordColumnKey(dto.key);
        if (dto.description !== undefined) col.description = dto.description;
        if (dto.required !== undefined) col.required = dto.required;
        if (dto.archived !== undefined) {
          col.archivedAt = dto.archived ? BASE_TIMESTAMP : null;
          if (col.pairedColumnId) {
            for (const otherDb of store.databases) {
              const paired = otherDb.columns.find((c) => c.id === col.pairedColumnId);
              if (paired) paired.archivedAt = col.archivedAt;
            }
          }
        }
        entry.database.schemaVersion += 1;
        return {
          column: col,
          database: hydrateDatabaseDetail(entry),
        };
      },
    },

    // Views CRUD
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)\/views$/,
      read: ({ method, url, body }) => {
        const rawRef = url.pathname.split("/").at(-2) ?? "";
        const entry = findDbEntry(rawRef);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }
        if (method === "POST") {
          const dto = body as unknown as CreateRecordViewDto;
          const groupCol = dto.groupByColumnId
            ? entry.columns.find((c) => c.id === dto.groupByColumnId)
            : dto.groupByColumn
              ? entry.columns.find((c) => c.key === dto.groupByColumn || c.id === dto.groupByColumn)
              : null;
          const view: RecordView = {
            id: nextId("view"),
            companyId: RECORDS_STORYBOOK_COMPANY_ID,
            databaseId: entry.database.id,
            name: dto.name.trim(),
            layout: dto.layout ?? "table",
            groupByColumnId: groupCol?.id ?? dto.groupByColumnId ?? null,
            filters: dto.filters ?? [],
            sorts: dto.sorts ?? [{ field: "position", direction: "asc" }],
            visibleColumnIds: dto.visibleColumnIds ?? null,
            position: entry.views.length,
            isDefault: Boolean(dto.isDefault),
            createdAt: BASE_TIMESTAMP,
            updatedAt: BASE_TIMESTAMP,
          };
          entry.views.push(view);
          return view;
        }
        return { views: entry.views };
      },
    },
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)\/views\/([^/]+)$/,
      read: ({ method, url, body }) => {
        const parts = url.pathname.split("/");
        const rawDbRef = parts.at(-3) ?? "";
        const viewId = decodeURIComponent(parts.at(-1) ?? "");
        const entry = findDbEntry(rawDbRef);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }
        if (method === "DELETE") {
          entry.views = entry.views.filter((v) => v.id !== viewId);
          return { deleted: true, id: viewId };
        }
        const existing = entry.views.find((v) => v.id === viewId);
        if (!existing) {
          return Response.json({ error: "View not found" }, { status: 404 });
        }
        const patch = (body ?? {}) as Partial<RecordView>;
        const mergedSettings =
          patch.settings !== undefined
            ? { ...(existing.settings ?? {}), ...patch.settings }
            : existing.settings;
        Object.assign(existing, patch, {
          ...(mergedSettings !== undefined ? { settings: mergedSettings } : {}),
          updatedAt: BASE_TIMESTAMP,
        });
        return existing;
      },
    },

    // List & Create Records
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)\/records$/,
      read: ({ method, url, body }) => {
        const rawRef = url.pathname.split("/").at(-2) ?? "";
        const entry = findDbEntry(rawRef);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }

        if (method === "POST") {
          const dto = body as unknown as CreateCompanyRecordDto;
          const activeCols = entry.columns.filter((c) => c.archivedAt == null);
          const normalized = normalizeRecordPropertiesInput(
            activeCols,
            dto.properties ?? {},
            { mode: "create" },
          );
          if (!normalized.ok) {
            return Response.json(
              { error: normalized.errors[0]?.message ?? "Invalid record properties" },
              { status: 400 },
            );
          }

          const newId = nextId("rec");
          const hasDoc = Boolean(dto.body && dto.body.trim().length > 0);
          const row: StoredRecordRow = {
            id: newId,
            companyId: RECORDS_STORYBOOK_COMPANY_ID,
            databaseId: entry.database.id,
            title: dto.title.trim(),
            rawValues: normalized.values,
            recordKey: dto.recordKey?.trim() || null,
            document: hasDoc
              ? {
                  documentId: nextId("doc"),
                  format: "markdown",
                  body: dto.body!,
                  latestRevisionId: nextId("rev"),
                  latestRevisionNumber: 1,
                  updatedAt: BASE_TIMESTAMP,
                  updatedByUserId: "user-board",
                  updatedByAgentId: null,
                }
              : null,
            linkedIssues: [],
            externalRef: dto.externalRef ?? null,
            generation: 1,
            position: countActiveRecords(entry.database.id),
            createdByUserId: "user-board",
            createdByAgentId: null,
            updatedByUserId: "user-board",
            updatedByAgentId: null,
            archivedAt: null,
            createdAt: BASE_TIMESTAMP,
            updatedAt: BASE_TIMESTAMP,
          };
          store.records.push(row);

          for (const [colId, relOp] of Object.entries(normalized.relations)) {
            const col = activeCols.find((c) => c.id === colId);
            if (col && relOp.mode === "replace") {
              setRelationTargets(row, col, relOp.targets, "replace");
            }
          }
          return hydrateRecordDetail(row);
        }

        return runRecordQuery(entry, {
          q: url.searchParams.get("q") ?? undefined,
          search: url.searchParams.get("search") ?? undefined,
          status: url.searchParams.get("status") ?? undefined,
          includeBody: url.searchParams.get("includeBody") === "true",
          includeArchived: url.searchParams.get("includeArchived") === "true",
          limit: url.searchParams.get("limit")
            ? Number(url.searchParams.get("limit"))
            : undefined,
        });
      },
    },

    // Structured Query Records
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)\/records\/query$/,
      method: "POST",
      read: ({ url, body }) => {
        const rawRef = url.pathname.split("/").at(-3) ?? "";
        const entry = findDbEntry(rawRef);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }
        return runRecordQuery(entry, body as unknown as QueryCompanyRecordsDto);
      },
    },

    // Idempotent Upsert Record
    {
      path: /^\/api\/companies\/[^/]+\/record-databases\/([^/]+)\/records\/upsert$/,
      method: "POST",
      read: ({ url, body }) => {
        const rawRef = url.pathname.split("/").at(-3) ?? "";
        const entry = findDbEntry(rawRef);
        if (!entry) {
          return Response.json({ error: "Record database not found" }, { status: 404 });
        }
        const dto = body as unknown as UpsertCompanyRecordDto;
        const existing = store.records.find(
          (r) =>
            r.databaseId === entry.database.id &&
            r.archivedAt == null &&
            ((dto.id && r.id === dto.id) ||
              (dto.recordKey && r.recordKey === dto.recordKey) ||
              (entry.database.useTitleInNaturalKey &&
                r.title.toLowerCase() === dto.title.trim().toLowerCase())),
        );
        const activeCols = entry.columns.filter((c) => c.archivedAt == null);
        const normalized = normalizeRecordPropertiesInput(
          activeCols,
          dto.properties ?? {},
          { mode: existing ? "patch" : "create" },
        );
        if (!normalized.ok) {
          return Response.json(
            { error: normalized.errors[0]?.message ?? "Invalid record properties" },
            { status: 400 },
          );
        }

        if (existing) {
          existing.title = dto.title.trim();
          existing.rawValues = mergeNormalizedRecordValues(
            existing.rawValues,
            normalized.values,
          );
          existing.generation += 1;
          existing.updatedAt = BASE_TIMESTAMP;
          return { record: hydrateRecordDetail(existing), created: false };
        }

        const createdRow: StoredRecordRow = {
          id: nextId("rec"),
          companyId: RECORDS_STORYBOOK_COMPANY_ID,
          databaseId: entry.database.id,
          title: dto.title.trim(),
          rawValues: normalized.values,
          recordKey: dto.recordKey?.trim() || null,
          document: null,
          linkedIssues: [],
          externalRef: dto.externalRef ?? null,
          generation: 1,
          position: countActiveRecords(entry.database.id),
          createdByUserId: "user-board",
          createdByAgentId: null,
          updatedByUserId: "user-board",
          updatedByAgentId: null,
          archivedAt: null,
          createdAt: BASE_TIMESTAMP,
          updatedAt: BASE_TIMESTAMP,
        };
        store.records.push(createdRow);
        return { record: hydrateRecordDetail(createdRow), created: true };
      },
    },

    // Get / Patch Single Record Detail
    {
      path: /^\/api\/companies\/[^/]+\/records\/([^/]+)$/,
      read: ({ method, url, body }) => {
        const recordId = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
        const row = store.records.find((r) => r.id === recordId);
        if (!row) {
          return Response.json({ error: "Record not found" }, { status: 404 });
        }

        if (method === "PATCH") {
          const dto = body as unknown as UpdateCompanyRecordDto;
          if (
            options.simulateGenerationConflict ||
            (dto.expectedGeneration !== undefined &&
              dto.expectedGeneration !== row.generation)
          ) {
            return Response.json(
              {
                error: "record_generation_conflict",
                record: hydrateRecordDetail(row),
              },
              { status: 409 },
            );
          }

          const entry = store.databases.find((d) => d.database.id === row.databaseId);
          const activeCols = (entry?.columns ?? []).filter((c) => c.archivedAt == null);

          if (dto.title !== undefined) row.title = dto.title.trim();
          if (dto.recordKey !== undefined) row.recordKey = dto.recordKey?.trim() || null;
          if (dto.archived !== undefined) {
            row.archivedAt = dto.archived ? BASE_TIMESTAMP : null;
          }

          if (dto.properties) {
            const normalized = normalizeRecordPropertiesInput(
              activeCols,
              dto.properties,
              { mode: "patch" },
            );
            if (!normalized.ok) {
              return Response.json(
                { error: normalized.errors[0]?.message ?? "Invalid record properties" },
                { status: 400 },
              );
            }
            row.rawValues = mergeNormalizedRecordValues(row.rawValues, normalized.values);
            for (const [colId, relOp] of Object.entries(normalized.relations)) {
              const col = activeCols.find((c) => c.id === colId);
              if (!col) continue;
              if (relOp.mode === "replace") {
                setRelationTargets(row, col, relOp.targets, "replace");
              } else {
                if (relOp.remove.length > 0) {
                  setRelationTargets(row, col, relOp.remove, "remove");
                }
                if (relOp.add.length > 0) {
                  setRelationTargets(row, col, relOp.add, "add");
                }
              }
            }
          }

          row.generation += 1;
          row.updatedAt = BASE_TIMESTAMP;
        }

        return hydrateRecordDetail(row);
      },
    },

    // Put Record Markdown Document Body
    {
      path: /^\/api\/companies\/[^/]+\/records\/([^/]+)\/document$/,
      method: "PUT",
      read: ({ url, body }) => {
        const recordId = decodeURIComponent(url.pathname.split("/").at(-2) ?? "");
        const row = store.records.find((r) => r.id === recordId);
        if (!row) {
          return Response.json({ error: "Record not found" }, { status: 404 });
        }
        if (options.simulateGenerationConflict) {
          return Response.json({ error: "record_generation_conflict" }, { status: 409 });
        }
        const nextBody = String(body.body ?? "");
        const nextRev = (row.document?.latestRevisionNumber ?? 0) + 1;
        const doc: RecordDocumentSummary = {
          documentId: row.document?.documentId ?? nextId("doc"),
          format: "markdown",
          body: nextBody,
          latestRevisionId: nextId("rev"),
          latestRevisionNumber: nextRev,
          updatedAt: BASE_TIMESTAMP,
          updatedByUserId: "user-board",
          updatedByAgentId: null,
        };
        row.document = doc;
        row.generation += 1;
        row.updatedAt = BASE_TIMESTAMP;
        return {
          record: hydrateRecordDetail(row),
          document: doc,
        };
      },
    },

    // Link / Unlink Bidirectional Relations
    {
      path: /^\/api\/companies\/[^/]+\/records\/([^/]+)\/relations$/,
      read: ({ method, url, body }) => {
        const recordId = decodeURIComponent(url.pathname.split("/").at(-2) ?? "");
        const row = store.records.find((r) => r.id === recordId);
        if (!row) {
          return Response.json({ error: "Record not found" }, { status: 404 });
        }
        const entry = store.databases.find((d) => d.database.id === row.databaseId);
        const colRef = String(body.column ?? "");
        const col = entry?.columns.find(
          (c) => (c.key === colRef || c.id === colRef) && c.archivedAt == null,
        );
        if (!col || col.kind !== "relation") {
          return Response.json({ error: "Relation column not found" }, { status: 404 });
        }
        const targetRecords = Array.isArray(body.targetRecords)
          ? body.targetRecords.map(String)
          : [];
        setRelationTargets(
          row,
          col,
          targetRecords,
          method === "DELETE" ? "remove" : "add",
        );
        row.generation += 1;
        row.updatedAt = BASE_TIMESTAMP;
        return hydrateRecordDetail(row);
      },
    },

    // Link Task to Record
    {
      path: /^\/api\/companies\/[^/]+\/records\/([^/]+)\/issues$/,
      method: "POST",
      read: ({ url, body }) => {
        const recordId = decodeURIComponent(url.pathname.split("/").at(-2) ?? "");
        const row = store.records.find((r) => r.id === recordId);
        if (!row) {
          return Response.json({ error: "Record not found" }, { status: 404 });
        }
        const rawIssueRef = String(body.issueId ?? "").trim().toUpperCase();
        const known = KNOWN_TASKS[rawIssueRef];
        const relationship =
          (body.relationship as RecordIssueLinkRelationship | undefined) ?? "related";
        const issueId = known?.issueId ?? `issue-${rawIssueRef.toLowerCase()}`;
        const identifier = known?.identifier ?? rawIssueRef;
        if (!row.linkedIssues.some((l) => l.issueId === issueId || l.identifier === identifier)) {
          row.linkedIssues.push({
            linkId: nextId("link"),
            issueId,
            identifier,
            title:
              known?.title ??
              `Follow-up verification and execution for ${identifier}`,
            status: known?.status ?? "todo",
            assigneeAgentId: known?.assigneeAgentId ?? "agent-codex",
            assigneeUserId: null,
            relationship,
            note: body.note ? String(body.note) : null,
            createdAt: BASE_TIMESTAMP,
          });
        }
        row.generation += 1;
        return hydrateRecordDetail(row);
      },
    },

    // Unlink Task from Record
    {
      path: /^\/api\/companies\/[^/]+\/records\/([^/]+)\/issues\/([^/]+)$/,
      method: "DELETE",
      read: ({ url }) => {
        const parts = url.pathname.split("/");
        const recordId = decodeURIComponent(parts.at(-3) ?? "");
        const issueId = decodeURIComponent(parts.at(-1) ?? "");
        const row = store.records.find((r) => r.id === recordId);
        if (!row) {
          return Response.json({ error: "Record not found" }, { status: 404 });
        }
        row.linkedIssues = row.linkedIssues.filter(
          (l) => l.issueId !== issueId && l.identifier !== issueId,
        );
        row.generation += 1;
        return hydrateRecordDetail(row);
      },
    },

    // Upload File / Image / Video Attachment to Record
    {
      path: /^\/api\/companies\/[^/]+\/records\/([^/]+)\/attachments$/,
      method: "POST",
      read: ({ url, body, formData }) => {
        const recordId = decodeURIComponent(url.pathname.split("/").at(-2) ?? "");
        const row = store.records.find((r) => r.id === recordId);
        if (!row) {
          return Response.json({ error: "Record not found" }, { status: 404 });
        }
        const entry = store.databases.find((d) => d.database.id === row.databaseId);
        const rawFile = formData?.get("file") ?? body.file;
        if (!(typeof File !== "undefined" && rawFile instanceof File)) {
          return Response.json({ error: "Missing file field 'file'" }, { status: 400 });
        }

        const rawCol = formData?.get("column") ?? body.column;
        const colRef = typeof rawCol === "string" && rawCol.trim() ? rawCol.trim() : null;
        const targetCol = colRef
          ? entry?.columns.find(
              (c) =>
                (c.id === colRef || c.key === colRef.toLowerCase()) &&
                c.archivedAt == null,
            )
          : null;
        if (colRef && (!targetCol || targetCol.kind !== "files")) {
          return Response.json({ error: "Files column not found" }, { status: 400 });
        }

        nextSequence += 1;
        const suffix = String(nextSequence).padStart(12, "0");
        const assetId = `22222222-2222-4222-8222-${suffix}`;
        const meta = createUploadedFixtureAssetMeta({
          assetId,
          file: rawFile,
          forInlineMarkdown: !targetCol,
          timestamp: BASE_TIMESTAMP,
        });
        assetsById.set(assetId, meta);
        const attachment = toHydratedAttachment(meta, targetCol?.id ?? null);

        if (targetCol) {
          const prevRaw = row.rawValues[targetCol.id];
          const prevIds = Array.isArray(prevRaw)
            ? prevRaw.filter((v): v is string => typeof v === "string")
            : [];
          row.rawValues[targetCol.id] =
            targetCol.config?.multiple === false ? [assetId] : [...prevIds, assetId];
          row.generation += 1;
          row.updatedAt = BASE_TIMESTAMP;
        } else {
          const list = inlineAttachmentsByRecordId.get(row.id) ?? [];
          list.push(attachment);
          inlineAttachmentsByRecordId.set(row.id, list);
        }

        return Response.json(
          {
            attachment,
            record: hydrateRecordDetail(row),
          },
          { status: 201 },
        );
      },
    },

    // Remove Attachment from Record
    {
      path: /^\/api\/companies\/[^/]+\/records\/([^/]+)\/attachments\/([^/]+)$/,
      method: "DELETE",
      read: ({ url }) => {
        const parts = url.pathname.split("/");
        const recordId = decodeURIComponent(parts.at(-3) ?? "");
        const assetId = decodeURIComponent(parts.at(-1) ?? "");
        const row = store.records.find((r) => r.id === recordId);
        if (!row) {
          return Response.json({ error: "Record not found" }, { status: 404 });
        }
        const entry = store.databases.find((d) => d.database.id === row.databaseId);
        const colRef = url.searchParams.get("column")?.trim() || null;
        const fileCols = (entry?.columns ?? []).filter(
          (c) => c.archivedAt == null && c.kind === "files",
        );
        const colsToUpdate = colRef
          ? fileCols.filter((c) => c.id === colRef || c.key === colRef.toLowerCase())
          : fileCols;

        let changed = false;
        for (const col of colsToUpdate) {
          const prevRaw = row.rawValues[col.id];
          const prevIds = Array.isArray(prevRaw)
            ? prevRaw.filter((v): v is string => typeof v === "string")
            : [];
          const nextIds = prevIds.filter((id) => id !== assetId);
          if (nextIds.length !== prevIds.length) {
            changed = true;
            if (nextIds.length === 0) {
              delete row.rawValues[col.id];
            } else {
              row.rawValues[col.id] = nextIds;
            }
          }
        }
        if (!colRef) {
          const inline = inlineAttachmentsByRecordId.get(row.id) ?? [];
          inlineAttachmentsByRecordId.set(
            row.id,
            inline.filter((item) => item.assetId !== assetId),
          );
        }
        if (changed) {
          row.generation += 1;
          row.updatedAt = BASE_TIMESTAMP;
        }
        return hydrateRecordDetail(row);
      },
    },

    {
      path: /^\/api\/companies\/[^/]+\/skills$/,
      method: "GET",
      read: () => [],
    },
    {
      path: /^\/api\/companies\/[^/]+\/routines$/,
      method: "GET",
      read: () => [],
    },
    {
      path: "/api/workspace-preferences/me",
      method: "GET",
      read: () => ({ workspaceMode: "classic" }),
    },
  ];

  return prepareFixtureApi(routes, options.state ?? "ready");
}

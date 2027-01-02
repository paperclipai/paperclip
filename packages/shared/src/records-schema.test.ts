import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createInMemoryPaperclipBackend,
  paperclip,
} from "./sdk/index.js";
import { matchesMemoryRecordClause } from "./sdk/records.js";
import {
  canonicalizeRecordViewFilters,
  computeRecordNaturalKeyHash,
  deriveRecordDatabaseFolders,
  deriveRecordDatabaseJsonSchema,
  findRecordDatabasePathCollision,
  flattenRecordDatabaseFolders,
  isRecordIdFilterField,
  mergeNormalizedRecordValues,
  normalizeRecordPropertiesInput,
  projectRecordPropertiesOutput,
  projectRecordViewFilters,
  resolveBuiltinRecordIdFilterField,
  sha256Hex,
  type RecordSchemaColumnLike,
} from "./records-schema.js";
import {
  RECORD_DATABASE_PATH_REGEX,
  createRecordColumnSchema,
  createRecordDatabaseSchema,
  matchesRecordDatabasePrefix,
  mergeRecordAttachmentMetadata,
  normalizeRecordAttachmentMetadata,
  normalizeRecordDatabasePath,
  normalizeRecordDatabasePrefix,
  recordAttachmentMetadataSchema,
  recordFilterClauseSchema,
  recordViewSettingsSchema,
  renameRecordDatabaseFolderSchema,
  slugifyRecordColumnKey,
  updateCompanyRecordSchema,
  updateRecordAttachmentMetadataSchema,
} from "./validators/records.js";

const SAMPLE_COLUMNS: RecordSchemaColumnLike[] = [
  {
    id: "00000000-0000-0000-0000-000000000101",
    key: "status",
    name: "Status",
    kind: "status",
    required: true,
    position: 0,
    config: {
      defaultOptionId: "opt_status_candidate",
      options: [
        { id: "opt_status_candidate", key: "candidate", label: "Candidate", group: "not_started" },
        { id: "opt_status_tracking", key: "tracking", label: "Actively Tracking", group: "active" },
        { id: "opt_status_won", key: "won", label: "Top 3 Won", group: "done" },
      ],
    },
  },
  {
    id: "00000000-0000-0000-0000-000000000102",
    key: "intent",
    name: "Search Intent",
    kind: "select",
    required: false,
    position: 1,
    config: {
      options: [
        { id: "opt_intent_info", key: "informational", label: "Informational" },
        { id: "opt_intent_comm", key: "commercial", label: "Commercial Intent" },
      ],
    },
  },
  {
    id: "00000000-0000-0000-0000-000000000103",
    key: "tags",
    name: "Tags",
    kind: "multi_select",
    required: false,
    position: 2,
    config: {
      options: [
        { id: "opt_tag_ai", key: "ai", label: "AI Agents" },
        { id: "opt_tag_oss", key: "oss", label: "Open Source" },
      ],
    },
  },
  {
    id: "00000000-0000-0000-0000-000000000104",
    key: "volume",
    name: "Monthly Volume",
    kind: "number",
    required: true,
    position: 3,
    config: { format: "integer" },
  },
  {
    id: "00000000-0000-0000-0000-000000000105",
    key: "featured",
    name: "Featured",
    kind: "boolean",
    required: false,
    position: 4,
  },
  {
    id: "00000000-0000-0000-0000-000000000106",
    key: "target_url",
    name: "Target URL",
    kind: "url",
    required: false,
    position: 5,
  },
  {
    id: "00000000-0000-0000-0000-000000000107",
    key: "owner_email",
    name: "Owner Email",
    kind: "email",
    required: false,
    position: 6,
  },
  {
    id: "00000000-0000-0000-0000-000000000108",
    key: "publish_date",
    name: "Publish Date",
    kind: "date",
    required: false,
    position: 7,
    config: { includeTime: false },
  },
  {
    id: "00000000-0000-0000-0000-000000000109",
    key: "owner_agent",
    name: "Owner Agent",
    kind: "agent",
    required: false,
    position: 8,
    config: { multiple: false },
  },
  {
    id: "00000000-0000-0000-0000-000000000110",
    key: "reviewers",
    name: "Reviewers",
    kind: "user",
    required: false,
    position: 9,
    config: { multiple: true },
  },
  {
    id: "00000000-0000-0000-0000-000000000111",
    key: "blog_posts",
    name: "Blog Posts",
    kind: "relation",
    required: false,
    position: 10,
    relationTargetDatabaseId: "00000000-0000-0000-0000-000000000999",
    config: { cardinality: "many" },
  },
  {
    id: "00000000-0000-0000-0000-000000000112",
    key: "primary_post",
    name: "Primary Post",
    kind: "relation",
    required: false,
    position: 11,
    relationTargetDatabaseId: "00000000-0000-0000-0000-000000000999",
    config: { cardinality: "one" },
  },
  {
    id: "00000000-0000-0000-0000-000000000113",
    key: "serp_snapshot",
    name: "SERP Snapshot",
    kind: "json",
    required: false,
    position: 12,
  },
  {
    id: "00000000-0000-0000-0000-000000000114",
    key: "notes",
    name: "Notes",
    kind: "text",
    required: false,
    position: 13,
    config: { multiline: true },
  },
  {
    id: "00000000-0000-0000-0000-000000000199",
    key: "retired_metric",
    name: "Retired Metric",
    kind: "number",
    required: false,
    position: 99,
    archivedAt: "2026-12-11T00:00:00.000Z",
  },
];

describe("Record Database slash-paths and validators", () => {
  it("validates exact paths, max 4 segments, and disallows reserved root segment item", () => {
    expect(RECORD_DATABASE_PATH_REGEX.test("competitors")).toBe(true);
    expect(RECORD_DATABASE_PATH_REGEX.test("aeo/search-queries")).toBe(true);
    expect(RECORD_DATABASE_PATH_REGEX.test("aeo/content/q4/blog_posts")).toBe(true);
    expect(RECORD_DATABASE_PATH_REGEX.test("/aeo")).toBe(false);
    expect(RECORD_DATABASE_PATH_REGEX.test("aeo/")).toBe(false);

    expect(normalizeRecordDatabasePath("  AEO/Search-Queries ")).toEqual({
      path: "aeo/search-queries",
      isSubtreePrefix: false,
      segments: ["aeo", "search-queries"],
    });

    expect(() => normalizeRecordDatabasePath("aeo/")).toThrow(/trailing '\/'/);
    expect(() => normalizeRecordDatabasePath("a/b/c/d/e")).toThrow(/at most 4 segments/);
    expect(() => normalizeRecordDatabasePath("item")).toThrow(/reserved/);
    expect(() => normalizeRecordDatabasePath("item/competitors")).toThrow(/reserved/);
    // Non-root "item" segment is allowed
    expect(normalizeRecordDatabasePath("aeo/item").path).toBe("aeo/item");
  });

  it("normalizes subtree query prefixes with trailing slashes and matches paths", () => {
    const subtree = normalizeRecordDatabasePrefix(" AEO/ ");
    expect(subtree).toEqual({
      path: "aeo",
      prefix: "aeo",
      isSubtreePrefix: true,
      segments: ["aeo"],
    });
    expect(matchesRecordDatabasePrefix("aeo/competitors", subtree)).toBe(true);
    expect(matchesRecordDatabasePrefix("aeo", subtree)).toBe(false);
    expect(matchesRecordDatabasePrefix("aeo-other/competitors", subtree)).toBe(false);

    const nonTrailing = normalizeRecordDatabasePrefix("aeo");
    expect(nonTrailing.isSubtreePrefix).toBe(false);
    expect(matchesRecordDatabasePrefix("aeo", nonTrailing)).toBe(true);
    expect(matchesRecordDatabasePrefix("aeo/competitors", nonTrailing)).toBe(true);
    expect(() => normalizeRecordDatabasePrefix("item/")).toThrow(/reserved/);
  });

  it("validates database, folder rename, column, filter, and record update schemas", () => {
    expect(slugifyRecordColumnKey("Est. Monthly Volume!")).toBe("est_monthly_volume");
    expect(slugifyRecordColumnKey("2026 Rank")).toBe("col_2026_rank");

    const dbParsed = createRecordDatabaseSchema.parse({
      path: "AEO/Competitors",
      name: "Competitors",
    });
    expect(dbParsed.path).toBe("aeo/competitors");

    expect(
      renameRecordDatabaseFolderSchema.parse({ fromPrefix: "aeo/", toPrefix: "growth" }),
    ).toEqual({ fromPrefix: "aeo", toPrefix: "growth" });
    expect(
      renameRecordDatabaseFolderSchema.safeParse({ fromPrefix: "aeo", toPrefix: "aeo/" }).success,
    ).toBe(false);

    // Relation columns require target database; non-relation columns reject relation options
    expect(
      createRecordColumnSchema.safeParse({ name: "Related", kind: "relation" }).success,
    ).toBe(false);
    expect(
      createRecordColumnSchema.safeParse({
        name: "Related",
        kind: "relation",
        relationTargetDatabase: "aeo/search-queries",
      }).success,
    ).toBe(true);
    expect(
      createRecordColumnSchema.safeParse({
        name: "Plain",
        kind: "text",
        relationTargetDatabase: "aeo/search-queries",
      }).success,
    ).toBe(false);

    expect(
      recordFilterClauseSchema.safeParse({ field: "volume", operator: "gt" }).success,
    ).toBe(false);
    expect(
      recordFilterClauseSchema.safeParse({ field: "volume", operator: "is_empty" }).success,
    ).toBe(true);
    expect(
      recordFilterClauseSchema.safeParse({ field: "status", operator: "in", value: "tracking" }).success,
    ).toBe(false);

    expect(
      updateCompanyRecordSchema.safeParse({ expectedGeneration: 2 }).success,
    ).toBe(false);
    expect(
      updateCompanyRecordSchema.safeParse({ title: "Updated", expectedGeneration: 2 }).success,
    ).toBe(true);

    expect(
      recordViewSettingsSchema.parse({
        cardPreview: "files",
        colorColumns: true,
        openMode: "side_peek",
        cardSize: "medium",
        cardLayout: "list",
      }),
    ).toEqual({
      cardPreview: "files",
      colorColumns: true,
      openMode: "side_peek",
      cardSize: "medium",
      cardLayout: "list",
    });
  });
});

describe("POSIX path exclusivity and lazy folder derivation", () => {
  it("detects exact and prefix collisions while allowing siblings and non-slash prefixes", () => {
    const existing = ["competitors", "aeo/search-queries", "aeo/content/blog-posts"];

    expect(findRecordDatabasePathCollision(existing, "competitors")).toBe("competitors");
    expect(findRecordDatabasePathCollision(existing, "competitors/enterprise")).toBe("competitors");
    expect(findRecordDatabasePathCollision(existing, "aeo")).toBe("aeo/search-queries");
    expect(findRecordDatabasePathCollision(existing, "aeo/content")).toBe("aeo/content/blog-posts");
    expect(findRecordDatabasePathCollision(existing, "aeo/content/blog-posts/archive")).toBe(
      "aeo/content/blog-posts",
    );

    expect(findRecordDatabasePathCollision(existing, "aeo/backlinks")).toBeNull();
    expect(findRecordDatabasePathCollision(existing, "aeo-metrics")).toBeNull();
    expect(findRecordDatabasePathCollision(existing, "competitors-v2")).toBeNull();
    expect(
      findRecordDatabasePathCollision(existing, "competitors/enterprise", {
        ignorePath: "competitors",
      }),
    ).toBeNull();
  });

  it("derives nested folder trees with rolled-up database and record counts", () => {
    const folders = deriveRecordDatabaseFolders([
      { path: "competitors", recordCount: 10 },
      { path: "hiring/candidates", recordCount: 8 },
      { path: "aeo/search-queries", recordCount: 25 },
      { path: "aeo/content/blog-posts", recordCount: 6 },
    ]);

    expect(folders).toEqual([
      {
        path: "aeo",
        name: "aeo",
        parentPath: null,
        depth: 1,
        directDatabaseCount: 1,
        databaseCount: 2,
        recordCount: 31,
        children: [
          {
            path: "aeo/content",
            name: "content",
            parentPath: "aeo",
            depth: 2,
            directDatabaseCount: 1,
            databaseCount: 1,
            recordCount: 6,
            children: [],
          },
        ],
      },
      {
        path: "hiring",
        name: "hiring",
        parentPath: null,
        depth: 1,
        directDatabaseCount: 1,
        databaseCount: 1,
        recordCount: 8,
        children: [],
      },
    ]);

    expect(flattenRecordDatabaseFolders(folders).map((n) => n.path)).toEqual([
      "aeo",
      "aeo/content",
      "hiring",
    ]);
  });
});

describe("normalizeRecordPropertiesInput & projectRecordPropertiesOutput", () => {
  it("normalizes inputs keyed by column key or id, resolves option keys/ids/labels, and separates relations", () => {
    const result = normalizeRecordPropertiesInput(SAMPLE_COLUMNS, {
      // Omit status -> should populate defaultOptionId ("opt_status_candidate") in create mode
      intent: "Commercial Intent", // case-insensitive label match
      "00000000-0000-0000-0000-000000000103": ["AI Agents", "oss", "ai"], // by column.id + deduplication
      volume: 2400,
      featured: true,
      target_url: "https://paperclip.ing/docs",
      owner_email: "seo@paperclip.ing",
      publish_date: "2026-12-15",
      owner_agent: "agent-seo-1",
      reviewers: ["user-1", "user-2", "user-1"],
      blog_posts: ["autonomous-company-guide", "agent-orchestration-101"],
      primary_post: "autonomous-company-guide",
      serp_snapshot: { topDomains: ["langchain.com", "paperclip.ing"], checked: true },
      notes: "High conversion potential",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.values).toEqual({
      "00000000-0000-0000-0000-000000000101": "opt_status_candidate",
      "00000000-0000-0000-0000-000000000102": "opt_intent_comm",
      "00000000-0000-0000-0000-000000000103": ["opt_tag_ai", "opt_tag_oss"],
      "00000000-0000-0000-0000-000000000104": 2400,
      "00000000-0000-0000-0000-000000000105": true,
      "00000000-0000-0000-0000-000000000106": "https://paperclip.ing/docs",
      "00000000-0000-0000-0000-000000000107": "seo@paperclip.ing",
      "00000000-0000-0000-0000-000000000108": "2026-12-15",
      "00000000-0000-0000-0000-000000000109": "agent-seo-1",
      "00000000-0000-0000-0000-000000000110": ["user-1", "user-2"],
      "00000000-0000-0000-0000-000000000113": {
        topDomains: ["langchain.com", "paperclip.ing"],
        checked: true,
      },
      "00000000-0000-0000-0000-000000000114": "High conversion potential",
    });

    // Relations must NEVER be stored inside scalar JSONB `values`
    expect(result.values["00000000-0000-0000-0000-000000000111"]).toBeUndefined();
    expect(result.values["00000000-0000-0000-0000-000000000112"]).toBeUndefined();
    expect(result.relations).toEqual({
      "00000000-0000-0000-0000-000000000111": {
        mode: "replace",
        targets: ["autonomous-company-guide", "agent-orchestration-101"],
      },
      "00000000-0000-0000-0000-000000000112": {
        mode: "replace",
        targets: ["autonomous-company-guide"],
      },
    });
  });

  it("preserves live rename invariance across column key and option key/label renames", () => {
    const normalized = normalizeRecordPropertiesInput(SAMPLE_COLUMNS, {
      status: "tracking",
      intent: "commercial",
      tags: ["ai"],
      volume: 1500,
    });
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;

    // Rename column keys AND option keys in metadata without touching stored `rawValues`
    const renamedColumns: RecordSchemaColumnLike[] = SAMPLE_COLUMNS.map((col) => {
      if (col.id === "00000000-0000-0000-0000-000000000101") {
        return {
          ...col,
          key: "lifecycle_stage",
          config: {
            ...col.config,
            options: [
              { id: "opt_status_candidate", key: "queued", label: "Queued", group: "not_started" },
              { id: "opt_status_tracking", key: "monitoring", label: "Monitoring", group: "active" },
              { id: "opt_status_won", key: "ranked_top_3", label: "Ranked Top 3", group: "done" },
            ],
          },
        };
      }
      if (col.id === "00000000-0000-0000-0000-000000000104") {
        return { ...col, key: "monthly_search_volume" };
      }
      return col;
    });

    const projected = projectRecordPropertiesOutput(renamedColumns, normalized.values, {
      "00000000-0000-0000-0000-000000000111": [
        { id: "rec-1", recordKey: "post-1", title: "Autonomous Company Guide" },
      ],
      "00000000-0000-0000-0000-000000000112": [
        { id: "rec-1", recordKey: "post-1", title: "Autonomous Company Guide" },
      ],
    });

    expect(projected.lifecycle_stage).toBe("monitoring");
    expect(projected.monthly_search_volume).toBe(1500);
    expect(projected.intent).toBe("commercial");
    expect(projected.tags).toEqual(["ai"]);
    expect(projected.blog_posts).toEqual([
      { id: "rec-1", recordKey: "post-1", title: "Autonomous Company Guide" },
    ]);
    expect(projected.primary_post).toEqual({
      id: "rec-1",
      recordKey: "post-1",
      title: "Autonomous Company Guide",
    });
    // Archived columns are hidden from output projection
    expect(projected.retired_metric).toBeUndefined();
  });

  it("supports partial patch mode, null clearing, and add/remove relation operations", () => {
    const patch = normalizeRecordPropertiesInput(
      SAMPLE_COLUMNS,
      {
        intent: null, // clear optional select
        blog_posts: { add: ["post-2"], remove: "post-1" },
      },
      { mode: "patch" },
    );

    expect(patch.ok).toBe(true);
    if (!patch.ok) return;

    // Required `volume` was untouched, so patch succeeds
    expect(patch.clearedColumnIds).toEqual(["00000000-0000-0000-0000-000000000102"]);
    expect(patch.relations["00000000-0000-0000-0000-000000000111"]).toEqual({
      mode: "patch",
      add: ["post-2"],
      remove: ["post-1"],
    });

    const merged = mergeNormalizedRecordValues(
      {
        "00000000-0000-0000-0000-000000000102": "opt_intent_comm",
        "00000000-0000-0000-0000-000000000104": 2400,
      },
      patch.values,
    );
    expect(merged).toEqual({
      "00000000-0000-0000-0000-000000000104": 2400,
    });

    // Explicitly clearing a required column in patch mode must fail
    const badPatch = normalizeRecordPropertiesInput(
      SAMPLE_COLUMNS,
      { volume: null },
      { mode: "patch" },
    );
    expect(badPatch.ok).toBe(false);
    if (!badPatch.ok) {
      expect(badPatch.errors[0]).toMatchObject({
        path: "properties.volume",
        code: "required",
      });
    }
  });

  it("returns structured field-path errors for invalid types, options, URLs, dates, and duplicates", () => {
    const invalid = normalizeRecordPropertiesInput(SAMPLE_COLUMNS, {
      unknown_col: "abc",
      retired_metric: 42,
      volume: 12.5, // format is integer
      "00000000-0000-0000-0000-000000000102": "commercial",
      intent: "commercial", // duplicate key + id
      tags: ["ai", "nonexistent_tag"],
      target_url: "javascript:alert(1)",
      owner_email: "not-an-email",
      publish_date: "2026-02-30", // impossible calendar date
      primary_post: ["post-1", "post-2"], // cardinality: "one"
    });

    expect(invalid.ok).toBe(false);
    if (invalid.ok) return;

    const codesByPath = Object.fromEntries(invalid.errors.map((e) => [e.path, e.code]));
    expect(codesByPath["properties.unknown_col"]).toBe("unknown_column");
    expect(codesByPath["properties.retired_metric"]).toBe("archived_column");
    expect(codesByPath["properties.volume"]).toBe("invalid_type");
    expect(codesByPath["properties.intent"]).toBe("duplicate_column_input");
    expect(codesByPath["properties.tags[1]"]).toBe("invalid_option");
    expect(codesByPath["properties.target_url"]).toBe("invalid_url");
    expect(codesByPath["properties.owner_email"]).toBe("invalid_email");
    expect(codesByPath["properties.publish_date"]).toBe("invalid_date");
    expect(codesByPath["properties.primary_post"]).toBe("cardinality_exceeded");
  });
});

describe("sha256Hex & computeRecordNaturalKeyHash", () => {
  it("matches NIST FIPS 180-4 and node:crypto SHA-256 vectors across ASCII and multi-byte UTF-8", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    for (const sample of [
      "open source AI agent orchestration",
      "Paperclip — Record Databases 🚀 (" + "x".repeat(200) + ")",
    ]) {
      expect(sha256Hex(sample)).toBe(createHash("sha256").update(sample, "utf8").digest("hex"));
    }
  });

  it("computes deterministic natural key hashes and stays invariant across column/option renames", () => {
    expect(
      computeRecordNaturalKeyHash({
        useTitleInNaturalKey: false,
        naturalKeyColumnIds: [],
        title: "LangGraph",
        values: {},
      }),
    ).toBeNull();

    // Missing constituent field returns null
    expect(
      computeRecordNaturalKeyHash({
        useTitleInNaturalKey: true,
        naturalKeyColumnIds: ["00000000-0000-0000-0000-000000000102"],
        title: "open source AI agent orchestration",
        values: {},
        columns: SAMPLE_COLUMNS,
      }),
    ).toBeNull();

    const hashA = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: true,
      naturalKeyColumnIds: [
        "00000000-0000-0000-0000-000000000102",
        "00000000-0000-0000-0000-000000000107",
      ],
      title: "  open source AI agent orchestration  ",
      values: {
        "00000000-0000-0000-0000-000000000102": "opt_intent_comm",
        "00000000-0000-0000-0000-000000000107": "SEO@Paperclip.ing",
      },
      columns: SAMPLE_COLUMNS,
    });

    // Rename column keys and option keys: naturalKeyHash must remain byte-for-byte identical
    const renamedColumns = SAMPLE_COLUMNS.map((col) =>
      col.id === "00000000-0000-0000-0000-000000000102"
        ? { ...col, key: "query_intent", name: "Query Intent" }
        : col,
    );
    const hashB = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: true,
      naturalKeyColumnIds: [
        "00000000-0000-0000-0000-000000000102",
        "00000000-0000-0000-0000-000000000107",
      ],
      title: "open source AI agent orchestration",
      values: {
        "00000000-0000-0000-0000-000000000102": "opt_intent_comm",
        "00000000-0000-0000-0000-000000000107": "seo@paperclip.ing",
      },
      columns: renamedColumns,
    });

    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashB).toBe(hashA);
  });
});

describe("deriveRecordDatabaseJsonSchema", () => {
  it("generates Draft 2020-12 JSON Schema for active columns keyed by column.key", () => {
    const schema = deriveRecordDatabaseJsonSchema(
      {
        path: "aeo/search-queries",
        name: "Search Queries",
        description: "Target SEO and AEO search queries.",
        instructions: "Deduplicate queries before inserting.",
        schemaVersion: 3,
      },
      SAMPLE_COLUMNS,
    );

    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$id).toBe("paperclip://record-databases/aeo/search-queries/schema/v3");
    expect(schema.title).toBe("Search Queries");
    expect(schema.description).toContain("Deduplicate queries before inserting.");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["status", "volume"]);

    expect(schema.properties.status).toMatchObject({
      type: "string",
      enum: ["candidate", "tracking", "won"],
      default: "candidate",
    });
    expect(schema.properties.volume).toMatchObject({ type: "integer" });
    expect(schema.properties.tags).toMatchObject({
      type: "array",
      items: { type: "string", enum: ["ai", "oss"] },
      uniqueItems: true,
    });
    expect(schema.properties.target_url).toMatchObject({ type: "string", format: "uri" });
    expect(schema.properties.owner_email).toMatchObject({ type: "string", format: "email" });
    expect(schema.properties.publish_date).toMatchObject({ type: "string", format: "date" });
    expect(schema.properties.blog_posts).toMatchObject({
      type: "array",
      "x-relation-cardinality": "many",
    });
    expect(schema.properties.primary_post).toMatchObject({
      type: "string",
      "x-relation-cardinality": "one",
    });
    expect(schema.properties.serp_snapshot).toMatchObject({
      type: ["object", "array"],
    });
    // Archived column excluded
    expect(schema.properties.retired_metric).toBeUndefined();
  });
});

describe("@paperclipai/shared/sdk board.records", () => {
  it("encodes slash-path dbRef segments and derives lazy folder trees + bulk folder rename", async () => {
    const mem = createInMemoryPaperclipBackend({ companyPrefix: "PAP" });
    const seenUrls: string[] = [];
    const spyFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      return mem.fetch(input, init);
    };

    const board = paperclip({ fetch: spyFetch, company: "PAP" });

    const queriesDb = await board.records.databases.create({
      path: "aeo/search-queries",
      name: "Search Queries",
      instructions: "Track target AEO queries and search volume.",
      useTitleInNaturalKey: true,
      columns: [
        {
          key: "intent",
          name: "Intent",
          kind: "select",
          config: {
            options: [
              { key: "informational", label: "Informational" },
              { key: "commercial", label: "Commercial" },
            ],
          },
        },
        { key: "volume", name: "Volume", kind: "number" },
        {
          key: "status",
          name: "Status",
          kind: "status",
          config: {
            options: [
              { key: "candidate", label: "Candidate", group: "not_started" },
              { key: "tracking", label: "Tracking", group: "active" },
              { key: "won", label: "Won", group: "done" },
            ],
          },
        },
      ],
    });

    expect(queriesDb.path).toBe("aeo/search-queries");
    expect(queriesDb.views.map((v) => v.layout)).toEqual(["table", "board"]);
    expect(queriesDb.derivedJsonSchema.properties.volume).toMatchObject({
      type: "number",
      "x-column-kind": "number",
    });

    await board.records.databases.create({
      path: "aeo/content/blog-posts",
      name: "Blog Posts",
    });
    await board.records.databases.create({
      path: "hiring/candidates",
      name: "Candidates",
    });

    await expect(
      board.records.databases.create({ path: "aeo", name: "AEO Root" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "record_database_path_conflict",
    });

    const aeoSubtree = await board.records.databases.list("aeo/");
    expect(aeoSubtree.databases.map((d) => d.path)).toEqual([
      "aeo/content/blog-posts",
      "aeo/search-queries",
    ]);
    expect(aeoSubtree.folders[0]).toMatchObject({
      path: "aeo",
      databaseCount: 2,
      directDatabaseCount: 1,
    });
    expect(aeoSubtree.folders[0]?.children[0]).toMatchObject({
      path: "aeo/content",
      databaseCount: 1,
    });

    const fetched = await board.records.databases.get("aeo/search-queries");
    expect(fetched.id).toBe(queriesDb.id);
    expect(
      seenUrls.some((u) => u.includes("/record-databases/aeo%2Fsearch-queries")),
    ).toBe(true);

    const renamed = await board.records.databases.renameFolder("aeo", "growth");
    expect(renamed.movedCount).toBe(2);
    expect(renamed.databases.map((d) => d.path).sort()).toEqual([
      "growth/content/blog-posts",
      "growth/search-queries",
    ]);
    const afterRename = await board.records.databases.get("growth/search-queries");
    expect(afterRename.id).toBe(queriesDb.id);
  });

  it("maintains automatic bidirectional relations from both sides and live column renames", async () => {
    const mem = createInMemoryPaperclipBackend({ companyPrefix: "PAP" });
    const board = paperclip({ fetch: mem.fetch });

    await board.records.databases.create({
      path: "aeo/search-queries",
      name: "Search Queries",
      useTitleInNaturalKey: true,
      columns: [{ key: "volume", name: "Volume", kind: "number" }],
    });

    const postsDb = await board.records.databases.create({
      path: "aeo/blog-posts",
      name: "Blog Posts",
    });

    const addedRel = await board.records.databases.addColumn("aeo/blog-posts", {
      key: "target_queries",
      name: "Target Queries",
      kind: "relation",
      relationTargetDatabase: "aeo/search-queries",
      config: { cardinality: "many" },
    });

    expect(addedRel.column.isCanonicalEdgeOwner).toBe(true);
    expect(addedRel.pairedColumn).not.toBeNull();
    expect(addedRel.pairedColumn?.key).toBe("blog_posts");
    expect(addedRel.pairedColumn?.isCanonicalEdgeOwner).toBe(false);

    const q1 = await board.records.create("aeo/search-queries", {
      recordKey: "agent-orchestration",
      title: "open source AI agent orchestration",
      properties: { volume: 2400 },
    });
    const q2 = await board.records.create("aeo/search-queries", {
      recordKey: "ai-company",
      title: "autonomous AI company",
      properties: { volume: 1800 },
    });

    const post = await board.records.create("aeo/blog-posts", {
      recordKey: "guide",
      title: "Autonomous Company Guide",
      properties: { target_queries: ["agent-orchestration"] },
    });

    expect(post.properties.target_queries).toEqual([
      expect.objectContaining({
        id: q1.id,
        recordKey: "agent-orchestration",
        title: "open source AI agent orchestration",
      }),
    ]);

    const q1Hydrated = await board.records.get("aeo/search-queries", "agent-orchestration");
    expect(q1Hydrated.properties.blog_posts).toEqual([
      expect.objectContaining({
        id: post.id,
        recordKey: "guide",
        title: "Autonomous Company Guide",
      }),
    ]);

    await board.records.linkRelations(q2.id, {
      column: "blog_posts",
      targetRecords: ["guide"],
    });
    const postWithBoth = await board.records.get(postsDb.path, "guide");
    expect((postWithBoth.properties.target_queries as Array<{ id: string }>).map((i) => i.id)).toEqual([
      q1.id,
      q2.id,
    ]);

    const afterUnlink = await board.records.unlinkRelations(post.id, {
      column: "target_queries",
      targetRecords: [q1.id],
    });
    expect((afterUnlink.properties.target_queries as Array<{ id: string }>).map((i) => i.id)).toEqual([
      q2.id,
    ]);

    await board.records.databases.updateColumn("aeo/search-queries", "volume", {
      key: "monthly_volume",
      name: "Monthly Volume",
    });
    const q1Renamed = await board.records.get(q1.id);
    expect(q1Renamed.properties.monthly_volume).toBe(2400);
    expect(q1Renamed.properties.volume).toBeUndefined();
  });

  it("supports idempotent upsert, expectedGeneration 409 CAS, markdown body revisions, and task links", async () => {
    const mem = createInMemoryPaperclipBackend({ companyPrefix: "PAP" });
    const board = paperclip({ fetch: mem.fetch });

    const task1 = await board.tasks.create("marketing/aeo", {
      title: "Draft autonomous company guide",
    });
    const task2 = await board.tasks.create("marketing/aeo", {
      title: "Add benchmark diagrams",
    });

    await board.records.databases.create({
      path: "aeo/competitors",
      name: "Competitors",
      useTitleInNaturalKey: true,
      columns: [
        { key: "website", name: "Website", kind: "url" },
        {
          key: "tier",
          name: "Tier",
          kind: "select",
          config: {
            options: [
              { key: "direct", label: "Direct" },
              { key: "adjacent", label: "Adjacent" },
            ],
          },
        },
      ],
    });

    const first = await board.records.upsert("aeo/competitors", {
      title: "LangGraph",
      properties: { website: "https://langchain.com/langgraph", tier: "direct" },
      issueIds: [task1.identifier],
    });
    expect(first.created).toBe(true);
    expect(first.record.generation).toBe(1);
    expect(first.record.documentId).toBeNull();
    expect(first.record.document).toBeNull();
    expect(first.record.linkedIssues.map((i) => i.identifier)).toEqual([task1.identifier]);

    const second = await board.records.upsert("aeo/competitors", {
      title: "LangGraph",
      properties: { tier: "adjacent" },
      body: "# LangGraph Notes\n\nInitial teardown.",
      expectedGeneration: 1,
    });
    expect(second.created).toBe(false);
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.generation).toBe(2);
    expect(second.record.properties).toEqual({
      website: "https://langchain.com/langgraph",
      tier: "adjacent",
    });
    expect(second.record.document).toMatchObject({
      format: "markdown",
      body: "# LangGraph Notes\n\nInitial teardown.",
      latestRevisionNumber: 1,
    });

    await expect(
      board.records.update(first.record.id, {
        properties: { tier: "direct" },
        expectedGeneration: 1,
      }),
    ).rejects.toMatchObject({
      name: "PaperclipError",
      status: 409,
      code: "record_generation_conflict",
    });

    const bodyUpdated = await board.records.setBody(
      first.record.id,
      "# LangGraph Notes\n\nUpdated Q4 feature matrix.",
      {
        changeSummary: "Added Q4 matrix",
        expectedGeneration: 2,
      },
    );
    expect(bodyUpdated.document.latestRevisionNumber).toBe(2);
    expect(bodyUpdated.record.generation).toBe(3);
    expect(bodyUpdated.record.body).toContain("Updated Q4 feature matrix.");

    const withTwoTasks = await board.records.linkTask(first.record.id, task2.identifier, {
      relationship: "work",
      note: "Diagrams needed",
    });
    expect(withTwoTasks.linkedIssues).toHaveLength(2);

    const forTask2 = await board.records.listForTask(task2.identifier);
    expect(forTask2).toHaveLength(1);
    expect(forTask2[0]).toMatchObject({
      relationship: "work",
      note: "Diagrams needed",
      record: expect.objectContaining({ id: first.record.id, title: "LangGraph" }),
      database: expect.objectContaining({ path: "aeo/competitors" }),
    });

    const afterTaskUnlink = await board.records.unlinkTask(first.record.id, task1.identifier);
    expect(afterTaskUnlink.linkedIssues.map((i) => i.identifier)).toEqual([task2.identifier]);
  });

  it("supports structured queries, views CRUD, and restricted database permissions", async () => {
    const mem = createInMemoryPaperclipBackend({
      companyPrefix: "PAP",
      agentIdentityPolicy: "delegated_profiles",
    });
    const writer = mem.seedAgent({ name: "seo-writer", apiKey: "pcp_writer" });
    mem.seedAgent({ name: "outsider", apiKey: "pcp_outsider" });
    mem.seedBoardToken({ token: "brd_admin", userId: "user-admin" });

    const admin = paperclip({ fetch: mem.fetch, apiKey: "brd_admin" });
    const writerClient = paperclip({ fetch: mem.fetch, apiKey: "pcp_writer" });
    const outsiderClient = paperclip({ fetch: mem.fetch, apiKey: "pcp_outsider" });

    await admin.records.databases.create({
      path: "aeo/keywords",
      name: "Keywords",
      columns: [
        { key: "volume", name: "Volume", kind: "number" },
        { key: "active", name: "Active", kind: "boolean" },
      ],
    });

    const createdView = await admin.records.databases.createView("aeo/keywords", {
      name: "High Volume",
      layout: "table",
      filters: [{ field: "volume", operator: "gte", value: 1000 }],
      sorts: [{ field: "volume", direction: "desc" }],
    });
    const updatedView = await admin.records.databases.updateView(
      "aeo/keywords",
      createdView.id,
      { name: "Top Volume" },
    );
    expect(updatedView.name).toBe("Top Volume");
    expect((await admin.records.databases.listViews("aeo/keywords")).some((v) => v.id === createdView.id)).toBe(true);
    const deletedView = await admin.records.databases.deleteView("aeo/keywords", createdView.id);
    expect(deletedView).toEqual({ deleted: true, id: createdView.id });

    await admin.records.databases.setPermissions("aeo/keywords", {
      accessMode: "restricted",
      permissions: [
        {
          principalType: "user",
          principalId: "user-admin",
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: true,
        },
        {
          principalType: "agent",
          principalId: writer.id,
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: false,
          canManageSchema: false,
        },
      ],
    });

    await expect(outsiderClient.records.list("aeo/keywords")).rejects.toMatchObject({
      status: 403,
      code: "record_permission_denied",
    });

    await writerClient.records.create("aeo/keywords", {
      title: "low query",
      properties: { volume: 300, active: true },
    });
    await writerClient.records.create("aeo/keywords", {
      title: "top query",
      properties: { volume: 4200, active: true },
    });
    await writerClient.records.create("aeo/keywords", {
      title: "paused query",
      properties: { volume: 5000, active: false },
    });

    const queried = await writerClient.records.query("aeo/keywords", {
      filters: [
        { field: "active", operator: "eq", value: true },
        { field: "volume", operator: "gte", value: 1000 },
      ],
      sorts: [{ field: "volume", direction: "desc" }],
    });
    expect(queried.records.map((r) => r.title)).toEqual(["top query"]);
  });

  it("matches server rules for explicit-id upsert, restricted creator/role permissions, target manage_schema, and archived lookup", async () => {
    const mem = createInMemoryPaperclipBackend({
      companyPrefix: "PAP",
      agentIdentityPolicy: "delegated_profiles",
    });
    const researcher = mem.seedAgent({
      name: "research-bot",
      role: "researcher",
      apiKey: "pcp_researcher",
    });
    const editorOnly = mem.seedAgent({
      name: "editor-bot",
      role: "editor",
      apiKey: "pcp_editor",
    });
    mem.seedBoardToken({ token: "brd_owner", userId: "user-owner" });
    mem.seedBoardToken({ token: "brd_other", userId: "user-other" });

    const owner = paperclip({ fetch: mem.fetch, apiKey: "brd_owner" });
    const otherUser = paperclip({ fetch: mem.fetch, apiKey: "brd_other" });
    const researcherClient = paperclip({ fetch: mem.fetch, apiKey: "pcp_researcher" });
    const editorClient = paperclip({ fetch: mem.fetch, apiKey: "pcp_editor" });

    // A restricted database created by a board user remains usable by its creator without a manual self-grant
    const privDb = await owner.records.databases.create({
      path: "hiring/private-notes",
      name: "Private Notes",
      accessMode: "restricted",
      useTitleInNaturalKey: true,
      naturalKeyColumns: ["status"],
      columns: [
        {
          key: "status",
          name: "Status",
          kind: "status",
          config: {
            defaultOptionKey: "draft",
            options: [
              { key: "draft", label: "Draft", group: "not_started" },
              { key: "active", label: "Active", group: "active" },
            ],
          },
        },
      ],
    });
    expect(privDb.effectivePermissions?.manage_schema).toBe(true);
    await expect(otherUser.records.list("hiring/private-notes")).rejects.toMatchObject({
      status: 403,
    });

    // Role grant unlocks researcher role + update-only agent grant for defaulted natural-key upsert
    await owner.records.databases.setPermissions("hiring/private-notes", {
      accessMode: "restricted",
      permissions: [
        {
          principalType: "role",
          principalId: "researcher",
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: false,
          canManageSchema: false,
        },
        {
          principalType: "agent",
          principalId: editorOnly.id,
          canRead: true,
          canCreate: false,
          canUpdate: true,
          canDelete: false,
          canManageSchema: false,
        },
      ],
    });

    // Upsert with unknown/out-of-scope explicit `id` fails with 403 when denied and 404 when authorized (never reveals cross-scope existence)
    const unknownId = "11111111-2222-4333-8444-555555555555";
    await expect(
      otherUser.records.upsert("hiring/private-notes", {
        id: unknownId,
        title: "Probe",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      researcherClient.records.upsert("hiring/private-notes", {
        id: unknownId,
        title: "Alex Rivera",
      }),
    ).rejects.toMatchObject({ status: 404 });

    const createdViaUpsert = await researcherClient.records.upsert("hiring/private-notes", {
      recordKey: "cand-1",
      title: "Alex Rivera",
    });
    expect(createdViaUpsert.created).toBe(true);
    const createdId = createdViaUpsert.record.id;

    // Update-only agent upserts existing record whose natural key includes defaulted `status` omitted from properties
    const matchedDefaultNk = await editorClient.records.upsert("hiring/private-notes", {
      title: "Alex Rivera",
    });
    expect(matchedDefaultNk.created).toBe(false);
    expect(matchedDefaultNk.record.id).toBe(createdId);

    // Adding a relation column targeting a restricted database requires manage_schema on the target database
    await otherUser.records.databases.create({
      path: "hiring/open-candidates",
      name: "Open Candidates",
    });
    await expect(
      otherUser.records.databases.addColumn("hiring/open-candidates", {
        key: "private_note",
        name: "Private Note",
        kind: "relation",
        relationTargetDatabase: "hiring/private-notes",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner links open-candidates -> private-notes (required relation), uninvited user sees redacted "Private record", cannot link, and required relation cannot be emptied
    await owner.records.databases.addColumn("hiring/open-candidates", {
      key: "private_note",
      name: "Private Note",
      kind: "relation",
      required: true,
      relationTargetDatabase: "hiring/private-notes",
    });
    // Failed issueIds on create leaves no partial relation edges behind
    await expect(
      owner.records.create("hiring/open-candidates", {
        title: "Atomic Rollback Candidate",
        properties: { private_note: [createdId] },
        issueIds: ["99999999-9999-4999-8999-999999999999"],
      }),
    ).rejects.toMatchObject({ status: 404 });
    const privAfterFailedCreate = await owner.records.get(createdId);
    expect(Object.values(privAfterFailedCreate.relationsByColumnId ?? {}).flat()).toHaveLength(0);

    const openCand = await owner.records.create("hiring/open-candidates", {
      title: "Public Candidate",
      properties: { private_note: [createdId] },
    });
    await expect(
      owner.records.unlinkRelations(openCand.id, {
        column: "private_note",
        targetRecords: [createdId],
      }),
    ).rejects.toMatchObject({ status: 400 });
    const sameAddRemove = await owner.records.update(openCand.id, {
      properties: {
        private_note: { add: [createdId], remove: [createdId] },
      },
    });
    expect(Object.values(sameAddRemove.relationsByColumnId ?? {}).flat()).toHaveLength(1);
    const seenByOther = await otherUser.records.get(openCand.id);
    const redactedItems = Object.values(seenByOther.relationsByColumnId ?? {}).flat();
    expect(redactedItems).toHaveLength(1);
    expect(redactedItems[0]).toMatchObject({
      id: createdId,
      title: "Private record",
      recordKey: null,
      redacted: true,
    });
    await expect(
      otherUser.records.linkRelations(openCand.id, {
        column: "private_note",
        targetRecords: ["Alex Rivera"],
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Archiving excludes from default get, while `{ includeArchived: true }` finds it for restore
    await owner.records.update(createdId, { archived: true });
    await expect(owner.records.get("hiring/private-notes", "cand-1")).rejects.toMatchObject({
      status: 404,
    });
    const archivedFound = await owner.records.get("hiring/private-notes", "cand-1", {
      includeArchived: true,
    });
    expect(archivedFound.id).toBe(createdId);
    expect(archivedFound.archivedAt).not.toBeNull();
  });

  it("canonicalizes, projects, and evaluates builtin recordId filters without shadowing custom id columns", () => {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const canonical = canonicalizeRecordViewFilters(
      [{ field: "ID", operator: "in", value: [id1, id2] }],
      [],
    );
    expect(canonical).toEqual({
      ok: true,
      filters: [{ field: "recordId", operator: "in", value: [id1, id2] }],
    });
    expect(projectRecordViewFilters([{ field: "ID", operator: "eq", value: id1 }], [])).toEqual([
      { field: "recordId", operator: "eq", value: id1 },
    ]);

    const customIdCol: RecordSchemaColumnLike = {
      id: "00000000-0000-0000-0000-000000000999",
      key: "id",
      name: "External ID",
      kind: "text",
      config: null,
      required: false,
    };
    expect(
      canonicalizeRecordViewFilters(
        [
          { field: "id", operator: "eq", value: "INV-001" },
          { field: "recordId", operator: "in", value: [id1, id2] },
        ],
        [customIdCol],
      ),
    ).toEqual({
      ok: true,
      filters: [
        { field: customIdCol.id, operator: "eq", value: "INV-001" },
        { field: "recordId", operator: "in", value: [id1, id2] },
      ],
    });
    expect(
      projectRecordViewFilters(
        [
          { field: customIdCol.id, operator: "eq", value: "INV-001" },
          { field: "recordId", operator: "eq", value: id1 },
        ],
        [customIdCol],
      ),
    ).toEqual([
      { field: "id", operator: "eq", value: "INV-001" },
      { field: "recordId", operator: "eq", value: id1 },
    ]);

    // Custom column keyed `recordid` must not be hijacked by camelCase `recordId` filters
    const customRecordidCol: RecordSchemaColumnLike = {
      id: "00000000-0000-0000-0000-000000000998",
      key: "recordid",
      name: "Legacy Record ID",
      kind: "text",
      config: null,
      required: false,
    };
    expect(isRecordIdFilterField("recordId", [customRecordidCol])).toBe(false);
    expect(isRecordIdFilterField("record_id", [customRecordidCol])).toBe(true);
    expect(resolveBuiltinRecordIdFilterField([customRecordidCol])).toBe("record_id");

    // Three-way collision: custom `id`, `recordid`, and `record_id` all exist simultaneously
    const customRecordSnakeIdCol: RecordSchemaColumnLike = {
      id: "00000000-0000-0000-0000-000000000997",
      key: "record_id",
      name: "Snake Record ID",
      kind: "text",
      config: null,
      required: false,
    };
    const allThreeCustomIdCols = [customIdCol, customRecordidCol, customRecordSnakeIdCol];
    expect(isRecordIdFilterField("id", allThreeCustomIdCols)).toBe(false);
    expect(isRecordIdFilterField("recordId", allThreeCustomIdCols)).toBe(false);
    expect(isRecordIdFilterField("record_id", allThreeCustomIdCols)).toBe(false);
    expect(isRecordIdFilterField("$recordId", allThreeCustomIdCols)).toBe(true);
    expect(resolveBuiltinRecordIdFilterField(allThreeCustomIdCols)).toBe("$recordId");
    expect(
      canonicalizeRecordViewFilters(
        [{ field: "$recordId", operator: "eq", value: id1 }],
        allThreeCustomIdCols,
      ),
    ).toEqual({
      ok: true,
      filters: [{ field: "$recordId", operator: "eq", value: id1 }],
    });
    expect(
      canonicalizeRecordViewFilters(
        [
          { field: "recordId", operator: "eq", value: "LEG-01" },
          { field: "id", operator: "eq", value: id1 },
        ],
        [customRecordidCol],
      ),
    ).toEqual({
      ok: true,
      filters: [
        { field: customRecordidCol.id, operator: "eq", value: "LEG-01" },
        { field: "record_id", operator: "eq", value: id1 },
      ],
    });

    // In-memory SDK matcher parity for eq, neq, in, not_in, and custom column shadowing
    const memRec = {
      id: id1,
      companyId: "co-1",
      databaseId: "db-1",
      databasePath: "items",
      recordKey: null,
      title: "Item 1",
      values: { [customRecordidCol.id]: "LEG-01" },
      properties: { recordid: "LEG-01" },
      generation: 1,
      position: 0,
      archivedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as unknown as Parameters<typeof matchesMemoryRecordClause>[0];

    expect(
      matchesMemoryRecordClause(memRec, [], {
        field: "recordId",
        operator: "eq",
        value: ` ${id1.toUpperCase()} `,
      }),
    ).toBe(true);
    expect(
      matchesMemoryRecordClause(memRec, [], {
        field: "recordId",
        operator: "eq",
        value: "not-a-uuid",
      }),
    ).toBe(false);
    expect(
      matchesMemoryRecordClause(memRec, [], {
        field: "recordId",
        operator: "neq",
        value: id2,
      }),
    ).toBe(true);
    expect(
      matchesMemoryRecordClause(memRec, [], {
        field: "recordId",
        operator: "neq",
        value: id1.toUpperCase(),
      }),
    ).toBe(false);
    expect(
      matchesMemoryRecordClause(memRec, [], {
        field: "id",
        operator: "in",
        value: [id1.toUpperCase(), id2],
      }),
    ).toBe(true);
    expect(
      matchesMemoryRecordClause(memRec, [], {
        field: "id",
        operator: "not_in",
        value: [id2],
      }),
    ).toBe(true);
    expect(
      matchesMemoryRecordClause(memRec, [], {
        field: "id",
        operator: "not_in",
        value: [id1.toUpperCase()],
      }),
    ).toBe(false);
    expect(
      matchesMemoryRecordClause(
        memRec,
        [
          {
            ...customRecordidCol,
            required: false,
            companyId: "co-1",
            databaseId: "db-1",
            description: null,
            position: 0,
            config: {},
            relationTargetDatabaseId: null,
            pairedColumnId: null,
            isCanonicalEdgeOwner: false,
            archivedAt: null,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        { field: "recordid", operator: "eq", value: "LEG-01" },
      ),
    ).toBe(true);
  });
});

describe("recordAttachmentMetadataSchema & helpers", () => {
  it("validates, normalizes, and merges per-file metadata with scalar attributes", () => {
    const parsed = recordAttachmentMetadataSchema.parse({
      role: "  voiceover  ",
      label: "Main VO Take 2",
      notes: "00:00 - 01:42 cleaned narration",
      take: 2,
      approved: true,
      cleared: null,
      empty: "   ",
    });

    const normalized = normalizeRecordAttachmentMetadata(parsed);
    expect(normalized).toEqual({
      role: "voiceover",
      label: "Main VO Take 2",
      notes: "00:00 - 01:42 cleaned narration",
      take: 2,
      approved: true,
    });

    const merged = mergeRecordAttachmentMetadata(normalized, {
      notes: "Final master VO",
      take: null,
      language: "en-US",
    });
    expect(merged).toEqual({
      role: "voiceover",
      label: "Main VO Take 2",
      notes: "Final master VO",
      approved: true,
      language: "en-US",
    });
  });

  it("rejects oversized metadata, too many keys, non-finite numbers, and reserved prototype keys", () => {
    expect(
      recordAttachmentMetadataSchema.safeParse({ role: "x".repeat(81) }).success,
    ).toBe(false);
    expect(
      recordAttachmentMetadataSchema.safeParse({ constructor: "bad" }).success,
    ).toBe(false);
    expect(
      recordAttachmentMetadataSchema.safeParse({ ratio: Number.NaN }).success,
    ).toBe(false);

    const tooManyKeys: Record<string, string> = {};
    for (let i = 0; i < 33; i += 1) {
      tooManyKeys[`k${i}`] = "v";
    }
    expect(recordAttachmentMetadataSchema.safeParse(tooManyKeys).success).toBe(false);

    const tooLarge: Record<string, string> = {};
    for (let i = 0; i < 6; i += 1) {
      tooLarge[`note_${i}`] = "a".repeat(1600);
    }
    expect(recordAttachmentMetadataSchema.safeParse(tooLarge).success).toBe(false);

    const patchParsed = updateRecordAttachmentMetadataSchema.parse({
      metadata: { role: "captions" },
      merge: true,
      column: "source_files",
      expectedGeneration: 3,
    });
    expect(patchParsed).toEqual({
      metadata: { role: "captions" },
      merge: true,
      column: "source_files",
      expectedGeneration: 3,
    });
  });

  it("rejects non-string values for reserved role, label, and notes fields while allowing null deletions", () => {
    expect(recordAttachmentMetadataSchema.safeParse({ notes: true }).success).toBe(false);
    expect(recordAttachmentMetadataSchema.safeParse({ role: 42 }).success).toBe(false);
    expect(recordAttachmentMetadataSchema.safeParse({ label: false }).success).toBe(false);
    expect(recordAttachmentMetadataSchema.safeParse({ role: null, label: null, notes: null }).success).toBe(true);
  });

  it("supports uploadAttachment metadata and updateAttachmentMetadata via in-memory SDK", async () => {
    const backend = createInMemoryPaperclipBackend({ companyId: "co-meta" });
    const client = paperclip({ fetch: backend.fetch, company: "co-meta" });
    await client.records.databases.create({
      path: "marketing/assets",
      name: "Assets",
      columns: [
        { key: "source_files", name: "Source Files", kind: "files" },
        { key: "deliverables", name: "Deliverables", kind: "files" },
      ],
    });
    const created = await client.records.create("marketing/assets", { title: "Launch Video" });

    const uploaded = await client.records.uploadAttachment(
      created.id,
      new TextEncoder().encode("WEBVTT"),
      {
        filename: "captions.vtt",
        contentType: "text/vtt",
        column: "source_files",
        metadata: { role: "captions", label: "EN Subtitles" },
      },
    );
    expect(uploaded.attachment.metadata).toEqual({
      role: "captions",
      label: "EN Subtitles",
    });

    const updated = await client.records.updateAttachmentMetadata(
      created.id,
      uploaded.attachment.id,
      {
        metadata: { notes: "Timed to final 16:9 cut" },
        merge: true,
        column: "source_files",
        expectedGeneration: uploaded.record.generation,
      },
    );
    expect(updated.attachment.metadata).toEqual({
      role: "captions",
      label: "EN Subtitles",
      notes: "Timed to final 16:9 cut",
    });

    // Supports typed null deletion of reserved string keys
    const deletedNote = await client.records.updateAttachmentMetadata(
      created.id,
      uploaded.attachment.id,
      {
        metadata: { notes: null },
        merge: true,
        column: "source_files",
        expectedGeneration: updated.record.generation,
      },
    );
    expect(deletedNote.attachment.metadata).toEqual({
      role: "captions",
      label: "EN Subtitles",
    });

    // Validates merged metadata against key-count limits
    const fullMeta: Record<string, string> = {};
    for (let i = 0; i < 32; i += 1) {
      fullMeta[`k_${i}`] = `v_${i}`;
    }
    const filled = await client.records.updateAttachmentMetadata(
      created.id,
      uploaded.attachment.id,
      { metadata: fullMeta, merge: false, column: "source_files" },
    );
    await expect(
      client.records.updateAttachmentMetadata(created.id, uploaded.attachment.id, {
        metadata: { extra_key: "overflow" },
        merge: true,
        column: "source_files",
        expectedGeneration: filled.record.generation,
      }),
    ).rejects.toThrow();

    // Rejects ambiguous assetId when the same asset is attached to two files columns
    const sharedAssetId = uploaded.attachment.assetId;
    await client.records.update(created.id, {
      properties: { deliverables: [sharedAssetId] },
    });
    await expect(
      client.records.updateAttachmentMetadata(created.id, sharedAssetId, {
        metadata: { role: "ambiguous" },
      }),
    ).rejects.toThrow(/ambiguous|multiple/i);

    // Removing an attachment and re-adding its assetId clears stale metadata
    await client.records.update(created.id, {
      properties: { source_files: [] },
    });
    const readded = await client.records.update(created.id, {
      properties: { source_files: [sharedAssetId] },
    });
    const sourceFilesProp = readded.properties.source_files as Array<{ metadata?: Record<string, unknown> }>;
    expect(sourceFilesProp[0]?.metadata).toEqual({});
  });
});

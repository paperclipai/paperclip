import { and, eq, isNotNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { assets, documents, issueAttachments, issueDocuments, issues, issueWorkProducts } from "@paperclipai/db";
import { SYSTEM_ISSUE_DOCUMENT_KEYS, type CompanyArtifactsQuery } from "@paperclipai/shared";

const BROAD_DOCUMENT_BODY_HIT_FLOOR = 40;
const BROAD_DOCUMENT_SAMPLE_LIMIT = 24;
const BROAD_DOCUMENT_SAMPLE_MIN_COUNT = 10;

export type DocumentArtifactSearchResolver = (() => Promise<SQL<boolean>>) & {
  isBroadMatch?: () => Promise<boolean>;
};

export type ArtifactCursor = {
  updatedAt: string;
  id: string;
};

export function cursorCondition(updatedAt: SQL<Date>, artifactId: SQL<string>, cursor: ArtifactCursor | null) {
  if (!cursor) return undefined;
  return sql`(${updatedAt} < ${cursor.updatedAt}::timestamptz OR (${updatedAt} = ${cursor.updatedAt}::timestamptz AND ${artifactId} < ${cursor.id}))`;
}

export function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function contentTypeKindCondition(contentTypeExpression: SQL<string>, kind: CompanyArtifactsQuery["kind"]) {
  if (!kind || kind === "all") return undefined;
  if (kind === "image") return sql`${contentTypeExpression} ILIKE 'image/%'`;
  if (kind === "video") return sql`${contentTypeExpression} ILIKE 'video/%'`;
  if (kind === "text") {
    return sql`(${contentTypeExpression} ILIKE 'text/%' OR ${contentTypeExpression} IN ('application/json', 'application/xml', 'application/markdown') OR ${contentTypeExpression} ILIKE '%+json' OR ${contentTypeExpression} ILIKE '%+xml')`;
  }
  if (kind === "file") {
    return sql`NOT (${contentTypeExpression} ILIKE 'image/%' OR ${contentTypeExpression} ILIKE 'video/%' OR ${contentTypeExpression} ILIKE 'text/%' OR ${contentTypeExpression} IN ('application/json', 'application/xml', 'application/markdown') OR ${contentTypeExpression} ILIKE '%+json' OR ${contentTypeExpression} ILIKE '%+xml')`;
  }
  return undefined;
}

export async function runWithArtifactSearchPlanCost<T>(
  db: Db,
  enabled: boolean,
  runQuery: (execDb: Db) => Promise<T>,
  options?: { preferTrigramIndex?: boolean },
): Promise<T> {
  if (!enabled || typeof db.transaction !== "function") {
    return runQuery(db);
  }
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SET LOCAL random_page_cost = 2.0`);
      if (options?.preferTrigramIndex) {
        // Reflect TOASTed `latest_body` heap-tuple fetch/detoast cost (without
        // scaling GIN's `cpu_index_tuple_cost`) so PostgreSQL chooses
        // `BitmapAnd(company_id, documents_latest_body_search_idx)` on large
        // companies while keeping small companies on `company_id` indexes.
        await tx.execute(sql`SET LOCAL cpu_tuple_cost = 0.5`);
      }
      return runQuery(tx as unknown as Db);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Shared text-search predicates for company artifacts (documents, work products,
 * and attachments). Each GIN-indexed column gets its own single-table `UNION`
 * arm using bare `ILIKE` (PostgreSQL uses `\` as the default escape character)
 * so the planner picks `Bitmap Index Scan` on `documents_title_search_idx`,
 * `documents_latest_body_search_idx`, `issues_identifier_search_idx`, and
 * `issues_title_search_idx` under default cost settings without cross-table
 * `OR` or multi-index `BitmapOr` overhead. Callers remain responsible for row
 * eligibility and issue visibility/authorization predicates on the outer query.
 */
function issueLinkedMatchArms(
  companyId: string,
  pattern: string,
  linkTable: typeof issueDocuments | typeof issueWorkProducts | typeof issueAttachments,
  linkColumn: "document_id" | "id",
): SQL {
  const identCol = sql.raw(`"link_ident_match"."${linkColumn}"`);
  const titleCol = sql.raw(`"link_title_match"."${linkColumn}"`);
  return sql`SELECT ${identCol}
    FROM ${issues} AS "issue_ident_match"
    INNER JOIN ${linkTable} AS "link_ident_match"
      ON "link_ident_match"."issue_id" = "issue_ident_match"."id"
      AND "link_ident_match"."company_id" = "issue_ident_match"."company_id"
    WHERE "issue_ident_match"."company_id" = ${companyId}
      AND "issue_ident_match"."identifier" ILIKE ${pattern}
    UNION ALL
    SELECT ${titleCol}
    FROM ${issues} AS "issue_title_match"
    INNER JOIN ${linkTable} AS "link_title_match"
      ON "link_title_match"."issue_id" = "issue_title_match"."id"
      AND "link_title_match"."company_id" = "issue_title_match"."company_id"
    WHERE "issue_title_match"."company_id" = ${companyId}
      AND "issue_title_match"."title" ILIKE ${pattern}`;
}

function nonToastDocumentMatchArms(
  companyId: string,
  pattern: string,
  agentAuthoredOnly?: boolean,
): SQL {
  const titleAgentGuard = agentAuthoredOnly
    ? sql`AND ("doc_title_match"."created_by_agent_id" IS NOT NULL OR "doc_title_match"."updated_by_agent_id" IS NOT NULL)`
    : sql``;
  return sql`SELECT "doc_title_match"."id"
    FROM ${documents} AS "doc_title_match"
    WHERE "doc_title_match"."company_id" = ${companyId}
      ${titleAgentGuard}
      AND "doc_title_match"."title" ILIKE ${pattern}
    UNION ALL
    ${issueLinkedMatchArms(companyId, pattern, issueDocuments, "document_id")}`;
}

const TRIGRAM_WORD_CHAR = /[\p{L}\p{N}]/u;

export function hasUsableTrigramLiteral(pattern: string): boolean {
  let run = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      if (i + 1 < pattern.length) {
        const escaped = pattern[i + 1]!;
        run = TRIGRAM_WORD_CHAR.test(escaped) ? run + 1 : 0;
        if (run >= 3) return true;
        i += 1;
      }
      continue;
    }
    if (ch === "%" || ch === "_" || !TRIGRAM_WORD_CHAR.test(ch)) {
      run = 0;
      continue;
    }
    run += 1;
    if (run >= 3) return true;
  }
  return false;
}

export async function probeBroadDocumentArtifactSearch(
  db: Pick<Db, "execute">,
  companyId: string,
  pattern: string,
  options?: { agentAuthoredOnly?: boolean },
): Promise<boolean> {
  if (typeof db?.execute !== "function" || !hasUsableTrigramLiteral(pattern)) return false;
  const floorAgentGuard = options?.agentAuthoredOnly
    ? sql`AND ("created_by_agent_id" IS NOT NULL OR "updated_by_agent_id" IS NOT NULL)`
    : sql``;
  const sampleAgentGuard = options?.agentAuthoredOnly
    ? sql`AND ("d"."created_by_agent_id" IS NOT NULL OR "d"."updated_by_agent_id" IS NOT NULL)`
    : sql``;
  const probeSql = sql`
    WITH "body_match_floor" AS (
      SELECT 1 AS "ok"
      FROM ${documents}
      WHERE "company_id" = ${companyId}
        ${floorAgentGuard}
        AND "latest_body" ILIKE ${pattern}
      LIMIT ${sql.raw(String(BROAD_DOCUMENT_BODY_HIT_FLOOR))}
    ),
    "sampled_ids" AS (
      SELECT "d"."id"
      FROM ${documents} AS "d"
      WHERE "d"."company_id" = ${companyId}
        ${sampleAgentGuard}
        AND (SELECT count(*) FROM "body_match_floor") >= ${sql.raw(String(BROAD_DOCUMENT_BODY_HIT_FLOOR))}
      ORDER BY hashtext("d"."id"::text)
      LIMIT ${sql.raw(String(BROAD_DOCUMENT_SAMPLE_LIMIT))}
    )
    SELECT
      count(*) FILTER (WHERE "doc"."latest_body" ILIKE ${pattern})::int AS "matched",
      count(*)::int AS "sampled"
    FROM "sampled_ids" AS "s"
    INNER JOIN ${documents} AS "doc"
      ON "doc"."id" = "s"."id"
      AND "doc"."company_id" = ${companyId}
  `;
  const runProbe = (execDb: Pick<Db, "execute">) =>
    execDb.execute(probeSql) as unknown as Promise<Array<{ matched?: number | string; sampled?: number | string }> | undefined>;
  // Prefer BitmapAnd(company_id, documents_latest_body_search_idx) over Seq Scan
  // or B-tree Index Scan + TOAST filter on small-heap TOASTed `documents` tables,
  // while keeping `company_id` inside the scan for multi-tenant isolation.
  const rows = typeof (db as Partial<Db>).transaction === "function"
    ? await runWithArtifactSearchPlanCost(db as Db, true, (execDb) => runProbe(execDb), { preferTrigramIndex: true })
    : await runProbe(db);
  const matched = Number(rows?.[0]?.matched ?? 0);
  const sampled = Number(rows?.[0]?.sampled ?? 0);
  return sampled >= BROAD_DOCUMENT_SAMPLE_MIN_COUNT && matched * 5 >= sampled * 2;
}

export function documentArtifactSearchCondition(
  companyId: string,
  pattern: string,
  options?: { broadDocumentMatch?: boolean; agentAuthoredOnly?: boolean },
): SQL<boolean> {
  const agentAuthoredOnly = options?.agentAuthoredOnly === true;
  if (options?.broadDocumentMatch) {
    const remAgentGuard = agentAuthoredOnly
      ? sql`AND ("doc_rem"."created_by_agent_id" IS NOT NULL OR "doc_rem"."updated_by_agent_id" IS NOT NULL)`
      : sql``;
    return sql<boolean>`${issueDocuments.documentId} IN (
      WITH "non_toast_doc_hits" AS MATERIALIZED (
        SELECT DISTINCT "hit"."id"
        FROM (
          ${nonToastDocumentMatchArms(companyId, pattern, agentAuthoredOnly)}
        ) AS "hit"
      ),
      "remaining_doc_candidates" AS MATERIALIZED (
        SELECT "doc_rem"."id"
        FROM ${documents} AS "doc_rem"
        LEFT JOIN "non_toast_doc_hits" AS "h" ON "h"."id" = "doc_rem"."id"
        WHERE "doc_rem"."company_id" = ${companyId}
          ${remAgentGuard}
          AND "h"."id" IS NULL
      ),
      "body_checked_candidates" AS MATERIALIZED (
        SELECT
          "doc_body_match"."id",
          ("doc_body_match"."latest_body" ILIKE ${pattern}) AS "body_matched"
        FROM "remaining_doc_candidates" AS "rem"
        INNER JOIN ${documents} AS "doc_body_match"
          ON "doc_body_match"."id" = "rem"."id"
          AND "doc_body_match"."company_id" = ${companyId}
      )
      SELECT "id" FROM "non_toast_doc_hits"
      UNION ALL
      SELECT "id" FROM "body_checked_candidates" WHERE "body_matched"
    )`;
  }
  const bodyAgentGuard = agentAuthoredOnly
    ? sql`AND ("doc_body_match"."created_by_agent_id" IS NOT NULL OR "doc_body_match"."updated_by_agent_id" IS NOT NULL)`
    : sql``;
  return sql<boolean>`${issueDocuments.documentId} IN (
    ${nonToastDocumentMatchArms(companyId, pattern, agentAuthoredOnly)}
    UNION ALL
    SELECT "doc_body_match"."id"
    FROM ${documents} AS "doc_body_match"
    WHERE "doc_body_match"."company_id" = ${companyId}
      ${bodyAgentGuard}
      AND ("doc_body_match"."title" IS NULL OR "doc_body_match"."title" NOT ILIKE ${pattern})
      AND "doc_body_match"."latest_body" ILIKE ${pattern}
  )`;
}

export function createDocumentArtifactSearchResolver(
  db: Pick<Db, "execute">,
  companyId: string,
  pattern: string,
  options?: { agentAuthoredOnly?: boolean },
): DocumentArtifactSearchResolver {
  let broadPromise: Promise<boolean> | null = null;
  let conditionPromise: Promise<SQL<boolean>> | null = null;
  const isBroadMatch = () => {
    broadPromise ??= probeBroadDocumentArtifactSearch(db, companyId, pattern, options);
    return broadPromise;
  };
  const resolver: DocumentArtifactSearchResolver = () => {
    conditionPromise ??= isBroadMatch().then((broadDocumentMatch) =>
      documentArtifactSearchCondition(companyId, pattern, {
        broadDocumentMatch,
        agentAuthoredOnly: options?.agentAuthoredOnly,
      }),
    );
    return conditionPromise;
  };
  resolver.isBroadMatch = isBroadMatch;
  return resolver;
}

export async function countMatchingDocumentArtifacts(
  db: Db,
  companyId: string,
  resolveSearchCondition: DocumentArtifactSearchResolver,
  extraIssueConditions: SQL[],
): Promise<number> {
  const documentArtifactConditions: SQL[] = [
    eq(documents.companyId, companyId),
    or(isNotNull(documents.createdByAgentId), isNotNull(documents.updatedByAgentId))!,
    notInArray(issueDocuments.key, [...SYSTEM_ISSUE_DOCUMENT_KEYS]),
    await resolveSearchCondition(),
    ...extraIssueConditions,
  ];
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(issueDocuments)
    .innerJoin(
      documents,
      and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, issueDocuments.companyId)),
    )
    .innerJoin(
      issues,
      and(eq(issueDocuments.issueId, issues.id), eq(issues.companyId, issueDocuments.companyId)),
    )
    .where(and(...documentArtifactConditions));
  return Number(rows[0]?.count ?? 0);
}

export function workProductArtifactSearchCondition(companyId: string, pattern: string): SQL<boolean> {
  return sql<boolean>`${issueWorkProducts.id} IN (
    SELECT "wp_match"."id"
    FROM ${issueWorkProducts} AS "wp_match"
    WHERE "wp_match"."company_id" = ${companyId}
      AND ("wp_match"."title" ILIKE ${pattern} OR "wp_match"."summary" ILIKE ${pattern})
    UNION ALL
    ${issueLinkedMatchArms(companyId, pattern, issueWorkProducts, "id")}
  )`;
}

export function attachmentArtifactSearchCondition(companyId: string, pattern: string): SQL<boolean> {
  return sql<boolean>`${issueAttachments.id} IN (
    SELECT "att_match"."id"
    FROM ${issueAttachments} AS "att_match"
    INNER JOIN ${assets} AS "asset_match"
      ON "att_match"."asset_id" = "asset_match"."id"
      AND "asset_match"."company_id" = "att_match"."company_id"
    WHERE "att_match"."company_id" = ${companyId}
      AND "asset_match"."original_filename" ILIKE ${pattern}
    UNION ALL
    ${issueLinkedMatchArms(companyId, pattern, issueAttachments, "id")}
  )`;
}

export function dedupeWorkProductTextMatchCondition(pattern: string): SQL<boolean> {
  return sql<boolean>`(
    "dedupe_work_product"."title" ILIKE ${pattern}
    OR "dedupe_work_product"."summary" ILIKE ${pattern}
    OR ${issues.identifier} ILIKE ${pattern}
    OR ${issues.title} ILIKE ${pattern}
  )`;
}

export function dedupeWorkProductNotExistsCondition(options?: {
  companyId?: string;
  materializeCompanyWide?: boolean;
  scopedToIssues?: boolean;
  kindCondition?: SQL;
  pattern?: string;
}): SQL<boolean> {
  // On large grouped non-search attachment reads, materialize attachment-backed
  // work product keys once (`OFFSET 0`), bounded to issues that actually own
  // non-comment attachments in the company, so generic plans use a single-pass
  // Hash Anti Join instead of hundreds of correlated Nested Loop probes while
  // small ungrouped/picker pages retain bounded correlated index lookups.
  if (options?.companyId && options.materializeCompanyWide && !options.scopedToIssues && !options.pattern) {
    const innerConditions: SQL[] = [
      sql`"dedupe_work_product"."company_id" = ${options.companyId}`,
      sql`"dedupe_work_product"."type" = 'artifact'`,
      sql`"dedupe_work_product"."provider" = 'paperclip'`,
      sql`("dedupe_work_product"."metadata"->>'attachmentId') IS NOT NULL`,
      sql`"dedupe_work_product"."issue_id" IN (
        SELECT "ia_cand"."issue_id"
        FROM ${issueAttachments} AS "ia_cand"
        WHERE "ia_cand"."company_id" = ${options.companyId}
          AND "ia_cand"."issue_comment_id" IS NULL
      )`,
    ];
    if (options.kindCondition) innerConditions.push(options.kindCondition);
    return sql<boolean>`NOT EXISTS (
      SELECT 1
      FROM (
        SELECT
          "dedupe_work_product"."issue_id" AS "wp_issue_id",
          ("dedupe_work_product"."metadata"->>'attachmentId') AS "wp_attachment_id"
        FROM ${issueWorkProducts} AS "dedupe_work_product"
        WHERE ${sql.join(innerConditions, sql` AND `)}
        OFFSET 0
      ) AS "dedupe_wp"
      WHERE "dedupe_wp"."wp_issue_id" = ${issueAttachments.issueId}
        AND "dedupe_wp"."wp_attachment_id" = ${issueAttachments.id}::text
    )`;
  }

  const conditions: SQL[] = [
    sql`"dedupe_work_product"."company_id" = ${issueAttachments.companyId}`,
    sql`"dedupe_work_product"."issue_id" = ${issueAttachments.issueId}`,
    sql`"dedupe_work_product"."type" = 'artifact'`,
    sql`"dedupe_work_product"."provider" = 'paperclip'`,
    sql`"dedupe_work_product"."metadata"->>'attachmentId' = ${issueAttachments.id}::text`,
  ];
  if (options?.kindCondition) conditions.push(options.kindCondition);
  if (options?.pattern) conditions.push(dedupeWorkProductTextMatchCondition(options.pattern));
  return sql<boolean>`NOT EXISTS (
    SELECT 1
    FROM ${issueWorkProducts} AS "dedupe_work_product"
    WHERE ${sql.join(conditions, sql` AND `)}
  )`;
}

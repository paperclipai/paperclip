import { and, eq, isNotNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { assets, documents, issueAttachments, issueDocuments, issues, issueWorkProducts } from "@paperclipai/db";
import { SYSTEM_ISSUE_DOCUMENT_KEYS } from "@paperclipai/shared";

const BROAD_DOCUMENT_BODY_HIT_FLOOR = 40;
const BROAD_DOCUMENT_SAMPLE_LIMIT = 24;
const BROAD_DOCUMENT_SAMPLE_MIN_COUNT = 10;

export type DocumentArtifactSearchResolver = () => Promise<SQL<boolean>>;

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

function nonToastDocumentMatchArms(companyId: string, pattern: string): SQL {
  return sql`SELECT "doc_title_match"."id"
    FROM ${documents} AS "doc_title_match"
    WHERE "doc_title_match"."company_id" = ${companyId}
      AND "doc_title_match"."title" ILIKE ${pattern}
    UNION ALL
    ${issueLinkedMatchArms(companyId, pattern, issueDocuments, "document_id")}`;
}

function hasUsableTrigramLiteral(pattern: string): boolean {
  let run = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      if (i + 1 < pattern.length) {
        run += 1;
        if (run >= 3) return true;
        i += 1;
      }
      continue;
    }
    if (ch === "%" || ch === "_") {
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
): Promise<boolean> {
  if (typeof db?.execute !== "function" || !hasUsableTrigramLiteral(pattern)) return false;
  const rows = (await db.execute(sql`
    WITH "body_match_floor" AS (
      SELECT 1 AS "ok"
      FROM ${documents}
      WHERE "company_id" = ${companyId}
        AND "latest_body" ILIKE ${pattern}
      LIMIT ${sql.raw(String(BROAD_DOCUMENT_BODY_HIT_FLOOR))}
    ),
    "sampled_ids" AS (
      SELECT "d"."id"
      FROM ${documents} AS "d"
      WHERE "d"."company_id" = ${companyId}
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
  `)) as unknown as Array<{ matched?: number | string; sampled?: number | string }> | undefined;
  const matched = Number(rows?.[0]?.matched ?? 0);
  const sampled = Number(rows?.[0]?.sampled ?? 0);
  return sampled >= BROAD_DOCUMENT_SAMPLE_MIN_COUNT && matched * 5 >= sampled * 2;
}

export function documentArtifactSearchCondition(
  companyId: string,
  pattern: string,
  options?: { broadDocumentMatch?: boolean },
): SQL<boolean> {
  if (options?.broadDocumentMatch) {
    return sql<boolean>`${issueDocuments.documentId} IN (
      WITH "non_toast_doc_hits" AS MATERIALIZED (
        SELECT DISTINCT "hit"."id"
        FROM (
          ${nonToastDocumentMatchArms(companyId, pattern)}
        ) AS "hit"
      ),
      "remaining_doc_candidates" AS MATERIALIZED (
        SELECT "doc_rem"."id"
        FROM ${documents} AS "doc_rem"
        LEFT JOIN "non_toast_doc_hits" AS "h" ON "h"."id" = "doc_rem"."id"
        WHERE "doc_rem"."company_id" = ${companyId}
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
  return sql<boolean>`${issueDocuments.documentId} IN (
    ${nonToastDocumentMatchArms(companyId, pattern)}
    UNION ALL
    SELECT "doc_body_match"."id"
    FROM ${documents} AS "doc_body_match"
    WHERE "doc_body_match"."company_id" = ${companyId}
      AND ("doc_body_match"."title" IS NULL OR "doc_body_match"."title" NOT ILIKE ${pattern})
      AND "doc_body_match"."latest_body" ILIKE ${pattern}
  )`;
}

export function createDocumentArtifactSearchResolver(
  db: Pick<Db, "execute">,
  companyId: string,
  pattern: string,
): DocumentArtifactSearchResolver {
  let conditionPromise: Promise<SQL<boolean>> | null = null;
  return () => {
    conditionPromise ??= probeBroadDocumentArtifactSearch(db, companyId, pattern)
      .then((broadDocumentMatch) => documentArtifactSearchCondition(companyId, pattern, { broadDocumentMatch }));
    return conditionPromise;
  };
}

export async function countMatchingDocumentArtifacts(
  db: Db,
  companyId: string,
  resolveSearchCondition: DocumentArtifactSearchResolver,
  extraIssueConditions: SQL[],
): Promise<number> {
  const documentArtifactConditions: SQL[] = [
    eq(issueDocuments.companyId, companyId),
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

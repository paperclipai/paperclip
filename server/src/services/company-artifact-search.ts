import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { assets, documents, issueAttachments, issueDocuments, issues, issueWorkProducts } from "@paperclipai/db";

const BROAD_DOCUMENT_ARTIFACT_SAMPLE_HALF_LIMIT = 20;
const BROAD_DOCUMENT_ARTIFACT_SAMPLE_MIN_HITS = 30;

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
  unionOperator: "UNION" | "UNION ALL" = "UNION ALL",
): SQL {
  const identCol = sql.raw(`"link_ident_match"."${linkColumn}"`);
  const titleCol = sql.raw(`"link_title_match"."${linkColumn}"`);
  const unionSql = sql.raw(unionOperator);
  return sql`SELECT ${identCol}
    FROM ${issues} AS "issue_ident_match"
    INNER JOIN ${linkTable} AS "link_ident_match"
      ON "link_ident_match"."issue_id" = "issue_ident_match"."id"
      AND "link_ident_match"."company_id" = "issue_ident_match"."company_id"
    WHERE "issue_ident_match"."company_id" = ${companyId}
      AND "issue_ident_match"."identifier" ILIKE ${pattern}
    ${unionSql}
    SELECT ${titleCol}
    FROM ${issues} AS "issue_title_match"
    INNER JOIN ${linkTable} AS "link_title_match"
      ON "link_title_match"."issue_id" = "issue_title_match"."id"
      AND "link_title_match"."company_id" = "issue_title_match"."company_id"
    WHERE "issue_title_match"."company_id" = ${companyId}
      AND "issue_title_match"."title" ILIKE ${pattern}`;
}

/** Sample oldest/newest documents to detect broad search terms before scanning TOASTed bodies. */
export async function probeBroadDocumentArtifactSearch(
  db: Pick<Db, "execute">,
  companyId: string,
  pattern: string,
): Promise<boolean> {
  if (typeof db?.execute !== "function") return false;
  const rows = (await db.execute(sql`
    SELECT count(*) FILTER (
      WHERE s.title ILIKE ${pattern} OR s.latest_body ILIKE ${pattern}
    )::int AS matched
    FROM (
      (
        SELECT body.title, body.latest_body
        FROM ${documents} body
        WHERE body.company_id = ${companyId}
        ORDER BY body.created_at ASC
        LIMIT ${sql.raw(String(BROAD_DOCUMENT_ARTIFACT_SAMPLE_HALF_LIMIT))}
      )
      UNION ALL
      (
        SELECT body.title, body.latest_body
        FROM ${documents} body
        WHERE body.company_id = ${companyId}
        ORDER BY body.created_at DESC
        LIMIT ${sql.raw(String(BROAD_DOCUMENT_ARTIFACT_SAMPLE_HALF_LIMIT))}
      )
    ) s
  `)) as unknown as Array<{ matched?: number | string }> | undefined;
  return Number(rows?.[0]?.matched ?? 0) >= BROAD_DOCUMENT_ARTIFACT_SAMPLE_MIN_HITS;
}

export function documentArtifactSearchCondition(
  companyId: string,
  pattern: string,
  options?: { broadDocumentMatch?: boolean },
): SQL<boolean> {
  if (options?.broadDocumentMatch) {
    return sql<boolean>`${issueDocuments.documentId} IN (
      WITH "non_toast_doc_hits" AS MATERIALIZED (
        SELECT "doc_title_match"."id"
        FROM ${documents} AS "doc_title_match"
        WHERE "doc_title_match"."company_id" = ${companyId}
          AND "doc_title_match"."title" ILIKE ${pattern}
        UNION
        ${issueLinkedMatchArms(companyId, pattern, issueDocuments, "document_id", "UNION")}
      ),
      "remaining_doc_candidates" AS MATERIALIZED (
        SELECT "doc_rem"."id"
        FROM ${documents} AS "doc_rem"
        LEFT JOIN "non_toast_doc_hits" AS "h" ON "h"."id" = "doc_rem"."id"
        WHERE "doc_rem"."company_id" = ${companyId}
          AND "h"."id" IS NULL
      )
      SELECT "id" FROM "non_toast_doc_hits"
      UNION ALL
      SELECT "doc_body_match"."id"
      FROM "remaining_doc_candidates" AS "rem"
      INNER JOIN ${documents} AS "doc_body_match"
        ON "doc_body_match"."id" = "rem"."id"
        AND "doc_body_match"."company_id" = ${companyId}
      WHERE CASE
        WHEN "rem"."id" IS NOT NULL THEN "doc_body_match"."latest_body" ILIKE ${pattern}
        ELSE false
      END
    )`;
  }
  return sql<boolean>`${issueDocuments.documentId} IN (
    SELECT "doc_title_match"."id"
    FROM ${documents} AS "doc_title_match"
    WHERE "doc_title_match"."company_id" = ${companyId}
      AND "doc_title_match"."title" ILIKE ${pattern}
    UNION ALL
    SELECT "doc_body_match"."id"
    FROM ${documents} AS "doc_body_match"
    WHERE "doc_body_match"."company_id" = ${companyId}
      AND ("doc_body_match"."title" IS NULL OR "doc_body_match"."title" NOT ILIKE ${pattern})
      AND "doc_body_match"."latest_body" ILIKE ${pattern}
    UNION ALL
    ${issueLinkedMatchArms(companyId, pattern, issueDocuments, "document_id")}
  )`;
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

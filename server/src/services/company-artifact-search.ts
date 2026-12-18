import { sql, type SQL } from "drizzle-orm";
import { assets, documents, issueAttachments, issueDocuments, issues, issueWorkProducts } from "@paperclipai/db";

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

export function documentArtifactSearchCondition(companyId: string, pattern: string): SQL<boolean> {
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

import { issueDisplayStatusSql } from "./issue-display-status.js";
import { externalConversationStateSql } from "./slack-conversation-state.js";
import { and, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  assets,
  companies,
  issueAttachments,
  issueWorkProducts,
  issues,
  projects,
} from "@paperclipai/db";
import {
  COMPANY_SEARCH_MAX_LIMIT,
  COMPANY_SEARCH_MAX_OFFSET,
  COMPANY_SEARCH_UPDATED_WITHIN_OPTIONS,
  COMPANY_ARTIFACTS_MAX_LIMIT,
  COMPANY_ARTIFACTS_MAX_QUERY_LENGTH,
  ISSUE_PRIORITIES,
  ISSUE_STATUSES,
  ISSUE_DISPLAY_STATUSES,
  type CompanyArtifact,
  type CompanySearchArtifactSummary,
  type CompanySearchCountType,
  type CompanySearchFilterOptionCounts,
  type CompanySearchIssueFilterKey,
  type CompanySearchQuery,
  type CompanySearchResponse,
  type CompanySearchResult,
  type CompanySearchScope,
  type CompanySearchSort,
  type CompanySearchUpdatedWithinOption,
} from "@paperclipai/shared";
import { companyArtifactsService } from "./company-artifacts.js";
import {
  attachmentArtifactSearchCondition,
  countMatchingDocumentArtifacts,
  createDocumentArtifactSearchResolver,
  workProductArtifactSearchCondition,
} from "./company-artifact-search.js";
import { companySearchExtractService } from "./company-search-extract.js";
import {
  artifactResult,
  iso,
  issueResult,
  priorityRank,
  routePrefix,
  scoreSimpleRow,
  type SimpleSearchRow,
} from "./company-search-results.js";
import {
  createSnippet,
  enrichIssueSnippets,
  matchTerms,
  type IssueSearchRow,
} from "./company-search-snippets.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { parseTaskSearch, runWithTaskSearchContextProbe, taskSearchCtes, taskSearchFieldMatch, taskSearchScore } from "./task-search.js";
import { listIssueStatusBlockerAttention } from "./issue-status-presentation.js";
import { sqlPositiveIntLiteral } from "../database-id-filter.js";

export const COMPANY_SEARCH_BRANCH_FETCH_LIMIT = COMPANY_SEARCH_MAX_OFFSET + COMPANY_SEARCH_MAX_LIMIT + 1;

type SearchResultWithSort = CompanySearchResult & {
  sortCreatedAt: string | null;
  sortPriorityRank: number;
};

type SearchAggregateRow = {
  kind: string;
  value: string | null;
  count: number | string;
};

function sqlTextArray(values: string[]) {
  if (values.length === 0) return sql`ARRAY[]::text[]`;
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
}

function noMatchSql() {
  return sql<boolean>`false`;
}

function emptySearchCounts(): Record<CompanySearchCountType, number> {
  return { issue: 0, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 };
}

function emptyFilterOptionCounts(): CompanySearchFilterOptionCounts {
  return {
    status: {},
    displayStatus: {},
    priority: {},
    assigneeAgentId: {},
    assigneeUserId: {},
    projectId: {},
    labelId: {},
    updatedWithin: {},
  };
}

/** Duration used by saved search membership and its deadline consumers. */
export function companySearchUpdatedWithinMs(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d+)(h|d|w|m)$/.exec(value);
  if (!match) return null;
  const amount = Number.parseInt(match[1]!, 10);
  const unit = match[2];
  const hours = unit === "h" ? amount : unit === "d" ? amount * 24 : unit === "w" ? amount * 24 * 7 : amount * 24 * 30;
  return hours * 60 * 60 * 1000;
}

function updatedWithinStart(value: string | undefined, now = new Date()): Date | null {
  const duration = companySearchUpdatedWithinMs(value);
  return duration === null ? null : new Date(now.getTime() - duration);
}

function issueOnlyFiltersActive(query: CompanySearchQuery) {
  return (query.status.length > 0 || query.displayStatus.length > 0)
    || query.priority.length > 0
    || query.assigneeAgentId !== undefined
    || Boolean(query.assigneeUserId)
    || Boolean(query.projectId)
    || Boolean(query.labelId)
    || Boolean(query.updatedWithin)
    || Boolean(query.updatedAfter);
}

function activeIssueFilters(query: CompanySearchQuery): Array<{ key: CompanySearchIssueFilterKey; values: string[] }> {
  const filters: Array<{ key: CompanySearchIssueFilterKey; values: string[] }> = [];
  if (query.status.length > 0 || query.displayStatus.length > 0) filters.push({ key: "status", values: [...query.status, ...query.displayStatus] });
  if (query.assigneeAgentId !== undefined) filters.push({ key: "assigneeAgentId", values: [query.assigneeAgentId ?? "null"] });
  if (query.assigneeUserId) filters.push({ key: "assigneeUserId", values: [query.assigneeUserId] });
  if (query.projectId) filters.push({ key: "projectId", values: [query.projectId] });
  if (query.labelId) filters.push({ key: "labelId", values: [query.labelId] });
  if (query.priority.length > 0) filters.push({ key: "priority", values: query.priority });
  if (query.updatedWithin) filters.push({ key: "updatedWithin", values: [query.updatedWithin] });
  if (query.updatedAfter) filters.push({ key: "updatedAfter", values: [query.updatedAfter] });
  return filters;
}

function queryWithoutFilter(query: CompanySearchQuery, key: CompanySearchIssueFilterKey): CompanySearchQuery {
  return {
    ...query,
    status: key === "status" ? [] : query.status,
    displayStatus: key === "status" ? [] : query.displayStatus,
    priority: key === "priority" ? [] : query.priority,
    assigneeAgentId: key === "assigneeAgentId" ? undefined : query.assigneeAgentId,
    assigneeUserId: key === "assigneeUserId" ? undefined : query.assigneeUserId,
    projectId: key === "projectId" ? undefined : query.projectId,
    labelId: key === "labelId" ? undefined : query.labelId,
    updatedWithin: key === "updatedWithin" ? undefined : query.updatedWithin,
    updatedAfter: key === "updatedAfter" ? undefined : query.updatedAfter,
  };
}

function queryWithoutIssueFilters(query: CompanySearchQuery): CompanySearchQuery {
  return {
    ...query,
    status: [],
    displayStatus: [],
    priority: [],
    assigneeAgentId: undefined,
    assigneeUserId: undefined,
    projectId: undefined,
    labelId: undefined,
    updatedWithin: undefined,
    updatedAfter: undefined,
  };
}

function issueFilterConditions(companyId: string, query: CompanySearchQuery, omit?: CompanySearchIssueFilterKey): SQL[] {
  const conditions: SQL[] = [];
  if (omit !== "status" && query.displayStatus.length) conditions.push(inArray(issueDisplayStatusSql(), query.displayStatus));
  if (omit !== "status" && query.status.length > 0) {
    conditions.push(query.status.length === 1 ? eq(issues.status, query.status[0]!) : inArray(issues.status, query.status));
  }
  if (omit !== "priority" && query.priority.length > 0) {
    conditions.push(query.priority.length === 1 ? eq(issues.priority, query.priority[0]!) : inArray(issues.priority, query.priority));
  }
  if (omit !== "assigneeAgentId" && query.assigneeAgentId !== undefined) {
    conditions.push(query.assigneeAgentId === null ? isNull(issues.assigneeAgentId) : eq(issues.assigneeAgentId, query.assigneeAgentId));
  }
  if (omit !== "assigneeUserId" && query.assigneeUserId) {
    conditions.push(eq(issues.assigneeUserId, query.assigneeUserId));
  }
  if (omit !== "projectId" && query.projectId) conditions.push(eq(issues.projectId, query.projectId));
  if (omit !== "labelId" && query.labelId) {
    conditions.push(sql<boolean>`
      EXISTS (
        SELECT 1
        FROM issue_labels search_filter_labels
        WHERE search_filter_labels.company_id = ${companyId}
          AND search_filter_labels.issue_id = ${issues.id}
          AND search_filter_labels.label_id = ${query.labelId}
      )
    `);
  }
  if (omit !== "updatedWithin") {
    const updatedWithin = updatedWithinStart(query.updatedWithin);
    if (updatedWithin) conditions.push(gte(issues.updatedAt, updatedWithin));
  }
  if (omit !== "updatedAfter" && query.updatedAfter) {
    conditions.push(gte(issues.updatedAt, new Date(query.updatedAfter)));
  }
  return conditions;
}

// Facet conditions expressed against the `m` alias of the aggregate
// matched-issues CTE (plain columns, no drizzle table references).
function matchedFacetConditions(companyId: string, query: CompanySearchQuery, omit?: CompanySearchIssueFilterKey): SQL[] {
  const conditions: SQL[] = [];
  if (omit !== "status" && query.displayStatus.length) conditions.push(sql`m.display_status = ANY(${sqlTextArray(query.displayStatus)})`);
  if (omit !== "status" && query.status.length > 0) {
    conditions.push(sql`m.status = ANY(${sqlTextArray(query.status)})`);
  }
  if (omit !== "priority" && query.priority.length > 0) {
    conditions.push(sql`m.priority = ANY(${sqlTextArray(query.priority)})`);
  }
  if (omit !== "assigneeAgentId" && query.assigneeAgentId !== undefined) {
    conditions.push(query.assigneeAgentId === null
      ? sql`m.assignee_agent_id IS NULL`
      : sql`m.assignee_agent_id = ${query.assigneeAgentId}`);
  }
  if (omit !== "assigneeUserId" && query.assigneeUserId) {
    conditions.push(sql`m.assignee_user_id = ${query.assigneeUserId}`);
  }
  if (omit !== "projectId" && query.projectId) {
    conditions.push(sql`m.project_id = ${query.projectId}`);
  }
  if (omit !== "labelId" && query.labelId) {
    conditions.push(sql`
      EXISTS (
        SELECT 1
        FROM issue_labels facet_filter_labels
        WHERE facet_filter_labels.company_id = ${companyId}
          AND facet_filter_labels.issue_id = m.id
          AND facet_filter_labels.label_id = ${query.labelId}
      )
    `);
  }
  if (omit !== "updatedWithin") {
    const updatedWithin = updatedWithinStart(query.updatedWithin);
    // ISO strings: raw sql params bypass drizzle's column-level Date mapping.
    if (updatedWithin) conditions.push(sql`m.updated_at >= ${updatedWithin.toISOString()}::timestamptz`);
  }
  if (omit !== "updatedAfter" && query.updatedAfter) {
    conditions.push(sql`m.updated_at >= ${new Date(query.updatedAfter).toISOString()}::timestamptz`);
  }
  return conditions;
}

function stripInternalSortFields(result: SearchResultWithSort): CompanySearchResult {
  const { sortCreatedAt: _sortCreatedAt, sortPriorityRank: _sortPriorityRank, ...publicResult } = result;
  return publicResult;
}

function compareSearchResults(sort: CompanySearchSort) {
  return (left: SearchResultWithSort, right: SearchResultWithSort) => {
    if (sort === "updated") {
      const updated = (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
      if (updated !== 0) return updated;
      if (right.score !== left.score) return right.score - left.score;
    } else if (sort === "created") {
      const created = (right.sortCreatedAt ?? "").localeCompare(left.sortCreatedAt ?? "");
      if (created !== 0) return created;
      const updated = (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
      if (updated !== 0) return updated;
    } else if (sort === "priority") {
      const priority = left.sortPriorityRank - right.sortPriorityRank;
      if (priority !== 0) return priority;
      const updated = (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
      if (updated !== 0) return updated;
      if (right.score !== left.score) return right.score - left.score;
    } else {
      if (right.score !== left.score) return right.score - left.score;
      const updated = (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
      if (updated !== 0) return updated;
    }
    return right.id.localeCompare(left.id);
  };
}

function scopeIncludesIssues(scope: CompanySearchScope) {
  return scope === "all" || scope === "issues" || scope === "comments" || scope === "documents";
}

function scopeIncludesAgents(scope: CompanySearchScope) {
  return scope === "all" || scope === "agents";
}

function scopeIncludesArtifacts(scope: CompanySearchScope) {
  return scope === "all" || scope === "artifacts";
}

function scopeIncludesProjects(scope: CompanySearchScope) {
  return scope === "all" || scope === "projects";
}

function simpleTextCondition(fields: SQL[], containsPattern: string, tokenPatternArray: SQL) {
  const phraseConditions = fields.map((field) => sql<boolean>`${field} ILIKE ${containsPattern}`);
  const tokenConditions = fields.map((field) => sql<boolean>`${field} ILIKE ANY(${tokenPatternArray})`);
  return sql<boolean>`(${sql.join([...phraseConditions, ...tokenConditions], sql` OR `)})`;
}

export function companySearchBranchFetchLimit(limit: number, offset = 0) {
  const normalizedLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : COMPANY_SEARCH_MAX_LIMIT;
  const normalizedOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  return Math.min(COMPANY_SEARCH_BRANCH_FETCH_LIMIT, normalizedOffset + normalizedLimit + 1);
}

export function companySearchService(db: Db) {
  const extractService = companySearchExtractService(db);
  return {
    extract: extractService.extract,
    search: async (
      companyId: string,
      query: CompanySearchQuery,
      options?: { issueReadCondition?: SQL<boolean>; projectReadCondition?: SQL<boolean>; onNextMembershipChange?: (at: Date | null) => void;
        /** Restrict result kinds before pagination; retain the requested text-match scope. */
        issueResultsOnly?: boolean },
    ): Promise<CompanySearchResponse> => {
      const taskSearch = parseTaskSearch(query.q);
      const normalizedQuery = taskSearch.normalizedQuery;
      const hasSearchText = normalizedQuery.length > 0;
      const tokens = taskSearch.tokens;
      const scope = query.scope;
      const sort = query.sort;
      const limit = query.limit;
      const offset = query.offset;
      if ((!hasSearchText && !issueOnlyFiltersActive(query)) || (options?.issueResultsOnly && !scopeIncludesIssues(scope))) {
        options?.onNextMembershipChange?.(null);
        return {
          query: query.q,
          normalizedQuery,
          scope,
          sort,
          limit,
          offset,
          results: [],
          countsByType: emptySearchCounts(),
          filterOptionCounts: emptyFilterOptionCounts(),
          zeroResults: null,
          hasMore: false,
        };
      }

      const fetchLimit = companySearchBranchFetchLimit(limit, offset);
      const fetchLimitSql = sqlPositiveIntLiteral(fetchLimit);
      const tokenPatternArray = sqlTextArray(taskSearch.patterns);
      const containsPattern = hasSearchText && tokens.length > 0 ? taskSearch.containsPattern : "__paperclip_no_match__";
      const tokenCount = tokens.length;

      const issueFilters = issueFilterConditions(companyId, query);
      const hasIssueOnlyFilters = issueOnlyFiltersActive(query);

      // Scope conditions over precomputed flag columns (alias-qualified).
      function flagTextMatch(alias: string) {
        return sql<boolean>`(${sql.raw(alias)}.issue_coverage = ${tokenCount}
          OR ${sql.raw(alias)}.ident_exact OR ${sql.raw(alias)}.ident_starts)`;
      }
      function flagFuzzyMatch(alias: string) {
        return sql<boolean>`${sql.raw(alias)}.fuzzy_title`;
      }
      function flagScopeCondition(alias: string, forScope: CompanySearchScope): SQL<boolean> {
        if (!hasSearchText) {
          return forScope === "comments" || forScope === "documents" ? noMatchSql() : sql<boolean>`true`;
        }
        if (forScope === "comments") return sql<boolean>`${sql.raw(alias)}.comment_match`;
        if (forScope === "documents") return sql<boolean>`${sql.raw(alias)}.document_match`;
        if (forScope === "issues") return sql<boolean>`(${flagTextMatch(alias)} OR ${flagFuzzyMatch(alias)})`;
        return sql<boolean>`true`;
      }

      // --- combined issue results + aggregates statement ---------------------
      // One statement computes everything issue-side: the comment/document
      // match sets and the matched-issues CTE (flags + per-token coverage) are
      // materialized once, then a UNION ALL fans out into the ranked result
      // page and every count (type counts, facet option counts, updated-within
      // buckets, and totals for zero-result recovery) as cheap aggregations.
      type IssueAggregates = {
        typeCounts: { issue: number; comment: number; document: number };
        filterOptionCounts: CompanySearchFilterOptionCounts;
        totals: { current: number; unfiltered: number; omit: Partial<Record<CompanySearchIssueFilterKey, number>> };
      };
      type IssueSearchData = {
        rows: IssueSearchRow[];
        aggregates: IssueAggregates;
        externalStateById: Map<string, "active" | "waiting" | null>;
        blockerAttention: Awaited<ReturnType<typeof listIssueStatusBlockerAttention>>;
      };

      async function fetchIssueSearchData(): Promise<IssueSearchData> {
        if (!scopeIncludesIssues(scope)) {
          options?.onNextMembershipChange?.(null);
          return {
            rows: [],
            aggregates: {
              typeCounts: { issue: 0, comment: 0, document: 0 },
              filterOptionCounts: emptyFilterOptionCounts(),
              totals: { current: 0, unfiltered: 0, omit: {} },
            },
            externalStateById: new Map(),
            blockerAttention: new Map(),
          };
        }
        const filtersActive = activeIssueFilters(query);
        const scopeCond = flagScopeCondition("m", scope);
        const optionCond = scopeIncludesIssues(scope) ? scopeCond : flagScopeCondition("m", "all");
        const titleCond: SQL<boolean> = hasSearchText ? sql<boolean>`(${flagTextMatch("m")} OR ${flagFuzzyMatch("m")})` : sql<boolean>`true`;
        const facetsAll = matchedFacetConditions(companyId, query);
        const branchWhere = (conditions: SQL[]) =>
          conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``;
        // Count branches must match the result branch's column list; the
        // trailing NULLs pad the issue data columns.
        const countTail = sql`, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::timestamptz, NULL::timestamptz, NULL::double precision, NULL::text[]`;
        const branches: SQL[] = [];

        const wantResultRows = scopeIncludesIssues(scope)
          && !(!hasSearchText && (scope === "comments" || scope === "documents"));
        if (wantResultRows) {
          const scoreSql = taskSearchScore(taskSearch);
          const priorityOrderSql = sql`CASE m.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
          const orderBySql = sort === "updated"
            ? sql`m.updated_at DESC, score DESC, m.id DESC`
            : sort === "created"
              ? sql`m.created_at DESC, m.updated_at DESC, m.id DESC`
              : sort === "priority"
                ? sql`${priorityOrderSql} ASC, m.updated_at DESC, score DESC, m.id DESC`
                : sql`score DESC, m.updated_at DESC, m.id DESC`;
          const matchedFieldsSql = hasSearchText
            ? sql`array_remove(ARRAY[
                CASE WHEN ranked.ident_exact OR ranked.ident_starts
                  OR issue_text.identifier ILIKE ${containsPattern}
                  OR ${taskSearchFieldMatch(sql`issue_text.identifier`, taskSearch)} THEN 'identifier' END,
                CASE WHEN ${taskSearchFieldMatch(sql`issue_text.title`, taskSearch)}
                  OR ranked.fuzzy_title THEN 'title' END,
                CASE WHEN ${taskSearchFieldMatch(sql`issue_text.description`, taskSearch)} THEN 'description' END,
                CASE WHEN ranked.comment_match THEN 'comment' END,
                CASE WHEN ranked.document_match THEN 'document' END
              ], NULL)::text[]`
            : sql`ARRAY[]::text[]`;
          branches.push(sql`(
            SELECT
              'result'::text AS kind,
              NULL::text AS value,
              0 AS count,
              ranked.id,
              ranked.identifier,
              ranked.title,
              issue_text.description,
              ranked.status,
              ranked.display_status AS "displayStatus",
              ranked.priority,
              ranked.assignee_agent_id AS "assigneeAgentId",
              ranked.assignee_user_id AS "assigneeUserId",
              ranked.project_id AS "projectId",
              ranked.created_at AS "createdAt",
              ranked.updated_at AS "updatedAt",
              ranked.score,
              ${matchedFieldsSql} AS "matchedFields"
            FROM (
              SELECT
                m.id,
                m.identifier,
                m.title,
                m.status,
                m.display_status,
                m.priority,
                m.assignee_agent_id,
                m.assignee_user_id,
                m.project_id,
                m.created_at,
                m.updated_at,
                m.ident_exact,
                m.ident_starts,
                m.fuzzy_title,
                m.comment_match,
                m.document_match,
                ${scoreSql} AS score
              FROM matched m
              ${branchWhere([...facetsAll, scopeCond])}
              ORDER BY ${orderBySql}
              LIMIT ${fetchLimitSql}
            ) ranked
            INNER JOIN issues issue_text
              ON issue_text.id = ranked.id
              AND issue_text.company_id = ${companyId}
          )`);
        }

        const filterExpr = (conditions: SQL[]) =>
          conditions.length > 0 ? sql`FILTER (WHERE ${sql.join(conditions, sql` AND `)})` : sql``;
        const scalarSelects: SQL[] = [];
        const scalarValues: SQL[] = [];
        let scalarIndex = 0;
        const addScalarCount = (kind: string, value: string | null, conditions: SQL[]) => {
          const alias = sql.raw(`c_${scalarIndex++}`);
          scalarSelects.push(sql`count(*) ${filterExpr(conditions)}::int AS ${alias}`);
          scalarValues.push(sql`(${kind}::text, ${value === null ? sql`NULL::text` : sql`${value}::text`}, agg.${alias})`);
        };

        if (scope === "all" || scope === "issues") {
          addScalarCount("type:issue", null, [...facetsAll, titleCond]);
        }
        if (hasSearchText && (scope === "all" || scope === "comments")) {
          addScalarCount("type:comment", null, [...facetsAll, flagScopeCondition("m", "comments")]);
        }
        if (hasSearchText && (scope === "all" || scope === "documents")) {
          addScalarCount("type:document", null, [...facetsAll, flagScopeCondition("m", "documents")]);
        }

        const updatedBaseQuery = { ...query, updatedWithin: undefined, updatedAfter: undefined };
        const updatedBaseFacets = matchedFacetConditions(companyId, updatedBaseQuery);
        for (const option of COMPANY_SEARCH_UPDATED_WITHIN_OPTIONS) {
          const start = updatedWithinStart(option);
          if (!start) continue;
          addScalarCount("facet:updatedWithin", option, [
            optionCond,
            ...updatedBaseFacets,
            sql`m.updated_at >= ${start.toISOString()}::timestamptz`,
          ]);
        }

        if (scopeIncludesIssues(scope)) {
          addScalarCount("total:current", null, [scopeCond, ...facetsAll]);
          if (filtersActive.length > 0) {
            addScalarCount("total:unfiltered", null, [scopeCond]);
            for (const filter of filtersActive) {
              addScalarCount(`total:omit:${filter.key}`, null, [scopeCond, ...matchedFacetConditions(companyId, query, filter.key)]);
            }
          }
        }

        const membershipWindow = companySearchUpdatedWithinMs(query.updatedWithin);
        if (options?.onNextMembershipChange && membershipWindow !== null && scopeIncludesIssues(scope)) {
          // Includes rows outside the visible page: their expiry can move an
          // offset/priority-ranked result into the watched set without a write.
          const expiryAlias = sql.raw(`t_${scalarIndex++}`);
          scalarSelects.push(sql`min(m.updated_at) ${filterExpr([scopeCond, ...facetsAll])}::text AS ${expiryAlias}`);
          scalarValues.push(sql`('membership-expiry'::text, agg.${expiryAlias}, 0::int)`);
        }

        if (scalarSelects.length > 0) {
          branches.push(sql`
            SELECT v.kind, v.value, v.count ${countTail}
            FROM (
              SELECT ${sql.join(scalarSelects, sql`, `)}
              FROM matched m
            ) agg
            CROSS JOIN LATERAL (
              VALUES ${sql.join(scalarValues, sql`, `)}
            ) AS v(kind, value, count)
          `);
        }

        const activeFilterKeySet = new Set(filtersActive.map((filter) => filter.key));
        const facetSpecs: Array<{
          kind: string;
          columnSql: SQL;
          omit: CompanySearchIssueFilterKey;
          nonNull?: boolean;
        }> = [
          { kind: "facet:status", columnSql: sql`m.status`, omit: "status" },
          { kind: "facet:displayStatus", columnSql: sql`m.display_status`, omit: "status" },
          { kind: "facet:priority", columnSql: sql`m.priority`, omit: "priority" },
          { kind: "facet:assigneeAgentId", columnSql: sql`m.assignee_agent_id`, omit: "assigneeAgentId", nonNull: true },
          { kind: "facet:assigneeUserId", columnSql: sql`m.assignee_user_id`, omit: "assigneeUserId", nonNull: true },
          { kind: "facet:projectId", columnSql: sql`m.project_id`, omit: "projectId", nonNull: true },
        ];
        const facetGroups = new Map<string, { omit?: CompanySearchIssueFilterKey; specs: typeof facetSpecs }>();
        for (const spec of facetSpecs) {
          const groupKey = activeFilterKeySet.has(spec.omit) ? spec.omit : "__all__";
          let group = facetGroups.get(groupKey);
          if (!group) {
            group = { omit: groupKey === "__all__" ? undefined : spec.omit, specs: [] };
            facetGroups.set(groupKey, group);
          }
          group.specs.push(spec);
        }
        for (const { omit, specs } of facetGroups.values()) {
          const groupConditions = [optionCond, ...matchedFacetConditions(companyId, query, omit)];
          if (specs.length === 1) {
            const spec = specs[0]!;
            const extra = spec.nonNull ? [sql`${spec.columnSql} IS NOT NULL`] : [];
            branches.push(sql`
              SELECT ${spec.kind}::text AS kind, ${spec.columnSql}::text AS value, count(*)::int AS count ${countTail}
              FROM matched m
              ${branchWhere([...groupConditions, ...extra])}
              GROUP BY 2
            `);
          } else {
            const kindCases = specs.map((spec) => sql`WHEN grouping(${spec.columnSql}) = 0 THEN ${spec.kind}::text`);
            const valueCases = specs.map((spec) => sql`WHEN grouping(${spec.columnSql}) = 0 THEN ${spec.columnSql}::text`);
            const groupingSets = specs.map((spec) => sql`(${spec.columnSql})`);
            branches.push(sql`
              SELECT
                CASE ${sql.join(kindCases, sql` `)} END AS kind,
                CASE ${sql.join(valueCases, sql` `)} END AS value,
                count(*)::int AS count
                ${countTail}
              FROM matched m
              ${branchWhere(groupConditions)}
              GROUP BY GROUPING SETS (${sql.join(groupingSets, sql`, `)})
            `);
          }
        }

        branches.push(sql`
          SELECT 'facet:labelId' AS kind, matched_labels.label_id::text AS value, ${issueFilters.length === 0 ? sql`count(*)::int` : sql`count(DISTINCT m.id)::int`} AS count ${countTail}
          FROM matched m
          INNER JOIN issue_labels matched_labels
            ON matched_labels.issue_id = m.id
            AND matched_labels.company_id = ${companyId}
          ${branchWhere([optionCond, ...matchedFacetConditions(companyId, query, "labelId")])}
          GROUP BY 2
        `);

        const resultRows = await runWithTaskSearchContextProbe(
          db,
          companyId,
          taskSearch,
          scope !== "issues",
          (execDb, contextProbe, extra) =>
            execDb.execute(sql`
              ${taskSearchCtes(companyId, taskSearch, scope !== "issues", and(...issueFilters), options?.issueReadCondition, {
                includeDisplayStatus: true,
                includeFieldMatchFlags: false,
                contextProbe,
                literalCandidateIds: extra?.literalCandidateIds,
                useFuzzyTrgmPrefilter: extra?.useFuzzyTrgmPrefilter,
                preserveFuzzyContextFlags: true,
              })}
              ${sql.join(branches, sql` UNION ALL `)}
            `) as unknown as Promise<Array<SearchAggregateRow & Omit<IssueSearchRow, "commentSnippet" | "commentId" | "documentSnippet" | "documentTitle" | "documentKey">>>,
          { enableRareTokenProbe: true },
        );

        const aggregates: IssueAggregates = {
          typeCounts: { issue: 0, comment: 0, document: 0 },
          filterOptionCounts: emptyFilterOptionCounts(),
          totals: { current: 0, unfiltered: 0, omit: {} },
        };
        const issueRowsRaw: IssueSearchRow[] = [];
        let nextMembershipChange: Date | null = null;
        for (const row of resultRows) {
          if (row.kind === "result") {
            issueRowsRaw.push({
              id: row.id,
              identifier: row.identifier,
              title: row.title,
              description: row.description,
              status: row.status,
              displayStatus: row.displayStatus,
              priority: row.priority,
              assigneeAgentId: row.assigneeAgentId,
              assigneeUserId: row.assigneeUserId,
              projectId: row.projectId,
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
              score: row.score,
              matchedFields: row.matchedFields,
              commentSnippet: null,
              commentId: null,
              documentSnippet: null,
              documentTitle: null,
              documentKey: null,
            });
            continue;
          }
          if (row.kind === "membership-expiry" && row.value && membershipWindow !== null) {
            nextMembershipChange = new Date(new Date(row.value).getTime() + membershipWindow + 1);
          }
          const count = Number(row.count ?? 0);
          if (row.kind === "type:issue") aggregates.typeCounts.issue = count;
          else if (row.kind === "type:comment") aggregates.typeCounts.comment = count;
          else if (row.kind === "type:document") aggregates.typeCounts.document = count;
          else if (row.kind === "facet:displayStatus" && row.value && (ISSUE_DISPLAY_STATUSES as readonly string[]).includes(row.value)) {
            aggregates.filterOptionCounts.displayStatus![row.value as keyof NonNullable<CompanySearchFilterOptionCounts["displayStatus"]>] = count;
          }
          else if (row.kind === "facet:status" && row.value && (ISSUE_STATUSES as readonly string[]).includes(row.value)) {
            aggregates.filterOptionCounts.status[row.value as keyof CompanySearchFilterOptionCounts["status"]] = count;
          } else if (row.kind === "facet:priority" && row.value && (ISSUE_PRIORITIES as readonly string[]).includes(row.value)) {
            aggregates.filterOptionCounts.priority[row.value as keyof CompanySearchFilterOptionCounts["priority"]] = count;
          } else if (row.kind === "facet:assigneeAgentId" && row.value) aggregates.filterOptionCounts.assigneeAgentId[row.value] = count;
          else if (row.kind === "facet:assigneeUserId" && row.value) aggregates.filterOptionCounts.assigneeUserId[row.value] = count;
          else if (row.kind === "facet:projectId" && row.value) aggregates.filterOptionCounts.projectId[row.value] = count;
          else if (row.kind === "facet:labelId" && row.value) aggregates.filterOptionCounts.labelId[row.value] = count;
          else if (row.kind === "facet:updatedWithin" && row.value) {
            aggregates.filterOptionCounts.updatedWithin[row.value as CompanySearchUpdatedWithinOption] = count;
          } else if (row.kind === "total:current") aggregates.totals.current = count;
          else if (row.kind === "total:unfiltered") aggregates.totals.unfiltered = count;
          else if (row.kind.startsWith("total:omit:")) {
            aggregates.totals.omit[row.kind.slice("total:omit:".length) as CompanySearchIssueFilterKey] = count;
          }
        }
        options?.onNextMembershipChange?.(nextMembershipChange);
        const issueRowIds = issueRowsRaw.map((row) => row.id);
        const [enrichedRows, externalStates, blockerAttention] = await Promise.all([
          enrichIssueSnippets(db, companyId, issueRowsRaw, taskSearch),
          issueRowIds.length > 0
            ? db
                .select({ id: issues.id, state: externalConversationStateSql() })
                .from(issues)
                .where(and(eq(issues.companyId, companyId), inArray(issues.id, issueRowIds)))
            : Promise.resolve([]),
          issueRowIds.length > 0
            ? listIssueStatusBlockerAttention(
                db,
                companyId,
                issueRowsRaw.map((row) => ({
                  id: row.id,
                  status: row.status,
                  displayStatus: row.displayStatus,
                  assigneeAgentId: row.assigneeAgentId,
                  assigneeUserId: row.assigneeUserId,
                })),
              )
            : Promise.resolve(new Map() as Awaited<ReturnType<typeof listIssueStatusBlockerAttention>>),
        ]);
        return {
          rows: enrichedRows,
          aggregates,
          externalStateById: new Map(externalStates.map((row) => [row.id, row.state])),
          blockerAttention,
        };
      }

      // --- agents / projects / artifacts ------------------------------------
      const simpleCondition = simpleTextCondition([
        sql`${agents.name}`,
        sql`${agents.role}`,
        sql`${agents.title}`,
        sql`${agents.capabilities}`,
      ], containsPattern, tokenPatternArray);
      const projectCondition = simpleTextCondition([
        sql`${projects.name}`,
        sql`${projects.description}`,
      ], containsPattern, tokenPatternArray);
      const projectReadCondition = options?.projectReadCondition ?? sql<boolean>`true`;

      async function fetchAgentsWithCount() {
        if (options?.issueResultsOnly || !hasSearchText || !scopeIncludesAgents(scope) || hasIssueOnlyFilters) {
          return { rows: [] as SimpleSearchRow[], count: 0 };
        }
        const rows = await db
          .select({
            id: agents.id,
            title: agents.name,
            description: agents.capabilities,
            role: agents.role,
            createdAt: agents.createdAt,
            updatedAt: agents.updatedAt,
            totalCount: sql<number>`count(*) OVER()::int`,
          })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), simpleCondition))
          .orderBy(desc(agents.updatedAt), desc(agents.id))
          .limit(fetchLimitSql as unknown as number);
        return { rows, count: Number(rows[0]?.totalCount ?? 0) };
      }

      async function fetchProjectsWithCount() {
        if (options?.issueResultsOnly || !hasSearchText || !scopeIncludesProjects(scope) || hasIssueOnlyFilters) {
          return { rows: [] as SimpleSearchRow[], count: 0 };
        }
        const rows = await db
          .select({
            id: projects.id,
            title: projects.name,
            description: projects.description,
            createdAt: projects.createdAt,
            updatedAt: projects.updatedAt,
            totalCount: sql<number>`count(*) OVER()::int`,
          })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt), projectCondition, projectReadCondition))
          .orderBy(desc(projects.updatedAt), desc(projects.id))
          .limit(fetchLimitSql as unknown as number);
        return { rows, count: Number(rows[0]?.totalCount ?? 0) };
      }

      const artifactQuery = normalizedQuery.slice(0, COMPANY_ARTIFACTS_MAX_QUERY_LENGTH);
      const artifactContainsPattern = artifactQuery.length > 0
        ? `%${artifactQuery.replace(/[\\%_]/g, (match) => `\\${match}`)}%`
        : "__paperclip_no_match__";
      const resolveDocumentSearchCondition = createDocumentArtifactSearchResolver(
        db,
        companyId,
        artifactContainsPattern,
        { agentAuthoredOnly: true },
      );

      async function countArtifacts(filters: CompanySearchQuery = query) {
        if (options?.issueResultsOnly || !hasSearchText) return 0;
        const artifactIssueFilters = issueFilterConditions(companyId, filters);
        const artifactIssueConditions = [
          eq(issues.companyId, companyId),
          visibleIssueCondition(),
          ...artifactIssueFilters,
          ...(options?.issueReadCondition ? [options.issueReadCondition] : []),
        ];
        const workProductConditions = [
          eq(issueWorkProducts.companyId, companyId),
          eq(issueWorkProducts.type, "artifact"),
          eq(issueWorkProducts.provider, "paperclip"),
          workProductArtifactSearchCondition(companyId, artifactContainsPattern),
          ...artifactIssueConditions,
        ];
        const dedupeWorkProductsSubquery = db
          .select({
            issueId: issueWorkProducts.issueId,
            attachmentId: sql<string>`${issueWorkProducts.metadata}->>'attachmentId'`.as("attachment_id"),
            textMatched: sql<boolean>`bool_or(${issueWorkProducts.title} ILIKE ${artifactContainsPattern} OR ${issueWorkProducts.summary} ILIKE ${artifactContainsPattern})`.as("text_matched"),
          })
          .from(issueWorkProducts)
          .where(and(
            eq(issueWorkProducts.companyId, companyId),
            eq(issueWorkProducts.type, "artifact"),
            eq(issueWorkProducts.provider, "paperclip"),
            sql`${issueWorkProducts.metadata}->>'attachmentId' IS NOT NULL`,
          ))
          .groupBy(issueWorkProducts.issueId, sql`${issueWorkProducts.metadata}->>'attachmentId'`)
          .as("dedupe_work_product");
        const attachmentConditions = [
          eq(issueAttachments.companyId, companyId),
          isNull(issueAttachments.issueCommentId),
          isNotNull(assets.createdByAgentId),
          sql<boolean>`(
            ${dedupeWorkProductsSubquery.attachmentId} IS NULL
            OR (
              NOT COALESCE(${dedupeWorkProductsSubquery.textMatched}, false)
              AND NOT COALESCE(${issues.identifier} ILIKE ${artifactContainsPattern}, false)
              AND NOT COALESCE(${issues.title} ILIKE ${artifactContainsPattern}, false)
            )
          )`,
          attachmentArtifactSearchCondition(companyId, artifactContainsPattern),
          ...artifactIssueConditions,
        ];
        const [documentCount, workProductRows, attachmentRows] = await Promise.all([
          countMatchingDocumentArtifacts(
            db,
            companyId,
            resolveDocumentSearchCondition,
            artifactIssueConditions,
          ),
          db.select({ count: sql<number>`count(*)::int` }).from(issueWorkProducts)
            .innerJoin(issues, and(eq(issueWorkProducts.issueId, issues.id), eq(issues.companyId, issueWorkProducts.companyId)))
            .where(and(...workProductConditions)),
          db
            .select({ count: sql<number>`count(*)::int` })
            .from(issueAttachments)
            .innerJoin(assets, and(eq(issueAttachments.assetId, assets.id), eq(assets.companyId, issueAttachments.companyId)))
            .innerJoin(issues, and(eq(issueAttachments.issueId, issues.id), eq(issues.companyId, issueAttachments.companyId)))
            .leftJoin(
              dedupeWorkProductsSubquery,
              and(
                eq(dedupeWorkProductsSubquery.issueId, issueAttachments.issueId),
                sql`${dedupeWorkProductsSubquery.attachmentId} = ${issueAttachments.id}::text`,
              ),
            )
            .where(and(...attachmentConditions)),
        ]);
        return documentCount
          + Number(workProductRows[0]?.count ?? 0)
          + Number(attachmentRows[0]?.count ?? 0);
      }

      async function countAgents(filters: CompanySearchQuery = query) {
        if (options?.issueResultsOnly || !hasSearchText || issueOnlyFiltersActive(filters)) return 0;
        const rows = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), simpleCondition));
        return Number(rows[0]?.count ?? 0);
      }

      async function countProjects(filters: CompanySearchQuery = query) {
        if (options?.issueResultsOnly || !hasSearchText || issueOnlyFiltersActive(filters)) return 0;
        const rows = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt), projectCondition, projectReadCondition));
        return Number(rows[0]?.count ?? 0);
      }

      async function fetchArtifactsWithCount() {
        if (options?.issueResultsOnly || !hasSearchText || !scopeIncludesArtifacts(scope)) {
          return { rows: [] as CompanyArtifact[], count: 0 };
        }
        const artifactFetchLimit = Math.min(fetchLimit, COMPANY_ARTIFACTS_MAX_LIMIT);
        const result = await companyArtifactsService(db).list(companyId, {
          q: artifactQuery,
          limit: artifactFetchLimit,
        }, {
          issueConditions: issueFilters,
          readCondition: options?.issueReadCondition,
          includeTotalCount: true,
          resolveDocumentSearchCondition,
        });
        const count = result.totalCount ?? result.artifacts.length;
        return { rows: result.artifacts, count };
      }

      const [company, issueSearchData, artifactData, agentData, projectData] = await Promise.all([
        db
          .select({ issuePrefix: companies.issuePrefix })
          .from(companies)
          .where(eq(companies.id, companyId))
          .then((rows) => rows[0] ?? null),
        fetchIssueSearchData(),
        fetchArtifactsWithCount(),
        fetchAgentsWithCount(),
        fetchProjectsWithCount(),
      ]);
      const { rows: artifactRows, count: artifactCount } = artifactData;
      const { rows: agentRows, count: agentCount } = agentData;
      const { rows: projectRows, count: projectCount } = projectData;
      const prefix = routePrefix(company?.issuePrefix);
      const { rows: issueRows, aggregates } = issueSearchData;

      const countsByType = emptySearchCounts();
      countsByType.issue = aggregates.typeCounts.issue;
      countsByType.comment = aggregates.typeCounts.comment;
      countsByType.document = aggregates.typeCounts.document;
      countsByType.artifact = artifactCount;
      countsByType.agent = agentCount;
      countsByType.project = projectCount;

      const currentTotalCount = (scopeIncludesIssues(scope) ? aggregates.totals.current : 0)
        + artifactCount
        + agentCount
        + projectCount;

      const results: SearchResultWithSort[] = [
        ...issueRows.map((row) => {
          const result = issueResult(row, prefix, normalizedQuery, tokens);
          return {
            ...result,
            sortCreatedAt: iso(row.createdAt),
            sortPriorityRank: priorityRank(row.priority),
          };
        }),
        ...artifactRows.map((artifact) => ({
          ...artifactResult(artifact, normalizedQuery, tokens),
          sortCreatedAt: artifact.updatedAt,
          sortPriorityRank: ISSUE_PRIORITIES.length,
        })),
        ...(agentRows as SimpleSearchRow[]).map((row) => {
          const terms = matchTerms(normalizedQuery, tokens);
          const snippet = createSnippet("capabilities", "Agent", row.description ?? row.role ?? row.title, terms);
          return {
            id: row.id,
            type: "agent" as const,
            score: scoreSimpleRow(row, normalizedQuery, tokens),
            title: row.title,
            href: `/${prefix}/agents/${encodeURIComponent(row.id)}`,
            matchedFields: ["agent"],
            sourceLabel: snippet?.label ?? null,
            snippet: snippet?.text ?? null,
            snippets: snippet ? [snippet] : [],
            updatedAt: iso(row.updatedAt),
            previewImageUrl: null,
            sortCreatedAt: iso(row.createdAt),
            sortPriorityRank: ISSUE_PRIORITIES.length,
          };
        }),
        ...(projectRows as SimpleSearchRow[]).map((row) => {
          const terms = matchTerms(normalizedQuery, tokens);
          const snippet = createSnippet("description", "Project", row.description ?? row.title, terms);
          return {
            id: row.id,
            type: "project" as const,
            score: scoreSimpleRow(row, normalizedQuery, tokens),
            title: row.title,
            href: `/${prefix}/projects/${encodeURIComponent(row.id)}`,
            matchedFields: ["project"],
            sourceLabel: snippet?.label ?? null,
            snippet: snippet?.text ?? null,
            snippets: snippet ? [snippet] : [],
            updatedAt: iso(row.updatedAt),
            previewImageUrl: null,
            sortCreatedAt: iso(row.createdAt),
            sortPriorityRank: ISSUE_PRIORITIES.length,
          };
        }),
      ].sort(compareSearchResults(sort));

      async function countTotalNonIssue(filters: CompanySearchQuery) {
        const [artifactTotal, agentTotal, projectTotal] = await Promise.all([
          scopeIncludesArtifacts(scope) ? countArtifacts(filters) : Promise.resolve(0),
          scopeIncludesAgents(scope) ? countAgents(filters) : Promise.resolve(0),
          scopeIncludesProjects(scope) ? countProjects(filters) : Promise.resolve(0),
        ]);
        return artifactTotal + agentTotal + projectTotal;
      }

      const filtersActive = activeIssueFilters(query);
      const zeroResults = currentTotalCount === 0 && filtersActive.length > 0
        ? {
          unfilteredTotal: (scopeIncludesIssues(scope) ? aggregates.totals.unfiltered : 0)
            + await countTotalNonIssue(queryWithoutIssueFilters(query)),
          loosenSuggestions: (await Promise.all(filtersActive.map(async (filter) => {
            const resultCount = (scopeIncludesIssues(scope) ? aggregates.totals.omit[filter.key] ?? 0 : 0)
              + await countTotalNonIssue(queryWithoutFilter(query, filter.key));
            return {
              filter: filter.key,
              values: filter.values,
              resultCount,
              additionalCount: Math.max(0, resultCount - currentTotalCount),
            };
          }))).sort((left, right) => right.additionalCount - left.additionalCount),
        }
        : null;

      const paged = results.slice(offset, offset + limit).map(stripInternalSortFields);
      for (const result of paged) {
        if (!result.issue) continue;
        result.issue.externalConversationState = issueSearchData.externalStateById.get(result.issue.id) ?? null;
        const attention = issueSearchData.blockerAttention.get(result.issue.id);
        if (attention) result.issue.blockerAttention = attention;
      }
      return {
        query: query.q,
        normalizedQuery,
        scope,
        sort,
        limit,
        offset,
        results: paged,
        countsByType,
        filterOptionCounts: aggregates.filterOptionCounts,
        zeroResults,
        hasMore: results.length > offset + limit,
      };
    },
  };
}

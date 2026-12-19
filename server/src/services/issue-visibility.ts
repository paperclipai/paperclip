import { nonIdleSlackIssueCondition } from "./slack-conversation-state.js";
import { and, eq, inArray, isNull, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { issueLabels, issues, labels } from "@paperclipai/db";
import {
  ISSUE_SCOPES,
  isReservedKvLabelKey,
  isValidKvLabelKey,
  isValidKvLabelValue,
  MAX_ISSUE_KV_LABELS,
  type IssueScope,
  type LabelFilterExpr,
} from "@paperclipai/shared";
import { badRequest, unprocessable } from "../errors.js";
import { pendingUserRequestCondition } from "./issue-participation.js";

/**
 * PostgreSQL expression mirroring `effectiveLabelCatalogKey(l)` for a `labels` table aliased as `l`.
 */
export function sqlEffectiveLabelKey(): SQL<string> {
  const normalized = sql`left(
    coalesce(
      nullif(
        regexp_replace(
          regexp_replace(
            regexp_replace(lower(trim(l.name)), '[^a-z0-9_.-]+', '-', 'g'),
            '^[^a-z0-9]+',
            ''
          ),
          '-+$',
          ''
        ),
        ''
      ),
      'label'
    ),
    64
  )`;
  return sql<string>`coalesce(
    nullif(l.label_key, ''),
    case
      when ${normalized} like 'paperclip.%'
      then left('tag-' || substr(${normalized}, 11), 64)
      else ${normalized}
    end
  )`;
}

export function issueKvLabelFilterCondition(expr: LabelFilterExpr): SQL<boolean> {
  switch (expr.kind) {
    case "equals":
      return sql<boolean>`${issues.kvLabels}->>${expr.key} = ${expr.value}`;
    case "in":
      return sql<boolean>`${issues.kvLabels}->>${expr.key} IN (${sql.join(
        expr.values.map((v) => sql`${v}`),
        sql`, `,
      )})`;
    case "exists": {
      const effectiveKey = sqlEffectiveLabelKey();
      return sql<boolean>`(jsonb_exists(${issues.kvLabels}, ${expr.key}) OR EXISTS (
        SELECT 1
        FROM ${issueLabels} il
        INNER JOIN ${labels} l ON l.id = il.label_id
        WHERE il.issue_id = ${issues.id}
          AND (l.label_value IS NULL OR l.label_value = '')
          AND ${effectiveKey} = ${expr.key}
      ))`;
    }
  }
}

export function mergeIssueKvLabelsOrThrow(
  current: Record<string, string> | null | undefined,
  patch: Record<string, string | null>,
): Record<string, string> {
  const next: Record<string, string> = { ...(current ?? {}) };

  for (const [key, value] of Object.entries(patch)) {
    if (isReservedKvLabelKey(key)) {
      throw badRequest("Label keys starting with 'paperclip.' are reserved", {
        error: "reserved_label",
        code: "reserved_label",
        key,
      });
    }
    if (!isValidKvLabelKey(key)) {
      throw badRequest(`Invalid label key '${key}'`, {
        error: "validation_error",
        code: "validation_error",
        key,
      });
    }
    if (value === null) {
      delete next[key];
      continue;
    }
    if (!isValidKvLabelValue(value)) {
      throw badRequest(`Invalid label value for key '${key}'`, {
        error: "validation_error",
        code: "validation_error",
        key,
      });
    }
    next[key] = value;
  }

  const previousCount = Object.keys(current ?? {}).length;
  if (
    Object.keys(next).length > MAX_ISSUE_KV_LABELS &&
    Object.keys(next).length > previousCount
  ) {
    throw badRequest(`kvLabels may contain at most ${MAX_ISSUE_KV_LABELS} entries`, {
      error: "validation_error",
      code: "validation_error",
    });
  }

  return next;
}

export function visibleIssueCondition(): SQL {
  return and(isNull(issues.hiddenAt), isNull(issues.harnessKind))!;
}

export function visibleIssueSql(alias = "issues") {
  return `"${alias}"."hidden_at" IS NULL AND "${alias}"."harness_kind" IS NULL`;
}

/** Default task lists and Mine exclude standing 1:1 chats and channel streams. */
export function nonChatAndChannelIssueCondition(): SQL {
  return and(ne(issues.scope, "chat"), ne(issues.scope, "channel"), isNull(issues.conversationAgentId))!;
}

/**
 * Exclude standing 1:1 chats and passive channel streams while keeping
 * channel issues that are explicitly assigned to `mineUserId` or have a
 * pending interaction addressed to `mineUserId`.
 */
export function nonChatAndPassiveChannelCondition(
  companyId?: string,
  mineUserId?: string,
): SQL {
  if (companyId && mineUserId) {
    return and(
      ne(issues.scope, "chat"),
      isNull(issues.conversationAgentId),
      or(
        ne(issues.scope, "channel"),
        eq(issues.assigneeUserId, mineUserId),
        pendingUserRequestCondition(companyId, mineUserId),
      )!,
    )!;
  }
  return nonChatAndChannelIssueCondition();
}

/** Parse and validate comma-separated or repeated issue scope filters. */
export function parseScopeFilter(
  input: IssueScope | string | readonly string[] | undefined,
): IssueScope[] {
  if (input === undefined || input === null) return [];
  const entries = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? [input]
      : [];
  const scopes = [
    ...new Set(
      entries
        .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
        .map((scope) => scope.trim())
        .filter(Boolean),
    ),
  ];
  for (const scope of scopes) {
    if (!ISSUE_SCOPES.includes(scope as IssueScope)) {
      throw unprocessable(`Invalid issue scope: ${scope}`);
    }
  }
  return scopes as IssueScope[];
}

/** Resolve the surface scope SQL condition for issue list, count, and inbox queries. */
export function surfaceScopeCondition(filters?: {
  companyId?: string;
  scope?: IssueScope | string | readonly IssueScope[];
  q?: string;
  issueIds?: string[];
  channelIds?: string[];
  kvLabelFilters?: readonly unknown[];
  assigneeUserId?: string;
  touchedByUserId?: string;
  unreadForUserId?: string;
}): { scopes: IssueScope[]; condition: SQL | undefined } {
  const scopes = parseScopeFilter(filters?.scope);
  if (scopes.length > 0) {
    return {
      scopes,
      condition: scopes.length === 1 ? eq(issues.scope, scopes[0]!) : inArray(issues.scope, scopes),
    };
  }
  if (filters?.channelIds !== undefined || (filters?.kvLabelFilters?.length ?? 0) > 0) {
    return {
      scopes,
      condition: and(ne(issues.scope, "chat"), isNull(issues.conversationAgentId))!,
    };
  }
  if (!filters?.q?.trim() && !filters?.issueIds) {
    const mineUserId =
      filters?.assigneeUserId?.trim() ||
      filters?.touchedByUserId?.trim() ||
      filters?.unreadForUserId?.trim() ||
      undefined;
    return {
      scopes,
      condition: nonChatAndPassiveChannelCondition(filters?.companyId, mineUserId),
    };
  }
  return { scopes, condition: undefined };
}

/** Work queues and execution totals omit persistent conversation containers. */
export function executionIssueCondition(): SQL {
  return and(visibleIssueCondition(), ne(issues.scope, "chat"), isNull(issues.conversationAgentId), nonIdleSlackIssueCondition())!;
}

export function attentionIssueCondition(includeConversations = false): SQL {
  return includeConversations
    ? or(executionIssueCondition(), and(visibleIssueCondition(), isNotNull(issues.conversationAgentId)))!
    : executionIssueCondition();
}

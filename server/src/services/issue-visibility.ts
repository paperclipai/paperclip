import { nonIdleSlackIssueCondition } from "./slack-conversation-state.js";
import { and, eq, inArray, isNull, isNotNull, ne, or, type SQL } from "drizzle-orm";
import { issues } from "@paperclipai/db";
import { ISSUE_SCOPES, type IssueScope } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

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
  scope?: IssueScope | string | readonly IssueScope[];
  q?: string;
  issueIds?: string[];
}): { scopes: IssueScope[]; condition: SQL | undefined } {
  const scopes = parseScopeFilter(filters?.scope);
  if (scopes.length > 0) {
    return {
      scopes,
      condition: scopes.length === 1 ? eq(issues.scope, scopes[0]!) : inArray(issues.scope, scopes),
    };
  }
  if (!filters?.q?.trim() && !filters?.issueIds) {
    return { scopes, condition: nonChatAndChannelIssueCondition() };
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

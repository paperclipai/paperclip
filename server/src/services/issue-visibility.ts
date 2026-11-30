import { nonIdleSlackIssueCondition } from "./slack-conversation-state.js";
import { and, isNull, isNotNull, ne, or, type SQL } from "drizzle-orm";
import { issues } from "@paperclipai/db";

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

/** Work queues and execution totals omit persistent conversation containers. */
export function executionIssueCondition(): SQL {
  return and(visibleIssueCondition(), ne(issues.scope, "chat"), isNull(issues.conversationAgentId), nonIdleSlackIssueCondition())!;
}

export function attentionIssueCondition(includeConversations = false): SQL {
  return includeConversations
    ? or(executionIssueCondition(), and(visibleIssueCondition(), isNotNull(issues.conversationAgentId)))!
    : executionIssueCondition();
}

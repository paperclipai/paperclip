import { ISSUE_THREAD_INTERACTION_STATUSES, type Issue, type IssueComment, type IssueThreadInteraction } from "@paperclipai/shared";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { RunForIssue } from "@/api/activity";

export type InputSuggestion = { sourceId: string; text: string };
export type InputSuggestionScope = { companyId: string; issueId: string; viewerId: string; generation: number | null };
export type InputSuggestionReads = {
  issueId: string;
  companyId: string;
  detailKey: QueryKey;
  commentKey: QueryKey;
  runsKey: QueryKey;
  liveKey: QueryKey;
  activeKey?: QueryKey;
  interactionIssueRef: string;
};

export function readConfirmedSuggestionData<T>(client: QueryClient, key: QueryKey): T | undefined {
  const read = client.getQueryState<T>(key);
  return read?.status === "success" && read.fetchStatus === "idle" && !read.isInvalidated &&
    !isRestoredSavedRead(client, key) ? read.data : undefined;
}

export function hasConfirmedClearInputSuggestionInteractions(client: QueryClient, issueRef: string | undefined): boolean {
  if (!issueRef) return false;
  const rows = readConfirmedSuggestionData<IssueThreadInteraction[]>(client, queryKeys.issues.interactions(issueRef));
  return Array.isArray(rows) && rows.every(card =>
    card?.status !== "pending" && ISSUE_THREAD_INTERACTION_STATUSES.includes(card?.status));
}

export function inputSuggestionGeneration(issue: Pick<Issue, "originKind" | "conversationAgentId" | "conversationSessionGeneration">) {
  if (issue.originKind === "chat_channel" || issue.originKind?.startsWith("plugin:")) return undefined;
  return issue.conversationAgentId ? Number.isSafeInteger(issue.conversationSessionGeneration) ? issue.conversationSessionGeneration! : undefined : null;
}

const marker = "paperclip-reply-v1: ";
const hiddenMarker = "<!-- paperclip-reply-v1 -->";
const label = /^([\p{L}\p{M}][\p{L}\p{M}\p{N} ]*)(?:: |：)(.+)$/u;

export function explicitInputSuggestion(body: string): string | null {
  const { children } = fromMarkdown(body);
  const markers = children.flatMap((node, index) =>
    (node.type === "html" && node.value === hiddenMarker) ||
    (node.type === "paragraph" && node.children[0]?.type === "text" && node.children[0].value.startsWith(marker))
      ? [index] : []);
  if (markers.length !== 1) return null;
  const markerNode = children[markers[0]];
  const concealed = markerNode.type === "html";
  const candidate = concealed ? children[markers[0] + 1] : markerNode;
  const plainText = candidate?.type === "paragraph" && candidate.children.length === 1 &&
    candidate.children[0]?.type === "text" ? candidate.children[0].value : null;
  if (!plainText || body.slice(candidate.position?.start.offset, candidate.position?.end.offset) !== plainText) return null;
  if (concealed && !/^\r?\n\r?\n$/u.test(body.slice(markerNode.position?.end.offset, candidate.position?.start.offset))) return null;
  const labeled = concealed ? label.exec(plainText) : null;
  if (concealed && (!labeled || labeled[1].trim() !== labeled[1])) return null;
  const text = labeled ? labeled[2] : plainText.slice(marker.length);
  if (!text || text.trim() !== text || /^\/|(?:^|\s)@|(?:https?:\/\/|mailto:|\bwww\.)/iu.test(text) ||
      /[\p{Cc}\p{Cf}]/u.test(text)) return null;
  const [paragraph, extra] = fromMarkdown(text).children;
  return !extra && paragraph?.type === "paragraph" && paragraph.children.length === 1 &&
    paragraph.children[0].type === "text" && paragraph.children[0].value === text ? text : null;
}

const time = (value: string | Date | null | undefined) => value == null ? NaN : new Date(value).getTime();

export function findInputSuggestion(
  scope: InputSuggestionScope,
  comments: readonly IssueComment[],
  runs: readonly RunForIssue[],
  hasMore = false,
): InputSuggestion | null {
  if (runs.length > 2 || runs.some(run => !Number.isFinite(time(run.createdAt)))) return null;
  const ordered = [...runs].sort((a, b) => time(b.createdAt) - time(a.createdAt));
  if (ordered.some((run, index) => index > 0 && time(run.createdAt) === time(ordered[index - 1].createdAt))) return null;
  const [run] = ordered;
  if (!run || !run.runId || run.status !== "succeeded" || run.contextIssueId !== scope.issueId ||
      !run.agentId || !Number.isFinite(time(run.startedAt)) || !Number.isFinite(time(run.finishedAt)) ||
      time(run.createdAt) > time(run.startedAt) || time(run.startedAt) > time(run.finishedAt)) return null;

  if (hasMore && !comments.some(comment => comment.companyId === scope.companyId &&
      comment.issueId === scope.issueId && time(comment.createdAt) < time(run.startedAt))) return null;

  const recent = comments.filter(comment => comment.companyId === scope.companyId && comment.issueId === scope.issueId);
  const members = recent.filter(comment => comment.authorType === "agent" && !comment.deletedAt);
  const own = recent.filter(comment => comment.authorUserId === scope.viewerId && !comment.deletedAt);
  if ([...members, ...own].some(comment => !Number.isFinite(time(comment.createdAt)))) return null;
  const [reply, previousReply] = members.sort((a, b) => time(b.createdAt) - time(a.createdAt));
  if (!reply?.id || (previousReply && time(previousReply.createdAt) === time(reply.createdAt)) ||
      ("clientStatus" in reply && reply.clientStatus) ||
      reply.createdByRunId !== run.runId || reply.authorAgentId !== run.agentId ||
      reply.authorUserId != null || time(reply.createdAt) < time(run.startedAt) || time(reply.createdAt) > time(run.finishedAt) ||
      (scope.generation !== null && reply.conversationSessionGeneration !== scope.generation) ||
      reply.onBehalfOfUserId != null ||
      reply.presentation?.kind === "system_notice" || (reply.origin !== undefined && reply.origin !== "comment") ||
      reply.fastResponseRequestId || reply.sourceTrust || reply.metadata?.recoveryResponsibility || reply.metadata?.sourceChannel || reply.metadata?.chatMessage ||
      reply.metadata?.attachmentPreparation || reply.metadata?.recovery ||
      reply.metadata?.authorizationReason === "allow_chat_run_presentation" || typeof reply.body !== "string" ||
      own.some(comment => time(comment.createdAt) >= time(run.startedAt))) return null;

  const text = explicitInputSuggestion(reply.body);
  return text ? { text, sourceId: JSON.stringify([run.runId, reply.id]) } : null;
}

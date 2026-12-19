import { isQueryViewSettled, type QueryViewState } from "../components/QueryView";

export interface StreamedBoardIssue {
  companyId: string;
  issueId: string;
  createdAtFetchStartSeq: number;
}

export function resolveActiveBoardIssueId(
  selectedCompanyId: string | null,
  matchingBoardIssueId: string | null,
  streamedBoardIssue: StreamedBoardIssue | null,
  completedFetchStartSeq: number,
): string | null {
  if (matchingBoardIssueId) return matchingBoardIssueId;
  if (
    streamedBoardIssue &&
    streamedBoardIssue.companyId === selectedCompanyId &&
    completedFetchStartSeq <= streamedBoardIssue.createdAtFetchStartSeq
  ) {
    return streamedBoardIssue.issueId;
  }
  return null;
}

export function resolveBoardChatPrimaryState(
  selectedCompanyId: string | null,
  companiesLoading: boolean,
  boardIssueId: string | null,
  agentsView: QueryViewState<unknown>,
  issuesView: QueryViewState<unknown>,
  commentsView: QueryViewState<unknown>,
  waitingForWelcome: boolean,
) {
  if (!selectedCompanyId) return { ready: !companiesLoading, primaryError: null };
  const primaryError = issuesView.kind === "error"
    ? { view: issuesView, action: "load Conference Room" }
    : boardIssueId && commentsView.kind === "error"
      ? { view: commentsView, action: "load Conference Room messages" }
      : agentsView.kind === "error"
        ? { view: agentsView, action: "load agents" }
        : null;
  const settled =
    isQueryViewSettled(agentsView.kind) &&
    isQueryViewSettled(issuesView.kind) &&
    (!boardIssueId || isQueryViewSettled(commentsView.kind));
  return { ready: settled && (Boolean(primaryError) || !waitingForWelcome), primaryError };
}

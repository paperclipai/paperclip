import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isAgentStatusInvokable, type Agent, type TaskInterruptionPresentation } from "@paperclipai/shared";
import type { IssueChatComment, IssueChatLinkedRun } from "@/lib/issue-chat-messages";
import { CommentSubmissionUnknownError } from "@/lib/comment-submit-result";
import { hasVisibleRunAnswer } from "@/lib/run-answer-visibility";
import { isLiveRunStatus, isTerminalIssueStatus } from "@/lib/liveIssueIds";

interface Submission {
  attemptId: number;
  issueId: string | null;
  agentId: string;
  previousAgentId: string | null;
  runIds: Set<string>;
  /** The sent message's request id, or the comment id of an answer's receipt. */
  clientRequestId: string;
  interruptionKey: string;
  interruptionIntentId: string | null;
  reopeningStatus: string | null;
  takingLonger: boolean;
}

type SubmissionAgent = Partial<Pick<Agent, "status" | "orgChainHealth">>;

function agentBlocksStartup(agent: SubmissionAgent | undefined) {
  return (agent?.status !== undefined && !isAgentStatusInvokable(agent.status)) ||
    agent?.orgChainHealth?.status === "invalid_org_chain";
}

export function useRunnerSubmission({
  issueId,
  agentId,
  agent,
  blocked = false,
  comments,
  issueStatus,
  runId,
  linkedRuns = [],
  interruption,
  onRefresh,
}: {
  issueId: string | null;
  agentId: string | null;
  agent?: SubmissionAgent;
  blocked?: boolean;
  comments: readonly IssueChatComment[];
  issueStatus?: string;
  runId: string | null;
  linkedRuns?: readonly IssueChatLinkedRun[];
  interruption?: TaskInterruptionPresentation | null;
  onRefresh?: () => void | Promise<unknown>;
}) {
  const [submission, setSubmission] = useState<Submission | null>(null);
  const nextAttemptId = useRef(0);
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  const interruptionKey = JSON.stringify([
    interruption?.intentId, interruption?.state, interruption?.observedRunId,
  ]);
  // A reassignment can still be saving. The previous assignee's availability
  // does not decide whether the selected recipient can respond.
  const startupBlocked = blocked ||
    ((!submission || submission.agentId === agentId) && agentBlocksStartup(agent));
  const savedComment = submission && comments.find(comment =>
    (comment.clientRequestId === submission.clientRequestId || comment.id === submission.clientRequestId) && !comment.clientStatus);
  const acknowledgedAt = savedComment ? new Date(savedComment.createdAt).getTime() : null;
  const submissionRuns = submission && savedComment ? linkedRuns.filter(run =>
    run.agentId === submission.agentId && (
      run.runId === savedComment.consumedByRunId || run.runId === savedComment.steeredIntoRunId ||
      (!submission.runIds.has(run.runId) && acknowledgedAt !== null &&
        new Date(run.createdAt).getTime() >= acknowledgedAt)
    )) : [];
  const settled = Boolean(submission && (
    runId || startupBlocked || savedComment?.deliveryFailed ||
    (isTerminalIssueStatus(issueStatus) && submission.reopeningStatus !== issueStatus) ||
    (submission.agentId !== agentId && submission.previousAgentId !== agentId) ||
    (submission.issueId && submission.issueId !== issueId) ||
    (interruption && interruption.state !== "working" &&
      interruptionKey !== submission.interruptionKey &&
      ((interruption.intentId !== null && interruption.intentId !== submission.interruptionIntentId) ||
        submissionRuns.some(run => run.runId === interruption.observedRunId))) ||
    submissionRuns.some(run => !isLiveRunStatus(run.status))
  ));
  const pending = submission !== null && !settled;
  const recheckAfterMs = !runId && interruption?.state === "working" ? interruption.recheckAfterMs : undefined;
  const interruptionWorking = useMemo(() => {
    if (runId || interruption?.state !== "working") return false;
    const { observedRunId, observedRunStatus } = interruption;
    if (!observedRunId) return true;
    if (!isLiveRunStatus(observedRunStatus)) {
      const checkingFailure = interruption.recheckAfterMs && !interruption.intentId && !interruption.retryWait &&
        !interruption.nextRetryAt && !interruption.recoveryStep && (observedRunStatus === "failed" || observedRunStatus === "timed_out");
      return !checkingFailure || !linkedRuns.some(run => run.runId === observedRunId && run.status === observedRunStatus);
    }
    // History and replies can reach the thread before the task refreshes its working status.
    const observedRun = linkedRuns.find(run => run.runId === observedRunId);
    if (observedRun && !isLiveRunStatus(observedRun.status)) return false;
    return !hasVisibleRunAnswer(comments, observedRunId, observedRun?.resultJson);
  }, [runId, interruption, linkedRuns, comments]);
  const takingLonger = submission?.takingLonger ?? false;
  const attemptId = submission?.attemptId;

  useEffect(() => {
    if (!issueId || !recheckAfterMs) return;
    const timeout = window.setTimeout(() => {
      void Promise.resolve(refreshRef.current?.()).catch(() => undefined);
    }, recheckAfterMs);
    return () => window.clearTimeout(timeout);
  }, [issueId, interruptionKey, recheckAfterMs]);

  useLayoutEffect(() => {
    if (settled) {
      setSubmission(null);
    } else if (submission?.reopeningStatus && !isTerminalIssueStatus(issueStatus)) {
      setSubmission(current => current ? { ...current, reopeningStatus: null } : current);
    }
  }, [settled, issueStatus, submission?.reopeningStatus]);

  useEffect(() => {
    if (!pending) return;
    const timeout = window.setTimeout(() => {
      setSubmission(current => current && current.attemptId === attemptId
        ? { ...current, takingLonger: true } : current);
      void refreshRef.current?.();
    }, 10_000);
    return () => window.clearTimeout(timeout);
  }, [pending, attemptId]);

  const begin = useCallback((clientRequestId: string, recipient?: { agentId: string | null; agent?: SubmissionAgent }, reopen = false) => {
    const targetAgentId = recipient ? recipient.agentId : agentId;
    const targetAgent = recipient ? recipient.agent : agent;
    const next: Submission | null = targetAgentId && !blocked && !agentBlocksStartup(targetAgent) ? {
      issueId, agentId: targetAgentId, previousAgentId: agentId, interruptionKey, clientRequestId,
      interruptionIntentId: interruption?.intentId ?? null,
      reopeningStatus: reopen && isTerminalIssueStatus(issueStatus) ? issueStatus! : null,
      attemptId: ++nextAttemptId.current, takingLonger: false,
      runIds: new Set(linkedRuns.map(run => run.runId)),
    } : null;
    setSubmission(next);
    return next?.attemptId ?? null;
  }, [agentId, agent, blocked, issueId, issueStatus, interruptionKey, interruption?.intentId, linkedRuns]);

  const reject = useCallback((attempt: number | null, error: unknown) => {
    setSubmission(current => {
      if (!current || current.attemptId !== attempt) return current;
      return error instanceof CommentSubmissionUnknownError
        ? { ...current, takingLonger: true } : null;
    });
  }, []);

  const cancel = useCallback((attempt?: number | null) => {
    setSubmission(current => {
      if (!current) return current;
      if (attempt !== undefined && current.attemptId !== attempt) return current;
      return null;
    });
  }, []);

  return {
    pending,
    preparing: pending || interruptionWorking,
    attemptId: pending ? submission.attemptId : null,
    agentId: pending ? submission.agentId : null,
    takingLonger,
    begin,
    reject,
    cancel,
    blocked: startupBlocked,
  };
}

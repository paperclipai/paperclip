import { QueuedCommentMutationError, QueuedCommentMutationForbiddenError, type QueuedCommentIssueContext } from "../modules/wake-queue/index.js";
import { conflict, forbidden, notFound } from "../errors.js";
import { NativeSessionSteeringError } from "../services/native-runtime/native-session-executor.js";

type Ctx = Record<string, any>;

export function createIssueQueuedCommentHelpers(ctx: Ctx) {
  /** Maps a wake-queue queued-comment mutation error onto the same HTTP error the route threw before this mutation moved into the module. */
  function throwForQueuedCommentMutationError(error: unknown): never {
    if (error instanceof QueuedCommentMutationError) {
      if (error.code === "queued_comment_issue_not_found") throw notFound(error.message);
      throw conflict(error.message, { code: error.code });
    }
    if (error instanceof QueuedCommentMutationForbiddenError) {
      throw forbidden(error.message);
    }
    if (error instanceof NativeSessionSteeringError) {
      throw conflict(error.message, { code: error.code, retryable: true });
    }
    throw error;
  }

  /** Builds the four-field issue context every queued-comment queue mutation call site passes, from the route's already-loaded issue. */
  function buildQueuedCommentIssueContext(issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    executionRunId: string | null | undefined;
  }): QueuedCommentIssueContext {
    return {
      id: issue.id,
      companyId: issue.companyId,
      assigneeAgentId: issue.assigneeAgentId,
      executionRunId: issue.executionRunId ?? null,
    };
  }

  /** Runs a queued-comment queue mutation and maps its error onto the route's HTTP error, so each call site is a `const`. */
  async function runQueuedCommentMutation<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throwForQueuedCommentMutationError(error);
    }
  }
  return { throwForQueuedCommentMutationError, buildQueuedCommentIssueContext, runQueuedCommentMutation };
}

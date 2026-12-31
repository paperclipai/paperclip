import { sql, type SQL } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";
import type {
  PrpStructuredRunResult,
  PrpTerminalState,
} from "../../vendor/paperclip-runner/index.js";

const MAX_TRACKED_RUN_ISSUES = 2048;
const postedCommentBodiesByRunIssue = new Map<string, Set<string>>();

function runTaskCommentKey(runId: string, issueId: string): string {
  return `${runId}:${issueId}`;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function recordPostedFoundryRunComment(
  runId: string,
  issueId: string,
  body: string,
): void {
  const trimmed = body.trim();
  if (!trimmed) return;
  const key = runTaskCommentKey(runId, issueId);
  let bodies = postedCommentBodiesByRunIssue.get(key);
  if (!bodies) {
    while (postedCommentBodiesByRunIssue.size >= MAX_TRACKED_RUN_ISSUES) {
      const oldest = postedCommentBodiesByRunIssue.keys().next().value;
      if (oldest === undefined) break;
      postedCommentBodiesByRunIssue.delete(oldest);
    }
    bodies = new Set<string>();
    postedCommentBodiesByRunIssue.set(key, bodies);
  }
  bodies.add(trimmed);
}

export function hasPostedMatchingFoundryRunComment(
  runId: string,
  issueId: string,
  body: string,
): boolean {
  const trimmed = body.trim();
  if (!trimmed) return false;
  return (
    postedCommentBodiesByRunIssue
      .get(runTaskCommentKey(runId, issueId))
      ?.has(trimmed) ?? false
  );
}

export function clearPostedFoundryRunCommentsForRun(runId: string): void {
  const prefix = `${runId}:`;
  for (const key of postedCommentBodiesByRunIssue.keys()) {
    if (key.startsWith(prefix)) {
      postedCommentBodiesByRunIssue.delete(key);
    }
  }
}

export function clearAllPostedFoundryRunCommentsForTest(): void {
  postedCommentBodiesByRunIssue.clear();
}

export function buildDeferredFoundryMcpStatusSql(
  status: "done" | "in_review" | "blocked",
  summary: string,
): SQL {
  const deferredPatch: Record<string, string> = {
    foundryMcpRequestedStatus: status,
    foundryMcpRequestedStatusAt: new Date().toISOString(),
    ...(summary ? { foundryMcpRequestedSummary: summary } : {}),
  };
  return sql`(coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) - 'foundryMcpRequestedSummary') || ${JSON.stringify(deferredPatch)}::jsonb`;
}

export function buildClearedFoundryMcpStatusSql(): SQL {
  return sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) - 'foundryMcpRequestedStatus' - 'foundryMcpRequestedStatusAt' - 'foundryMcpRequestedSummary'`;
}

export function applyDeferredFoundryMcpCompletion(
  runResultJson: unknown,
  input: {
    result: PrpStructuredRunResult;
    terminal: PrpTerminalState;
  },
): {
  changed: boolean;
  result: PrpStructuredRunResult;
  terminal: PrpTerminalState;
} {
  if (
    input.terminal.runTerminalState !== "succeeded" ||
    input.result.reportedWorkDisposition !== "done"
  ) {
    return { changed: false, result: input.result, terminal: input.terminal };
  }
  const runMeta = asPlainObject(runResultJson);
  const requestedStatus = runMeta.foundryMcpRequestedStatus;
  const requestedSummary =
    typeof runMeta.foundryMcpRequestedSummary === "string"
      ? runMeta.foundryMcpRequestedSummary.trim()
      : "";
  const existingSummary =
    typeof input.result.summary === "string" ? input.result.summary.trim() : "";

  if (requestedStatus === "in_review") {
    const reviewSummary =
      requestedSummary ||
      existingSummary ||
      "Human review requested by Microsoft Foundry agent.";
    return {
      changed: true,
      result: {
        ...input.result,
        reportedWorkDisposition: "needs_review",
        attentionRequests: [
          {
            kind: "review",
            summary: reviewSummary,
            ownerClass: "human",
          },
        ],
      },
      terminal: {
        ...input.terminal,
        reportedWorkDisposition: "needs_review",
      },
    };
  }

  if (requestedStatus === "blocked") {
    const blockerSummary =
      requestedSummary ||
      existingSummary ||
      "Task blocked by Microsoft Foundry agent.";
    return {
      changed: true,
      result: {
        ...input.result,
        reportedWorkDisposition: "blocked",
        blocker: {
          reasonCode: "foundry_mcp_status_blocked",
          owner: {
            kind: "external",
            name: "board",
            owner: "board",
          },
          unblockAction: blockerSummary,
          scope: "task_wide",
        },
        completionClaim: {
          ...input.result.completionClaim,
          objectiveSatisfied: false,
          remainingWork: [
            {
              description: blockerSummary,
              blocksCompletion: true,
            },
          ],
        },
        attentionRequests: [],
      },
      terminal: {
        ...input.terminal,
        reportedWorkDisposition: "blocked",
      },
    };
  }

  return { changed: false, result: input.result, terminal: input.terminal };
}

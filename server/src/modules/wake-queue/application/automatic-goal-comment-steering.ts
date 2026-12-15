import type { Issue, RunnerGoalProjection } from "@paperclipai/shared";

type AutomaticGoalCommentSteeringPorts = {
  readGoal(
    companyId: string,
    issueId: string,
    assigneeAgentId: string,
  ): Promise<{ goal: Pick<NonNullable<RunnerGoalProjection["goal"]>, "status"> | null; workingNow: boolean } | null>;
  /** The run that a live command for this task reaches now. */
  liveRunId(input: { companyId: string; issueId: string; agentId: string }): string | null;
  /** Whether the live run and this comment come from the same side: a support session, or everyone else. */
  sharesOrigin(companyId: string, runId: string): Promise<boolean>;
  /** Null when the live run is not `runId` any more. */
  queueCommand(input: {
    runId: string;
    companyId: string;
    issueId: string;
    agentId: string;
    type: "turn.steer";
    payload: { text: string };
    commandId: string;
  }): { runId: string; completion: Promise<unknown> } | null;
  reportCommandFailure(details: { err: unknown; issueId: string; commentId: string; runId: string }): void;
};

/** True only when the live runner acknowledges delivery of this saved comment. */
export function createAutomaticGoalCommentSteering(ports: AutomaticGoalCommentSteeringPorts) {
  return async function steerAutomaticGoalComment(
    issue: Pick<Issue, "id" | "companyId" | "assigneeAgentId" | "externalConversationState">,
    actor: { actorType: "agent" | "user"; actorId: string },
    comment: { id: string; body: string },
  ): Promise<boolean> {
    const agentId = issue.assigneeAgentId;
    // External conversation messages need the attributed boundary wake and return-thread receipt.
    if (!agentId || issue.externalConversationState || (actor.actorType === "agent" && actor.actorId === agentId)) {
      return false;
    }

    const goal = await ports.readGoal(issue.companyId, issue.id, agentId);
    if (goal?.goal?.status !== "active" || !goal.workingNow) return false;
    // The boundary wake gives a comment from the other side its own run.
    const target = { companyId: issue.companyId, issueId: issue.id, agentId };
    const runId = ports.liveRunId(target);
    if (runId === null || !await ports.sharesOrigin(issue.companyId, runId)) return false;

    const command = ports.queueCommand({
      ...target,
      // Another run can take over during the check. The boundary wake then delivers the comment.
      runId,
      type: "turn.steer",
      payload: { text: comment.body },
      commandId: `goal_comment_${comment.id}`,
    });
    if (!command) return false;

    try {
      await command.completion;
      return true;
    } catch (err) {
      ports.reportCommandFailure({ err, issueId: issue.id, commentId: comment.id, runId: command.runId });
      return false;
    }
  };
}

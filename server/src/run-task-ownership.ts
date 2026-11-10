import { forbidden } from "./errors.js";

/** Run-scoped record of a legacy run that handed its own task to another agent. */
export const AGENT_SELF_HANDOFF_KEY = "agentSelfHandoff";

/** The run handed this task to another agent, and the run's agent no longer owns it. */
export function runHandedOffTaskToAgent(
  run: { agentId?: string | null; resultJson?: Record<string, unknown> | null } | null | undefined,
  issue: { id: string; assigneeAgentId: string | null },
): boolean {
  const record = run?.resultJson?.[AGENT_SELF_HANDOFF_KEY];
  return Boolean(run?.agentId) && Boolean(record) && typeof record === "object" &&
    (record as Record<string, unknown>).issueId === issue.id && issue.assigneeAgentId !== run!.agentId;
}

/**
 * A run that handed its own task to a person or to another agent keeps running
 * to finish its turn, but it no longer owns the task. Reject its later task
 * mutations, so the new assignee's task cannot be changed by the outgoing run.
 * The hand-off request itself passes: the task is still the run's own then.
 */
export function assertHandedOffRunTaskOwnership(
  run: {
    companyId: string;
    runtimeMode: string;
    agentId?: string | null;
    contextSnapshot?: Record<string, unknown> | null;
    resultJson?: Record<string, unknown> | null;
  } | null | undefined,
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
  },
) {
  if ((run?.runtimeMode === "legacy" || run?.runtimeMode === "native") && run.companyId === issue.companyId &&
      run.contextSnapshot?.issueId === issue.id &&
      issue.assigneeAgentId === null && issue.assigneeUserId) {
    throw forbidden("This task is assigned to a human; the outgoing run can no longer change it", {
      code: "issue_handed_off",
      issueId: issue.id,
    });
  }
  if (run?.runtimeMode === "legacy" && run.companyId === issue.companyId && runHandedOffTaskToAgent(run, issue)) {
    throw forbidden("This task was handed to another agent; the outgoing run can no longer change it", {
      code: "issue_handed_off",
      issueId: issue.id,
    });
  }
}

import type { Agent } from "@paperclipai/shared";
import { PauseCircle } from "lucide-react";
import { Link } from "@/lib/router";
import { agentUrl } from "@/lib/utils";
import { InlineBanner } from "./InlineBanner";
import { Button } from "@/components/ui/button";

function isTerminalIssueDisposition(issueStatus: string | undefined): boolean {
  return issueStatus === "done" || issueStatus === "cancelled";
}

export function IssueAssigneePausedNotice({
  agent,
  issueStatus,
  onResume,
  resuming,
}: {
  agent: Agent | null;
  issueStatus: string | undefined;
  onResume?: () => Promise<void> | void;
  resuming?: boolean;
}) {
  if (!agent || agent.status !== "paused" || isTerminalIssueDisposition(issueStatus)) return null;

  // Lifecycle setup is shown by the queued turn and its inline connection card.
  // Resume changes operator holds; it cannot complete verification.
  if (!agent.pauseReason && ["preparing", "verifying", "resuming"].includes(agent.lifecycleState ?? "")) return null;

  // A freshly created agent is stored as paused with pauseReason "setup" until
  // its setup finishes. That is not an operator pause, so say what is actually
  // happening and point at the real recovery path instead of "Resume agent".
  if (agent.pauseReason === "setup") {
    // Only computer preparation advances on its own (matches NewAgentSetup).
    // A "verifying" or parked draft waits for the user to finish the wizard.
    const stillPreparing = ["preparing", "pausing"].includes(agent.lifecycleState ?? "");
    return (
      <div data-testid="issue-assignee-paused-notice" className="mb-3">
        <InlineBanner
          tone="info"
          compact
          title={
            <>
              <span className="font-medium">{agent.name}</span> is still being set up.
            </>
          }
          actions={
            stillPreparing ? undefined : (
              <Button size="sm" variant="outline" asChild>
                <Link to={agentUrl(agent)} data-testid="issue-assignee-finish-setup">
                  Finish setup
                </Link>
              </Button>
            )
          }
        >
          {stillPreparing
            ? "Its computer is being prepared. Runs start automatically when setup finishes."
            : "Its setup isn't finished yet. Finish setup to let it start runs."}
        </InlineBanner>
      </div>
    );
  }

  const isBudgetPause = agent.pauseReason === "budget";
  const pauseDetail =
    agent.pauseReason === "import"
      ? "It arrived paused from an organization import — imported agents stay parked until you resume them."
      : agent.pauseReason === "system"
        ? "It was paused by the system."
        : agent.pauseReason === "manual"
          ? "It was paused manually."
          : "";
  // Budget pauses clear when the budget stop is resolved and archive pauses
  // clear when the company is restored; resuming directly from chat would fight
  // either, so budget pauses link to the agent's budget page instead.
  const canResume = Boolean(onResume) && !isBudgetPause && agent.pauseReason !== "company_archived";

  const title = isBudgetPause ? (
    <>
      <span className="font-medium">{agent.name}</span> is paused by a budget stop.
    </>
  ) : (
    <>
      <span className="font-medium">{agent.name}</span> is paused.
    </>
  );

  const body = isBudgetPause
    ? `Messages you send won’t get a reply until the budget stop is resolved and ${agent.name} is resumed.`
    : agent.pauseReason === "company_archived"
      ? "Messages you send won’t get a reply while this company is archived."
      : `Messages you send won’t get a reply until ${agent.name} is resumed.${pauseDetail ? ` ${pauseDetail}` : ""}`;

  const actions = isBudgetPause ? (
    <Button size="sm" variant="outline" asChild>
      <Link to={`${agentUrl(agent)}/budgets`} data-testid="issue-assignee-paused-budget">
        Review budget
      </Link>
    </Button>
  ) : canResume ? (
    <Button
      size="sm"
      variant="outline"
      onClick={onResume}
      disabled={resuming}
      data-testid="issue-assignee-paused-resume"
    >
      {resuming ? "Resuming…" : "Resume agent"}
    </Button>
  ) : undefined;

  return (
    <div data-testid="issue-assignee-paused-notice" className="mb-3">
      <InlineBanner
        tone="warning"
        icon={PauseCircle}
        compact
        title={title}
        actions={actions}
      >
        {body}
      </InlineBanner>
    </div>
  );
}

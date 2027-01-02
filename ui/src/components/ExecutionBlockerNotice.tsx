import { describeError } from "../api/errors";
import type { IssueRelationIssueSummary, TaskInterruptionPresentation } from "@paperclipai/shared";
import { AlertCircle } from "lucide-react";
import { Link } from "@/lib/router";
import { createIssueDetailPath } from "../lib/issueDetailBreadcrumb";
import { expiredAssignmentWarning } from "./ExpiredAssignmentWarning";
import { Button } from "./ui/button";
import { cn } from "../lib/utils";
import { useSecondTick } from "../hooks/useSecondTick";
import { TaskProjectAccessNotice } from "./TaskProjectAccessNotice";
import { InlineBanner } from "./InlineBanner";
import { ProviderFailureNotice } from "./ProviderFailureNotice";
import { LockedIssueChip, isLockedIssueStub } from "./LockedIssueChip";
import { PreviousServerStopConfirmation } from "./WorkspaceExportRecovery";
import { issuesApi } from "../api/issues";

const recoveryStepText: Record<NonNullable<TaskInterruptionPresentation["recoveryStep"]>, string> = {
  checking_previous_run: "Checking that the previous attempt stopped",
  saving_previous_files: "Saving files from the previous attempt",
  finishing_recovery: "Finishing recovery of saved work",
};

/** A budget hard stop holds saved work. Only a task that already ran has an
 * attempt to report; a task refused before its first run just waits. */
function budgetWaitText(presentation: TaskInterruptionPresentation) {
  const wait = presentation.retryWait?.reason === "accounting.unpriced_usage"
    ? "It is waiting because this budget has usage with no known price. Allow unpriced usage in the budget to continue."
    : "It is waiting for the budget to allow new work. Raise the budget in Costs.";
  return presentation.observedRunId || presentation.sourceRunIds.length
    ? `Couldn’t finish this attempt. Your message is saved. ${wait}`
    : `This task has not started. ${wait}`;
}
const isBudgetWait = (presentation: TaskInterruptionPresentation | null | undefined) =>
  presentation?.state === "waiting_for_user" && presentation.userAction === "budget";

const blockerAction: Record<string, string> = {
  blocked: "Blocked: open it to Retry",
  cancelled: "Cancelled: remove or replace it",
  done: "Saving its files",
};

function signInGuidanceText(preconfiguredHome: boolean | undefined, canRetry: boolean): string {
  if (preconfiguredHome) {
    return canRetry
      ? "This agent uses a preconfigured host CLI home, which ignores managed AI connections. Sign in with the host CLI on the execution machine, or switch the agent to an isolated home in configuration to use an account from Apps, then retry."
      : "This agent uses a preconfigured host CLI home, which ignores managed AI connections. Sign in with the host CLI on the execution machine, or switch the agent to an isolated home in configuration to continue.";
  }
  return canRetry
    ? "Sign in or connect an AI account for this agent, then retry."
    : "Sign in or connect an AI account for this agent to continue.";
}

function SignInActionButton({ preconfiguredHome, agentConfigHref }: { preconfiguredHome?: boolean; agentConfigHref?: string }) {
  if (preconfiguredHome) {
    return agentConfigHref
      ? <Button variant="outline" size="sm" asChild><Link to={agentConfigHref}>Agent configuration</Link></Button>
      : null;
  }
  return <Button variant="outline" size="sm" asChild><Link to="/apps">Sign in to AI account</Link></Button>;
}

function deriveAgentSkillsHref(agentConfigHref: string | undefined): string | undefined {
  if (!agentConfigHref) return undefined;
  const match = agentConfigHref.match(/^((?:\/[^/?#]+)?\/agents\/[^/?#]+)(?:\/[^/?#]+)?(\?.*)?$/);
  if (match) return `${match[1]}/skills${match[2] ?? ""}`;
  return agentConfigHref.includes("?") ? `${agentConfigHref}&tab=skills` : `${agentConfigHref}?tab=skills`;
}

/** One ordinary interruption surface. Technical records remain in diagnostics. */
export function ExecutionBlockerNotice({ presentation, canRetry, onRetry, optimistic, takingLonger, error, className, issueId, companyId, agentName, agentConfigHref, preconfiguredHome, projectName, blockers }: {
  presentation: TaskInterruptionPresentation | null | undefined;
  companyId?: string;
  blockers?: IssueRelationIssueSummary[];
  canRetry: boolean;
  onRetry: () => void;
  optimistic?: boolean;
  takingLonger?: boolean;
  error?: Error | null;
  className?: string;
  issueId?: string;
  agentName?: string;
  agentConfigHref?: string;
  preconfiguredHome?: boolean;
  projectName?: string;
}) {
  useSecondTick(presentation?.state === "retry_scheduled");
  const retryWarning = expiredAssignmentWarning(presentation);
  const withRetryWarning = (message: string) => retryWarning ? <>{message} {retryWarning}</> : message;
  if (presentation?.projectAccess && !optimistic && !takingLonger) return (
    <div className={cn("pt-4", className)}>
      {retryWarning && <p className="mb-2 text-sm">{retryWarning}</p>}
      <TaskProjectAccessNotice
        access={presentation.projectAccess} issueId={issueId} agentName={agentName} projectName={projectName}
        canRetry={canRetry && presentation.canRetry} onRetry={onRetry} error={error} />
    </div>
  );
  if (error && !optimistic && !takingLonger) return (
    <div className={cn("pt-4", className)}>
      <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/25 bg-destructive/10 p-4 text-sm text-foreground">
        <AlertCircle className="size-5 shrink-0 text-destructive" aria-hidden="true" />
        <span className="min-w-0 flex-1">{withRetryWarning(describeError(error).body)}</span>
        {canRetry && <Button variant="outline" size="sm" className="shrink-0" onClick={onRetry} data-testid="task-execution-retry">Retry</Button>}
      </div>
    </div>
  );
  if (takingLonger) return (
    <div className={cn("pt-4", className)}>
      <div role="status" className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-4 py-3 text-sm text-muted-foreground">
        <span className="min-w-0 flex-1">{withRetryWarning("Taking longer than usual…")}</span>
        {canRetry && <Button variant="outline" size="sm" className="shrink-0" onClick={onRetry} data-testid="task-execution-retry">Retry</Button>}
      </div>
    </div>
  );
  if (!optimistic && presentation?.state === "resolved" && presentation.retryStoppedBeforeStart) {
    return <p role="status" className={cn("text-sm text-muted-foreground", className)}>Retry stopped before it started.</p>;
  }
  const step = !optimistic && presentation?.responsibility === "system" && presentation.recoveryStep
    && ["working", "retry_scheduled"].includes(presentation.state) ? recoveryStepText[presentation.recoveryStep] : null;
  const seconds = Math.max(0, Math.ceil((Date.parse(presentation?.nextRetryAt ?? "") - Date.now()) / 1000));
  const retryIn = `Trying again in ${seconds > 60 ? `${Math.ceil(seconds / 60)}m` : `${seconds}s`}…`;
  if (!optimistic && presentation?.state === "waiting_for_user" && presentation.userAction === "question") return null;
  if (!optimistic && !presentation?.retryWait && presentation?.configurationLimitFailure && presentation.state === "failed") {
    const skillsHref = presentation.configurationLimitFailure.manageSkills !== false
      ? deriveAgentSkillsHref(agentConfigHref)
      : undefined;
    return (
      <div className={cn("pt-4", className)}>
        <div role="status" aria-label="Task status" className="flex items-center justify-between gap-3 rounded-lg bg-destructive/10 p-4 text-sm text-foreground">
          <AlertCircle className="size-5 shrink-0 text-destructive" aria-hidden="true" />
          <span className="min-w-0 flex-1">{presentation.configurationLimitFailure.message}</span>
          <div className="flex shrink-0 items-center gap-2">
            {skillsHref && (
              <Button variant="outline" size="sm" asChild data-testid="task-execution-manage-skills">
                <Link to={skillsHref}>Manage agent skills</Link>
              </Button>
            )}
            {canRetry && presentation.canRetry && (
              <Button variant="outline" size="sm" onClick={onRetry} data-testid="task-execution-retry">Retry</Button>
            )}
          </div>
        </div>
      </div>
    );
  }
  const needsSignIn = presentation?.userAction === "reconnect";
  if (!optimistic && !presentation?.retryWait && presentation?.providerFailure && ["failed", "retry_scheduled", "waiting_for_user"].includes(presentation.state)) {
    const retryingAutomatically =
      presentation.state === "retry_scheduled" &&
      presentation.responsibility === "system" &&
      !needsSignIn &&
      presentation.userAction !== "provider_billing" &&
      !isBudgetWait(presentation);
    // Saved-work recovery is what the task waits for, so name it over the
    // generic automatic-retry line while keeping the provider explanation.
    return (
      <div className={cn(!retryingAutomatically && "pt-4", className)}>
        <ProviderFailureNotice failure={presentation.providerFailure} tone={retryingAutomatically ? "info" : "danger"}
          retryingAutomatically={retryingAutomatically}
          actions={<>
            {needsSignIn && <SignInActionButton preconfiguredHome={preconfiguredHome} agentConfigHref={agentConfigHref} />}
            {presentation.userAction === "provider_billing" && <Button variant="outline" size="sm" asChild><Link to="/apps">Review AI account</Link></Button>}
            {canRetry && presentation.canRetry && <Button variant="outline" size="sm" onClick={onRetry} data-testid="task-execution-retry">Retry</Button>}
          </>}>
          {retryWarning && <p>{retryWarning}</p>}
          {presentation.state === "retry_scheduled" && !needsSignIn && <p>{step ? `${step}. ${retryIn}` : `Paperclip will retry automatically. ${retryIn}`}</p>}
          {needsSignIn && <p>{signInGuidanceText(preconfiguredHome, presentation.canRetry)}</p>}
          {presentation.userAction === "provider_billing" && <p>Check your provider account’s billing and usage allowance, then retry.</p>}
          {isBudgetWait(presentation) && <p data-testid="task-execution-waiting">It is waiting for the budget to allow new work. Raise the budget in Costs.</p>}
        </ProviderFailureNotice>
      </div>
    );
  }
  if (step && presentation?.state === "working") return <div role="status" aria-label="Task status"
    className={cn("text-sm text-muted-foreground", className)}>{`${step}…`}</div>;
  if (!optimistic && presentation?.state === "working" && presentation.retryAction === "move_forward" && presentation.canRetry)
    return <div role="status" aria-label="Task status" className={cn("flex items-center justify-between gap-3 text-sm text-muted-foreground", className)}>
      <span className="min-w-0 flex-1">Waiting for the agent to finish other work. Paperclip continues this task by itself.</span>
      {canRetry && <Button variant="outline" size="sm" className="shrink-0" onClick={onRetry} data-testid="task-execution-move-forward">Move it forward now</Button>}
    </div>;
  // A task that has not started yet names the admission hold it waits for.
  if (!optimistic && presentation?.state === "working" && presentation.retryWait) {
    const dependencies = presentation.retryWait.reason === "dependency_blocked" ? blockers ?? [] : [];
    const unfinished = dependencies.filter(blocker => isLockedIssueStub(blocker) || blocker.status !== "done");
    const waitingOn = unfinished.length ? unfinished : dependencies;
    return <div role="status" aria-label="Task status" className={cn("text-sm text-muted-foreground", className)}>
      <p>{presentation.retryWait.message}</p>
      {waitingOn.length ? <ul className="mt-1 space-y-0.5" data-testid="retry-waiting-on">
        {waitingOn.map(blocker => isLockedIssueStub(blocker)
          ? <li key={blocker.id} className="flex min-w-0 items-center gap-2"><LockedIssueChip identifier={blocker.identifier} /></li>
          : <li key={blocker.id} className="flex min-w-0 items-center gap-2">
          <Link to={createIssueDetailPath(blocker.identifier ?? blocker.id)}
            className="font-mono text-xs text-foreground underline-offset-2 hover:underline">
            {blocker.identifier ?? "Task"}
          </Link>
          <span className="min-w-0 truncate">{blocker.title}</span>
          <span className="shrink-0 text-xs">{blockerAction[blocker.status] ?? blocker.status.replace(/_/g, " ")}</span>
        </li>)}
      </ul> : null}
    </div>;
  }
  if (!optimistic && presentation?.userAction === "confirm_run_stopped" && presentation.observedRunId && issueId && companyId) {
    const runId = presentation.observedRunId;
    return <PreviousServerStopConfirmation key={`${issueId}:${runId}`} runId={runId} formId={runId} issueId={issueId} companyId={companyId}
      className={className} confirmStop={stopEvidence => issuesApi.confirmRunStopped(issueId, { runId, stopEvidence })}
      copy={{ waiting: presentation.retryWait?.message ?? "Paperclip can't confirm that the previous run stopped. Your message is saved.",
        question: "How did you confirm that no agent is still working on this task?",
        placeholder: "For example: no codex or claude process for this task is running on the server host.",
        resuming: "Starting your Retry…", confirm: "Confirm it stopped" }} />;
  }
  // Other person-owned decisions have their own card on the task (approval,
  // project access, ...). A budget hold has none, so name it here and keep the
  // failure visible. The saved attempt starts by itself once the budget allows.
  if (!optimistic && presentation?.state === "waiting_for_user" && needsSignIn && presentation.canRetry) return (
    <div className={cn("pt-4", className)}>
      <InlineBanner tone="danger" title="Sign-in required"
        actions={<>
          <SignInActionButton preconfiguredHome={preconfiguredHome} agentConfigHref={agentConfigHref} />
          {canRetry && <Button variant="outline" size="sm" onClick={onRetry} data-testid="task-execution-retry">Retry</Button>}
        </>}>
        <p>{signInGuidanceText(preconfiguredHome, true)}</p>
      </InlineBanner>
    </div>
  );
  if (!optimistic && presentation && isBudgetWait(presentation)) return (
    <div className={cn("pt-4", className)}>
      <div role="status" aria-label="Task status" data-testid="task-execution-waiting"
        className="flex items-center gap-3 rounded-lg bg-destructive/10 p-4 text-sm text-foreground">
        <AlertCircle className="size-5 shrink-0 text-destructive" aria-hidden="true" />
        <span className="min-w-0 flex-1">{budgetWaitText(presentation)}</span>
      </div>
    </div>
  );
  if (optimistic || !presentation || presentation.responsibility !== "system" ||
      !["failed", "retry_scheduled"].includes(presentation.state)) return null;
  return (
    <div className={cn(presentation.state === "failed" && "pt-4", className)}>
      <div role="status" aria-label="Task status" className={cn(
        "flex items-center justify-between gap-3 text-sm",
        presentation.state === "failed" ? "rounded-lg bg-destructive/10 p-4 text-foreground" : "text-muted-foreground",
      )}>
        {presentation.state === "failed" && <AlertCircle className="size-5 shrink-0 text-destructive" aria-hidden="true" />}
        <span className="min-w-0 flex-1">{presentation.state === "retry_scheduled"
          ? step ? `${step}. ${retryIn}`
            : presentation.setupFailure ? `${presentation.setupFailure.message}. ${retryIn}` : retryIn
          : presentation.retryWait ? withRetryWarning(presentation.retryWait.message)
          : presentation.runtimeSecretFailure
            ? <>{presentation.runtimeSecretFailure.body} {presentation.canRetry && presentation.runtimeSecretFailure.nextAction}</>
          : presentation.workspaceFailure
            ? <>Couldn’t prepare the task folders. {presentation.workspaceFailure.message}</>
          : presentation.setupFailure
            ? <>Couldn’t set up the task workspace. {presentation.setupFailure.message}. Fix the command in the project’s workspace settings, then retry.</>
            : retryWarning ?? "Couldn’t finish this attempt. Your message is saved."}</span>
        {canRetry && presentation.canRetry && <Button variant="outline" size="sm" className="shrink-0" onClick={onRetry} data-testid="task-execution-retry">Retry</Button>}
      </div>
    </div>
  );
}

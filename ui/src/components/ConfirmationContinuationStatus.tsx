import { createContext, useContext } from "react";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import type { RunForIssue } from "@/api/activity";
import type { LiveRunForIssue } from "@/api/heartbeats";

type StatusByCard = ReadonlyMap<string, string>;
const EMPTY_STATUS: StatusByCard = new Map();
export const ConfirmationContinuationContext = createContext<StatusByCard>(EMPTY_STATUS);

// Both policies wake the assignee when a confirmation is accepted.
const WAKE_ON_ACCEPT = new Set<string>(["wake_assignee", "wake_assignee_on_accept"]);
export function hasConfirmationContinuation(card: Pick<IssueThreadInteraction, "kind" | "status" | "continuationPolicy">) {
  return card.kind === "request_confirmation" && card.status === "accepted" && WAKE_ON_ACCEPT.has(card.continuationPolicy);
}

export function confirmationContinuation(input: {
  issueId: string; companyId: string; allowed: boolean;
  cards: IssueThreadInteraction[]; runs?: RunForIssue[]; liveRuns?: LiveRunForIssue[];
}): StatusByCard {
  if (!input.allowed || !input.runs || !input.liveRuns) return EMPTY_STATUS;
  const runByCard = new Map<string, RunForIssue | null>();
  for (const run of input.runs) {
    const id = run.confirmationInteractionId;
    if (id) runByCard.set(id, runByCard.has(id) ? null : run);
  }
  const liveById = new Map(input.liveRuns.map(run => [run.id, run]));
  const status = new Map<string, string>();
  for (const card of input.cards) {
    if (card.issueId !== input.issueId || card.companyId !== input.companyId || !hasConfirmationContinuation(card)) continue;
    const run = runByCard.get(card.id);
    if (!run) continue;
    const live = liveById.get(run.runId);
    let text: string;
    if (run.status === "queued") text = live?.status === "queued" ? "Response received · queued" : "Response received · start unconfirmed";
    else if (run.status === "running") {
      text = live?.status === "running" && live.processStartedAt && Number.isFinite(Date.parse(live.processStartedAt))
        ? "Response received · process started" : "Response received · start unconfirmed";
    } else if (live) continue;
    else if (run.status === "succeeded") text = "Response received · run completed";
    else if (run.status === "failed") text = "Response received · run failed";
    else if (run.status === "cancelled") text = "Response received · run cancelled";
    else if (run.status === "timed_out") text = "Response received · run timed out";
    else if (run.status === "interrupted") text = "Response received · run interrupted";
    else continue;
    status.set(card.id, text);
  }
  return status;
}

export function ConfirmationContinuationStatus({ cardId }: { cardId: string }) {
  const text = useContext(ConfirmationContinuationContext).get(cardId);
  return text ? <p data-testid="confirmation-continuation-status" className="text-xs text-muted-foreground">{text}</p> : null;
}

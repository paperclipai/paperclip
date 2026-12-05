import { createContext, useContext } from "react";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import type { RunForIssue } from "@/api/activity";
import type { LiveRunForIssue } from "@/api/heartbeats";

type Value = { cardId: string; text: string } | null;
export const ConfirmationContinuationContext = createContext<Value>(null);

export function confirmationContinuation(input: {
  issueId: string; companyId: string; allowed: boolean;
  cards: IssueThreadInteraction[]; runs?: RunForIssue[]; liveRuns?: LiveRunForIssue[];
}): Value {
  if (!input.allowed || !input.runs || !input.liveRuns) return null;
  const cards = input.cards.filter(card => card.issueId === input.issueId && card.companyId === input.companyId &&
    card.kind === "request_confirmation" && card.status === "accepted" && card.continuationPolicy === "wake_assignee");
  if (cards.length !== 1) return null;
  const card = cards[0]!;
  const runs = input.runs.filter(run => run.confirmationInteractionId === card.id);
  if (runs.length !== 1) return null;
  const run = runs[0]!;
  const live = input.liveRuns.find(item => item.id === run.runId);
  let text: string;
  if (run.status === "queued") text = live?.status === "queued" ? "Response received · queued" : "Response received · start unconfirmed";
  else if (run.status === "running") text = live?.status === "running" && live.processStartedAt && Number.isFinite(Date.parse(live.processStartedAt)) ? "Response received · process started" : "Response received · start unconfirmed";
  else if (live) return null;
  else if (run.status === "succeeded") text = "Response received · run completed";
  else if (run.status === "failed") text = "Response received · run failed";
  else if (run.status === "cancelled") text = "Response received · run cancelled";
  else return null;
  return { cardId: card.id, text };
}

export function ConfirmationContinuationStatus({ cardId }: { cardId: string }) {
  const value = useContext(ConfirmationContinuationContext);
  return value?.cardId === cardId ? <p data-testid="confirmation-continuation-status" className="mt-1 text-xs text-muted-foreground">{value.text}</p> : null;
}

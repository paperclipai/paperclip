import { expect, it } from "vitest";
import { confirmationContinuation } from "./ConfirmationContinuationStatus";

const card = { id: "card-a", issueId: "issue-a", companyId: "company-a", kind: "request_confirmation", status: "accepted", continuationPolicy: "wake_assignee" } as any;
const run = { runId: "run-a", confirmationInteractionId: "card-a", status: "queued" } as any;
const live = { id: "run-a", status: "queued", processStartedAt: null } as any;
const input = { issueId: "issue-a", companyId: "company-a", allowed: true, cards: [card], runs: [run], liveRuns: [live] };

it("uses only the matching card and run; requires process evidence for started", () => {
  expect(confirmationContinuation(input)?.text).toContain("queued");
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "running" }] })?.text).toContain("start unconfirmed");
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "running" }], liveRuns: [{ ...live, id: "other", processStartedAt: "2026-01-01T00:00:00Z" }] })?.text).toContain("start unconfirmed");
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "running" }], liveRuns: [{ ...live, status: "running", processStartedAt: "2026-01-01T00:00:00Z" }] })?.text).toContain("process started");
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "succeeded" }], liveRuns: [] })?.text).toContain("run completed");
});
it("returns unknown on denied reads, questions, mismatches, missing or ambiguous provenance", () => {
  expect(confirmationContinuation({ ...input, allowed: false })).toBeNull();
  expect(confirmationContinuation({ ...input, cards: [{ ...card, kind: "ask_user_questions", status: "answered" }] })).toBeNull();
  expect(confirmationContinuation({ ...input, cards: [{ ...card, companyId: "other" }] })).toBeNull();
  expect(confirmationContinuation({ ...input, cards: [card, { ...card, id: "card-b" }] })).toBeNull();
  expect(confirmationContinuation({ ...input, runs: [{ ...run, confirmationInteractionId: null }] })).toBeNull();
  expect(confirmationContinuation({ ...input, runs: [run, { ...run, runId: "other" }] })).toBeNull();
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "succeeded" }] })).toBeNull();
});

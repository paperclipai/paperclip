import { expect, it } from "vitest";
import { confirmationContinuation } from "./ConfirmationContinuationStatus";

const card = { id: "card-a", issueId: "issue-a", companyId: "company-a", kind: "request_confirmation", status: "accepted", continuationPolicy: "wake_assignee" } as any;
const run = { runId: "run-a", confirmationInteractionId: "card-a", status: "queued" } as any;
const live = { id: "run-a", status: "queued", processStartedAt: null } as any;
const input = { issueId: "issue-a", companyId: "company-a", allowed: true, cards: [card], runs: [run], liveRuns: [live] };

it("uses only the matching card and run; requires process evidence for started", () => {
  expect(confirmationContinuation(input).get(card.id)).toContain("queued");
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "running" }] }).get(card.id)).toContain("start unconfirmed");
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "running" }], liveRuns: [{ ...live, id: "other", processStartedAt: "2026-01-01T00:00:00Z" }] }).get(card.id)).toContain("start unconfirmed");
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "running" }], liveRuns: [{ ...live, status: "running", processStartedAt: "2026-01-01T00:00:00Z" }] }).get(card.id)).toContain("process started");
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "succeeded" }], liveRuns: [] }).get(card.id)).toContain("run completed");
});
it("returns unknown on denied reads, questions, mismatches, missing or ambiguous provenance", () => {
  expect(confirmationContinuation({ ...input, allowed: false })).toEqual(new Map());
  expect(confirmationContinuation({ ...input, cards: [{ ...card, kind: "ask_user_questions", status: "answered" }] })).toEqual(new Map());
  expect(confirmationContinuation({ ...input, cards: [{ ...card, companyId: "other" }] })).toEqual(new Map());
  expect(confirmationContinuation({ ...input, runs: [{ ...run, confirmationInteractionId: null }] })).toEqual(new Map());
  expect(confirmationContinuation({ ...input, runs: [run, { ...run, runId: "other" }] })).toEqual(new Map());
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status: "succeeded" }] })).toEqual(new Map());
});


it("resolves each accepted card independently and suppresses only ambiguous matches", () => {
  const other = { ...card, id: "card-b" };
  const otherRun = { ...run, runId: "run-b", confirmationInteractionId: other.id, status: "succeeded" };
  const both = { ...input, cards: [card, other], runs: [run, otherRun] };
  expect(confirmationContinuation({ ...both, runs: [run] }).get(card.id)).toBe("Response received · queued");
  expect(confirmationContinuation(both)).toEqual(new Map([
    [card.id, "Response received · queued"],
    [other.id, "Response received · run completed"],
  ]));
  expect(confirmationContinuation({ ...both, runs: [run, { ...run, runId: "duplicate" }, otherRun] })).toEqual(
    new Map([[other.id, "Response received · run completed"]]),
  );
});

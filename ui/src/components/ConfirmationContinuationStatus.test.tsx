import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { runningToolActionInteraction } from "@/fixtures/issueThreadInteractionFixtures";
import { TaskChatInteractionCard } from "./task-chat/TaskChatInteractionCard";
import { ConfirmationContinuationContext, confirmationContinuation } from "./ConfirmationContinuationStatus";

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

it("keeps lookup work linear across an expanded history of hundreds of runs and cards", () => {
  const cardCount = 400;
  const extraRuns = 1600;
  let reads = 0;
  const limit = 12 * (cardCount * 2 + extraRuns + cardCount);
  const counted = <T extends object>(value: T): T => new Proxy(value, {
    get(target, key, receiver) {
      if (typeof key === "string" && ++reads > limit) throw new Error(`lookup work exceeded ${limit} reads`);
      return Reflect.get(target, key, receiver);
    },
  });
  const statuses = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
  const cards = Array.from({ length: cardCount }, (_, i) => counted({ ...card, id: `card-${i}` }));
  const runs = [
    ...Array.from({ length: extraRuns }, (_, i) => counted({ ...run, runId: `history-${i}`, confirmationInteractionId: null, status: "succeeded" })),
    ...Array.from({ length: cardCount }, (_, i) => counted({ ...run, runId: `run-${i}`, confirmationInteractionId: `card-${i}`, status: statuses[i % statuses.length] })),
  ];
  const liveRuns = Array.from({ length: cardCount }, (_, i) => i % statuses.length < 2
    ? counted({ ...live, id: `run-${i}`, status: statuses[i % statuses.length], processStartedAt: "2026-01-01T00:00:00Z" })
    : counted({ ...live, id: `finished-${i}`, status: "running" }));

  const result = confirmationContinuation({ ...input, cards, runs, liveRuns });

  expect(result.size).toBe(cardCount);
  expect(result.get("card-0")).toBe("Response received · queued");
  expect(result.get("card-1")).toBe("Response received · process started");
  expect(result.get("card-2")).toBe("Response received · run completed");
  expect(result.get("card-3")).toBe("Response received · run failed");
  expect(result.get(`card-${cardCount - 1}`)).toBe("Response received · run cancelled");
  expect(reads).toBeLessThanOrEqual(limit);
});

it.each(["queued", "process started", "run completed"])("shows a verified tool approval continuation as %s", (status) => {
  const interaction = { ...runningToolActionInteraction, continuationPolicy: "wake_assignee" as const };
  const notice = `Response received · ${status}`;
  const render = (byCard: ReadonlyMap<string, string>, value = interaction) => renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider>
        <ConfirmationContinuationContext.Provider value={byCard}>
          <TaskChatInteractionCard item={{ id: value.id, kind: "interaction", interaction: value }} />
        </ConfirmationContinuationContext.Provider>
      </ThemeProvider>
    </QueryClientProvider>,
  );

  const matched = new Map([[interaction.id, notice]]);
  expect(render(matched)).toContain(notice);
  expect(render(new Map([["other-card", notice]]))).not.toContain(notice);
  expect(render(matched, { ...interaction, status: "pending", result: null })).not.toContain(notice);
});

it("shows status for confirmations that wake the assignee on acceptance", () => {
  const onAccept = { ...card, continuationPolicy: "wake_assignee_on_accept" };
  expect(confirmationContinuation({ ...input, cards: [onAccept] }).get(card.id)).toBe("Response received · queued");
  expect(confirmationContinuation({ ...input, cards: [{ ...card, continuationPolicy: "none" }] })).toEqual(new Map());
  const interaction = { ...runningToolActionInteraction, continuationPolicy: "wake_assignee_on_accept" as const };
  const notice = "Response received · queued";
  expect(renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider>
        <ConfirmationContinuationContext.Provider value={new Map([[interaction.id, notice]])}>
          <TaskChatInteractionCard item={{ id: interaction.id, kind: "interaction", interaction }} />
        </ConfirmationContinuationContext.Provider>
      </ThemeProvider>
    </QueryClientProvider>,
  )).toContain(notice);
});

it.each([
  ["timed_out", "Response received · run timed out"],
  ["interrupted", "Response received · run interrupted"],
])("keeps an ended label when the continuation run is %s", (status, text) => {
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status }], liveRuns: [] }).get(card.id)).toBe(text);
  expect(confirmationContinuation({ ...input, runs: [{ ...run, status }] })).toEqual(new Map());
});

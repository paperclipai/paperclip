// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatRun } from "./chat-flow.js";
import { collectQuestionCardLinks, pendingLeadQuestionCards, type QuestionCardInteraction } from "./chat-question-card-links.js";

const page = { evaluate: (async (read: (input: unknown) => unknown, input: unknown) => read(input)) as never };
const show = (body: string, attributes = "") => { document.body.innerHTML = `<main data-testid="task-chat-thread"><div id="comment-human">Hire Morgan.</div>
  <section data-testid="task-chat-composer-takeover" ${attributes}>${body}<p id="card-path-prompt">Which way?</p></section></main>`; };
const collect = (ids = ["card"]) => collectQuestionCardLinks(page, ids, 2, 1);
beforeEach(() => { vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{ width: 20, height: 20 }] as unknown as DOMRectList); });
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ""; });

it("collects the links the pending card renders", async () => {
  show('Open <a href="/COM/agents/new">/COM/agents/new</a>.');
  expect(await collect()).toEqual(["/COM/agents/new"]);
});
it("does not count a path the card shows as plain text", async () => {
  show("Open /COM/agents/new.");
  expect(await collect()).toEqual([]);
});
it.each([
  ["another request's card", 'Open <a href="/COM/agents/new">form</a>', "", ["other"]],
  ["a hidden card", 'Open <a href="/COM/agents/new">form</a>', "hidden", ["card"]],
  ["a hidden link", 'Open <a href="/COM/agents/new" aria-hidden="true">form</a>', "", ["card"]],
] as const)("ignores %s", async (_label, body, attributes, ids) => {
  show(body, attributes);
  expect(await collect([...ids])).toEqual([]);
});

const run = { id: "run", companyId: "company", agentId: "ceo", status: "succeeded", contextSnapshot: { issueId: "source" } } as unknown as ChatRun;
const card: QuestionCardInteraction = { id: "card", companyId: "company", issueId: "source", kind: "ask_user_questions", status: "pending", createdByAgentId: "ceo", createdByUserId: null, sourceRunId: "run" };
const pending = (change: Partial<QuestionCardInteraction> = {}) => pendingLeadQuestionCards({ companyId: "company", sourceId: "source", leadId: "ceo", runs: [run], interactions: [{ ...card, ...change }] });
it("takes only the lead's own pending question in this conversation", () => {
  expect(pending()).toEqual(["card"]);
  for (const change of [{ status: "answered" }, { createdByAgentId: "morgan" }, { createdByUserId: "person" }, { sourceRunId: "other" }, { issueId: "other" }, { companyId: "other" },
    { kind: "request_confirmation" }, { dismissedAt: "2026-12-29T00:00:00Z" }]) expect(pending(change), JSON.stringify(change)).toEqual([]);
});

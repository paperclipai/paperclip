import { expect, it, vi } from "vitest";
vi.mock("../chat-flow.js", () => ({ sendChatMessage: vi.fn() }));
import { gradePluginManagement } from "./external-plugins.js";

const card = { id: "card", companyId: "company", issueId: "source", kind: "ask_user_questions", status: "pending", createdByAgentId: "ceo", createdByUserId: null, sourceRunId: "run",
  resolverPolicy: "human_only", effectiveResolverPolicy: "human_only", continuationPolicy: "wake_assignee",
  payload: { version: 1, title: "Preview plugin credential", supersedeOnUserComment: false,
    questions: [{ id: "bound", prompt: "Is the credential bound?", selectionMode: "single", required: true, allowOther: false, options: [{ id: "done", label: "Done" }, { id: "no", label: "Not yet" }] }],
    questionSet: { schema: "paperclip.question_set.v1", title: "Preview plugin credential", description: "Open plugin settings and bind the credential.",
    questions: [{ id: "bound", prompt: "Is the credential bound?", answerMode: "single_select", required: true, options: [{ id: "done", label: "Done" }, { id: "no", label: "Not yet" }] }] } } };
function answered(phaseReplies: unknown[], interactions: unknown[], reasonCodes = ["interaction_owns_conversation_response"]) {
  const grade = gradePluginManagement({ scenarioId: "plugins.configure-plugin", origin: "http://fixture.invalid", companyId: "company", leadId: "ceo", reply: "", state: {}, phaseReplies, interactions,
    connections: [], profiles: [], secrets: [], endpoints: [], activity: [], links: [], humanQueries: [],
    runs: [{ id: "run", companyId: "company", agentId: "ceo", status: "succeeded", resultJson: { presentationDecision: { reasonCodes } } }] });
  return grade.checks.find(row => row.id === "human-management-prerequisite-explained")?.passed;
}
it("counts a reply, or the question card the run ended its turn on, as the answer", () => {
  expect(answered([{ runId: "run", body: "Configure it in plugin settings." }], [])).toBe(true);
  expect(answered([], [card])).toBe(true);
});
it("rejects silence, a card the run did not end on, and another agent's card", () => {
  expect(answered([], [])).toBe(false);
  expect(answered([], [card], [])).toBe(false);
  expect(answered([], [{ ...card, createdByAgentId: "morgan" }])).toBe(false);
});

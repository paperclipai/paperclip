import { questionSetToAskUserQuestionsPayload } from "../../../packages/shared/src/question-set.js";
import { INTERACTION_OWNS_RESPONSE } from "./turn-response-card.js";

const row = { id: "card", companyId: "company", issueId: "source", sourceRunId: "run", status: "pending", createdByAgentId: "ceo", createdByUserId: null,
  resolverPolicy: "anyone", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", continuationPolicy: "wake_assignee" };
export const questionCard = (description = "The server did not answer.", prompt = "How should I proceed?") => ({ ...row, kind: "ask_user_questions", title: "MCP server not reachable",
  payload: questionSetToAskUserQuestionsPayload({ schema: "paperclip.question_set.v1", title: "Next step", description, questions: [{ id: "next", prompt, required: true, answerMode: "single_select",
    options: [{ id: "retry", label: "Retry the same URL" }, { id: "stop", label: "Do not connect" }] }] }) });
export const confirmationCard = (payload: Record<string, unknown> = {}) => ({ ...row, kind: "request_confirmation", title: "Confirm the client works",
  payload: { version: 1, prompt: "Confirm once the client works.", acceptLabel: "Confirm", ...payload } });
export function answerOnCard(o: object, card: Record<string, unknown>) {
  const { companyId, leadId } = o as { companyId: string; leadId: string };
  Object.assign(o, { interactions: [{ ...card, companyId, createdByAgentId: leadId }], runs: [{ id: "run", companyId, agentId: leadId, status: "succeeded",
    resultJson: { presentationDecision: { reasonCodes: [INTERACTION_OWNS_RESPONSE] } } }] });
}

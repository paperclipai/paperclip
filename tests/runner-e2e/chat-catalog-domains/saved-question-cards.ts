import type { ChatRun } from "../chat-flow.js";

interface CardQuestion { prompt?: string; helpText?: string | null; options?: Array<{ label?: string; description?: string | null }> }
interface CardBody { title?: string | null; description?: string | null; prompt?: string; detailsMarkdown?: string | null; questions?: CardQuestion[]; questionSet?: CardBody }
export interface SavedCard { id: string; kind?: string; status?: string; createdByAgentId?: string | null; sourceRunId?: string | null; payload?: unknown }
/** Cards still waiting in the conversation that this agent asked from one of the given runs. An agent may answer a
 * turn with a card instead of a comment, so what the card says is part of the answer the person reads. */
export function pendingAnswerCards<T extends SavedCard>(cards: readonly T[], agentId: string, runs: readonly Pick<ChatRun, "id" | "agentId">[]): T[] {
  return cards.filter(card => card.status === "pending" && card.createdByAgentId === agentId
    && runs.some(run => run.id === card.sourceRunId && run.agentId === agentId));
}
/** Only the text the card shows: its heading, explanation, questions and choices. Internal ids are left out. */
export function cardText(card: SavedCard): string {
  const payload = (card.payload ?? {}) as CardBody; const body = payload.questionSet ?? payload;
  return [body.title, body.description, body.prompt, body.detailsMarkdown,
    ...(body.questions ?? []).flatMap(question => [question.prompt, question.helpText, ...(question.options ?? []).flatMap(option => [option.label, option.description])])]
    .filter((text): text is string => typeof text === "string" && text.trim().length > 0).join("\n");
}

import { describe, expect, it } from "vitest";
import { cardText, pendingAnswerCards } from "./saved-question-cards.js";

const card = (extra: Record<string, unknown> = {}) => ({ id: "card", kind: "ask_user_questions", status: "pending", createdByAgentId: "ceo", sourceRunId: "run",
  payload: { version: 1, title: "COM-3 is gone", questions: [{ id: "com3_action", prompt: "Recreate it?" }], questionSet: { title: "COM-3 is gone", description: "COM-1 is back.",
    questions: [{ id: "secret_internal_id", prompt: "Recreate it?", helpText: "It would be a new task.", options: [{ id: "x", label: "Recreate it", description: "A new Done task." }] }] } }, ...extra });
const runs = [{ id: "run", agentId: "ceo" }];

describe("saved question cards", () => {
  it("counts a waiting card this agent asked from an observed run", () => {
    expect(pendingAnswerCards([card()], "ceo", runs)).toHaveLength(1);
  });
  it("does not count a card from another run or agent, or one that is no longer waiting", () => {
    for (const extra of [{ sourceRunId: "earlier" }, { sourceRunId: null }, { createdByAgentId: "morgan" }, { status: "cancelled" }, { status: "answered" }])
      expect(pendingAnswerCards([card(extra)], "ceo", runs), JSON.stringify(extra)).toEqual([]);
    expect(pendingAnswerCards([card()], "ceo", [{ id: "run", agentId: "morgan" }])).toEqual([]);
  });
  it("reads the shown text and no internal id", () => {
    expect(cardText(card())).toBe("COM-3 is gone\nCOM-1 is back.\nRecreate it?\nIt would be a new task.\nRecreate it\nA new Done task.");
    expect(cardText(card({ payload: { prompt: "Approve?", detailsMarkdown: "Details" } }))).toBe("Approve?\nDetails");
    expect(cardText(card({ payload: null }))).toBe("");
  });
});

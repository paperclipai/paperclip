import { describe, expect, it } from "vitest";
import { liveRunInputCommentIds, questionAnswerRunIds, runInputCommentIds } from "./run-input-comments";

const run = { runId: "run-2", wakeCommentIds: ["request"], wakeCommentId: "request", contextCommentId: "request", firstTurnCommentIds: null };

describe("messages that a run took as input", () => {
  it("keeps the request with the run that it started, not with the run that an answered question started", () => {
    expect(runInputCommentIds({ ...run, triggeringChatInputId: "request" }, new Set())).toEqual(["request"]);
    expect(runInputCommentIds({ ...run, triggeringChatInputId: "question" }, new Set())).toEqual([]);
    expect(runInputCommentIds({ ...run, triggeringChatInputId: null }, new Set(["run-2"]))).toEqual([]);
    expect(runInputCommentIds({ ...run, triggeringChatInputId: "question", firstTurnCommentIds: ["late"] }, new Set())).toEqual(["late"]);
    expect(runInputCommentIds({ ...run, wakeCommentIds: null, wakeCommentId: null }, new Set())).toEqual(["request"]);
  });

  it("applies the same rule to a live run, including one from a server that does not name the input yet", () => {
    const live = { id: "run-2", contextCommentId: "request", contextWakeCommentId: "request" };
    expect(liveRunInputCommentIds({ ...live, triggeringChatInputId: "question" }, new Set())).toEqual([]);
    expect(liveRunInputCommentIds({ ...live, triggeringChatInputId: "request" }, new Set())).toEqual(["request"]);
    expect(liveRunInputCommentIds(live, new Set())).toEqual(["request"]);
    expect(liveRunInputCommentIds(live, new Set(["run-2"]))).toEqual([]);
  });

  it("does not count an answer that joined the run which asked", () => {
    const delivered = (targetRunId: string, deliveryMode: string) => ({ action: "issue.question_response_delivered", details: { targetRunId, deliveryMode } });
    expect(questionAnswerRunIds([delivered("asking", "steered"), delivered("next", "wake_fallback")])).toEqual(new Set(["next"]));
  });
});

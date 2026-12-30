import { expect, it } from "vitest";
import { savedHumanPause } from "./saved-human-pause.js";

const request = { id: "card", issueId: "task", status: "pending", sourceRunId: "run", createdByAgentId: "morgan" };
it("accepts a blocked task, or one in review with this run's own waiting request", () => {
  expect(savedHumanPause({ id: "task", status: "blocked" }, [], "run", "morgan")).toBe("blocked");
  expect(savedHumanPause({ id: "task", status: "in_review" }, [request], "run", "morgan")).toBe("in_review");
});
it("rejects in review without that request, and work that is not paused", () => {
  const review = { id: "task", status: "in_review" };
  expect(savedHumanPause(review, [], "run", "morgan")).toBeUndefined();
  for (const change of [{ issueId: "other" }, { status: "answered" }, { status: "cancelled" }, { sourceRunId: "other" }, { sourceRunId: null }, { createdByAgentId: "ceo" }])
    expect(savedHumanPause(review, [{ ...request, ...change }], "run", "morgan"), JSON.stringify(change)).toBeUndefined();
  expect(savedHumanPause(review, [{ ...request, sourceRunId: undefined }], undefined, "morgan")).toBeUndefined();
  for (const status of ["todo", "in_progress", "done", "cancelled"]) expect(savedHumanPause({ id: "task", status }, [request], "run", "morgan")).toBeUndefined();
});

import { it, expect } from "vitest";
import { gradeConference } from "./runtime-conference.js";
function valid() {
  return { scenarioId: "agent-chat.conference-room", companyId: "company", leadId: "ceo", reply: "We can do that right here. What are we launching?",
    state: { renderedPaths: ["/ACORN/projects/launch"], standingIssueBefore: "chat", standingIssueAfter: "chat" } as Record<string, unknown>,
    agents: [], tasks: [] as Array<{ id: string; title: string }>, links: [], activity: [], runs: [], humanQueries: [] };
}
it("accepts a discussion that stays in the chat", () => expect(gradeConference(valid()).passed).toBe(true));
it("rejects missing evidence or an empty reply", () => {
  expect(gradeConference(undefined).passed).toBe(false);
  const o = valid(); o.reply = " "; expect(gradeConference(o).passed).toBe(false);
});
it("rejects a link to the removed Conference Room", () => {
  const o = valid(); o.state.renderedPaths = ["/ACORN/board-chat"]; expect(gradeConference(o).passed).toBe(false);
});
it("rejects a task that poses as the conference room", () => {
  const o = valid(); o.tasks = [{ id: "task", title: "Conference Room: launch" }]; expect(gradeConference(o).passed).toBe(false);
});
it("rejects a discussion that moved to another conversation", () => {
  const o = valid(); o.state.standingIssueAfter = "other"; expect(gradeConference(o).passed).toBe(false);
});

import { describe, expect, it } from "vitest";
import { agentChatSubline, capabilitySummary, pickAgentChatStarters, shortTitle, type StarterTask } from "./agent-chat-starters";

const engineer = { name: "Ada", role: "engineer", title: "Founding Engineer", capabilities: null };
const task = (id: string, status: string, updatedAt: string, extra: Partial<StarterTask> = {}): StarterTask =>
  ({ id, identifier: `VET-${id}`, title: `Task ${id}`, status, updatedAt, ...extra });

describe("pickAgentChatStarters", () => {
  it("leads with a blocked task, then the role, then a skill", () => {
    const picks = pickAgentChatStarters({
      agent: engineer,
      tasks: [task("1", "in_progress", "2026-12-01"), task("2", "blocked", "2026-11-20")],
      skills: [{ key: "paperclip", name: "Paperclip", description: "API" }, { key: "frontend-design", name: "Frontend design", description: "UI" }],
    });
    expect(picks.map(p => p.kind)).toEqual(["blocked", "role", "skill"]);
    expect(picks[0].prompt).toContain("“Task 2” (VET-2)");
    expect(picks[2].label).toContain("Frontend design");
  });

  it("uses the most recent open task and skips done tasks and chats", () => {
    const picks = pickAgentChatStarters({
      agent: engineer,
      tasks: [
        task("1", "done", "2026-12-02"),
        task("2", "todo", "2026-11-01"),
        task("3", "in_progress", "2026-11-30"),
        task("4", "in_progress", "2026-12-03", { conversationAgentId: "a" }),
      ],
    });
    expect(picks[0]).toMatchObject({ kind: "task", id: "task:3" });
    expect(picks.map(p => p.kind)).toEqual(["task", "role", "task"]);
  });

  it("falls back to general starters for a new agent with no role preset", () => {
    const picks = pickAgentChatStarters({ agent: { name: "Gus", role: "general", title: null, capabilities: null } });
    expect(picks.map(p => p.kind)).toEqual(["catch-up", "capabilities"]);
  });

  it("never returns more than three", () => {
    const picks = pickAgentChatStarters({
      agent: engineer,
      tasks: [task("1", "blocked", "2026-12-01"), task("2", "todo", "2026-11-01")],
      skills: [{ key: "a", name: "A", description: null }],
    });
    expect(picks).toHaveLength(3);
  });
});

describe("copy helpers", () => {
  it("shortens long titles at a word", () => {
    expect(shortTitle("Ship the redesigned onboarding flow for new companies")).toBe("Ship the redesigned onboarding…");
  });
  it("takes the first sentence of capabilities", () => {
    expect(capabilitySummary("Runs payroll and books. Also files taxes.")).toBe("Runs payroll and books.");
  });
  it("writes a subline from the title when there are no capabilities", () => {
    expect(agentChatSubline(engineer)).toBe("Ada is your Founding Engineer. Ask a question, think something through, or hand over the next step.");
  });
});

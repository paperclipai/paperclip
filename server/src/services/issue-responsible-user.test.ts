import { describe, expect, it } from "vitest";
import { resolveResponsibleUserIdForAssignmentUpdate } from "./issue-responsible-user.js";

describe("resolveResponsibleUserIdForAssignmentUpdate", () => {
  const baseInput = {
    previousAssigneeAgentId: null,
    previousAssigneeUserId: null,
    nextAssigneeAgentId: "agent-worker",
    nextAssigneeUserId: null,
    nextStatus: "todo",
    previousResponsibleUserId: "user-creator",
    actorUserId: "user-assigner",
    actorAgentId: null,
    conversationAgentId: null,
    originKind: null,
    workflowControlledAssignment: false,
  };

  it("claims responsibleUserId when a human assigns an unassigned task to an agent", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate(baseInput)).toBe("user-assigner");
  });

  it("claims responsibleUserId when assigning an unassigned backlog or blocked task to an agent", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate({ ...baseInput, nextStatus: "backlog" })).toBe("user-assigner");
    expect(resolveResponsibleUserIdForAssignmentUpdate({ ...baseInput, nextStatus: "blocked" })).toBe("user-assigner");
    expect(resolveResponsibleUserIdForAssignmentUpdate({ ...baseInput, nextStatus: "in_progress" })).toBe("user-assigner");
  });

  it("claims responsibleUserId when the unassigned task had no previous responsible user", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      previousResponsibleUserId: null,
    })).toBe("user-assigner");
  });

  it("returns undefined when the assigning user is already the responsible user", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      previousResponsibleUserId: "user-assigner",
    })).toBeUndefined();
  });

  it("preserves responsibleUserId when reassigning an already-assigned task", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      previousAssigneeAgentId: "agent-other",
    })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      previousAssigneeUserId: "user-creator",
    })).toBeUndefined();
  });

  it("preserves responsibleUserId when assigning to a human or unassigning", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      nextAssigneeAgentId: null,
      nextAssigneeUserId: "user-assigner",
    })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      nextAssigneeAgentId: null,
      nextAssigneeUserId: null,
    })).toBeUndefined();
  });

  it("preserves responsibleUserId on closed statuses", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate({ ...baseInput, nextStatus: "done" })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({ ...baseInput, nextStatus: "cancelled" })).toBeUndefined();
  });

  it("preserves responsibleUserId for agent, system, workflow-controlled, or explicit updates", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      actorUserId: null,
      actorAgentId: "agent-actor",
    })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      actorAgentId: "agent-actor",
    })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      actorUserId: "   ",
    })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      workflowControlledAssignment: true,
    })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      explicitResponsibleUserId: "user-explicit",
    })).toBeUndefined();
  });

  it("never rewrites direct agent chats or personal dashboard conversations", () => {
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      conversationAgentId: "agent-worker",
    })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      originKind: "responsibility_dashboard",
    })).toBeUndefined();
    expect(resolveResponsibleUserIdForAssignmentUpdate({
      ...baseInput,
      originKind: "onboarding_chat",
    })).toBeUndefined();
  });
});

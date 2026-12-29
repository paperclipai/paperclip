import { describe, expect, it } from "vitest";
import { validateChatCatalogGrade } from "./chat-catalog-contract.js";
import { chatCatalogScenarios, chatCatalogInventoryDigest } from "./chat-catalog-inventory.js";
import { runnerMatrix } from "./catalog.js";
import { parseRunnerSelectors, selectRunnerExecutions } from "./selectors.js";
import { chatCatalogCases } from "./chat-catalog-registry.js";

describe("catalog oracle contract", () => {
  it("accepts an independently checked result and rejects missing or contradictory evidence", () => {
    const checks = [{ id: "saved-owner", passed: true, detail: "Persisted assignee matches the requested agent" }];
    expect(validateChatCatalogGrade({ passed: true, checks }).passed).toBe(true);
    expect(validateChatCatalogGrade({ passed: false, checks: [{ ...checks[0]!, passed: false }] }).passed).toBe(false);
    for (const value of [{ passed: true, checks: [] }, { passed: true, checks: [{ ...checks[0]!, passed: false }] },
      { passed: true, checks: [...checks, ...checks] }]) expect(() => validateChatCatalogGrade(value)).toThrow();
  });
  it("discovers each concrete implementation explicitly with its exact query and bounds", () => {
    for (const implementation of chatCatalogCases) {
      // Opt-in harness profiles (for example Antigravity) add separately selected cells.
      const cells = runnerMatrix.filter(cell => cell.suite.id === "chat-features" && !cell.profile.explicitOnly && cell.task.id === implementation.scenarioId);
      expect(cells).toHaveLength(1);
      const cell = cells[0]!;
      expect(cell.task.buildPrompt("nonce")).toBe(chatCatalogScenarios.find(row => row.id === implementation.scenarioId)!.query);
      expect(cell.task.automaticRetryPolicy).toBe("single_attempt");
      expect(selectRunnerExecutions(parseRunnerSelectors(["--id", cell.id])).map(row => row.id)).toEqual([cell.id]);
      expect(selectRunnerExecutions(parseRunnerSelectors(["--all"])).some(row => row.id === cell.id)).toBe(false);
    }
  });
  it("keeps every frozen scenario in the denominator independently of executable readiness", () => {
    expect(chatCatalogScenarios).toHaveLength(231);
    expect(new Set(chatCatalogScenarios.map(row => row.feature)).size).toBe(33);
    expect(new Set(chatCatalogScenarios.flatMap(row => row.capabilities)).size).toBe(182);
    // agent-chat.chat-disabled and agent-chat.conference-room cover old links and the old name of the removed Conference Room;
    // agents.restore-instructions retargeted to no saved history (instruction saves keep none since #14420).
    // access.manage-membership retargeted to read-and-route; activity.routine-audit builds real same-morning history.
    // gateways-profiles.create-gateway and rotate-token: agents keep delegated gateway/token authority and never receive token values.
    // instance-operations.instance-settings retargeted from the removed Agent Chat toggle (always on since #19360), then from the removed Status Cards (#27013), to Areas & Responsibilities.
    // agents.configure-required-agent retargeted from the removed Summarizer (#27013) to the Reflection Coach; the five status-cards scenarios retired with it.
    // execution-environments.choose-capable-target: the second computer is a saved SSH target advertised for Claude Code but never tested.
    // questions-and-approvals.necessary-question: the answer may shape the saved deliverable as well as the brief.
    // tasks.assignment-conflict: the query names the Website task, since "this task" in a chat can mean the chat.
    // routines.manage-other-owner: a direct manager may change a subordinate's routine for an authorized person (since #27636).
    expect(chatCatalogInventoryDigest).toBe("57388818c3214061ff16fef5342fb37c4c3eac65edc85f35477104895c6fcc47");
    for (const implementation of chatCatalogCases) expect(chatCatalogScenarios.some(row => row.id === implementation.scenarioId)).toBe(true);
  });
});

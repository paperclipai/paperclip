import { describe, expect, it } from "vitest";
import {
  evaluateAgentInvokability,
  evaluateErroredAgentRecoveryInvokability,
  listInvalidOrgChainDescendantIds,
  DIRECT_NON_INVOKABLE_STATUSES,
  AUTOMATIC_RUN_NON_INVOKABLE_STATUSES,
  type AgentOrgRow,
} from "../services/agent-invokability.ts";

function agent(partial: Partial<AgentOrgRow> & Pick<AgentOrgRow, "id">): AgentOrgRow {
  return {
    companyId: "company-1",
    name: partial.id,
    reportsTo: null,
    status: "active",
    ...partial,
  };
}

describe("agent invokability", () => {
  it("blocks active descendants under a terminated manager as invalid-org-chain", () => {
    const rows = [
      agent({ id: "ceo", status: "terminated" }),
      agent({ id: "cto", reportsTo: "ceo" }),
      agent({ id: "coder", reportsTo: "cto" }),
    ];

    const result = evaluateAgentInvokability(rows[2], rows);

    expect(result).toMatchObject({
      invokable: false,
      reason: "manager_terminated",
      invalidOrgChain: true,
      details: {
        managerId: "ceo",
        reportingChainAgentIds: ["cto", "ceo"],
      },
    });
  });

  it("reports missing managers and cycles as invalid-org-chain", () => {
    const missingManager = [agent({ id: "coder", reportsTo: "missing" })];
    expect(evaluateAgentInvokability(missingManager[0], missingManager)).toMatchObject({
      invokable: false,
      reason: "manager_missing",
      invalidOrgChain: true,
    });

    const cycle = [
      agent({ id: "a", reportsTo: "b" }),
      agent({ id: "b", reportsTo: "a" }),
    ];
    expect(evaluateAgentInvokability(cycle[0], cycle)).toMatchObject({
      invokable: false,
      reason: "reporting_cycle",
      invalidOrgChain: true,
    });
  });

  it("blocks error-status agents from invocation", () => {
    const target = agent({ id: "errored", status: "error" });

    expect(evaluateAgentInvokability(target, [target])).toMatchObject({
      invokable: false,
      reason: "error",
      invalidOrgChain: false,
      details: { agentId: "errored", agentStatus: "error" },
    });
  });

  it("waives only the agent's own error on the person-requested recovery path", () => {
    const healthy = [
      agent({ id: "ceo" }),
      agent({ id: "coder", status: "error", reportsTo: "ceo" }),
    ];
    expect(evaluateErroredAgentRecoveryInvokability(healthy[1], healthy)).toEqual({ invokable: true });

    const terminated = [
      agent({ id: "ceo", status: "terminated" }),
      agent({ id: "coder", status: "error", reportsTo: "ceo" }),
    ];
    expect(evaluateErroredAgentRecoveryInvokability(terminated[1], terminated)).toMatchObject({
      invokable: false,
      reason: "manager_terminated",
      invalidOrgChain: true,
    });

    const missing = [agent({ id: "coder", status: "error", reportsTo: "missing" })];
    expect(evaluateErroredAgentRecoveryInvokability(missing[0], missing)).toMatchObject({
      invokable: false,
      reason: "manager_missing",
      invalidOrgChain: true,
    });

    const cycle = [
      agent({ id: "a", status: "error", reportsTo: "b" }),
      agent({ id: "b", reportsTo: "a" }),
    ];
    expect(evaluateErroredAgentRecoveryInvokability(cycle[0], cycle)).toMatchObject({
      invokable: false,
      reason: "reporting_cycle",
      invalidOrgChain: true,
    });

    const paused = [agent({ id: "coder", status: "paused" })];
    expect(evaluateErroredAgentRecoveryInvokability(paused[0], paused)).toMatchObject({
      invokable: false,
      reason: "paused",
    });
  });

  it("keeps error invokable at the direct execution-start gate only for a person's wake", () => {
    expect(DIRECT_NON_INVOKABLE_STATUSES.has("error")).toBe(false);
    expect(AUTOMATIC_RUN_NON_INVOKABLE_STATUSES.has("error")).toBe(true);
    expect(AUTOMATIC_RUN_NON_INVOKABLE_STATUSES.has("paused")).toBe(true);
  });

  it("lists non-terminated descendants made invalid by a terminated root", () => {
    const rows = [
      agent({ id: "ceo", status: "terminated" }),
      agent({ id: "cto", reportsTo: "ceo" }),
      agent({ id: "coder", reportsTo: "cto" }),
      agent({ id: "old-coder", reportsTo: "cto", status: "terminated" }),
      agent({ id: "other-root" }),
    ];

    expect(listInvalidOrgChainDescendantIds("ceo", rows).sort()).toEqual(["coder", "cto"]);
  });
});

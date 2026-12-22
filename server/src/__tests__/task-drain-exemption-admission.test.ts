import { afterEach, describe, expect, it } from "vitest";
import {
  countExemptAgentRunWork,
  forgetExecutingRunAgent,
  isAgentHeldByTaskDrain,
  isTaskDrainHoldingEveryAgent,
  noteExecutingRunAgent,
  readTaskDrainExemptAgentIds,
  setControllerLeaseQuiesce,
  startTaskDrain,
  stopTaskDrain,
  tagAgentRunWork,
  tagRunWork,
} from "../services/task-admission.js";

const agentId = "0f8b6c1e-3a52-4d7e-9b1a-2c4d6e8f0a1b";
const otherAgentId = "5d3e2f1a-7b6c-4a9d-8e0f-1a2b3c4d5e6f";

describe("task drain exemptions", () => {
  afterEach(() => {
    setControllerLeaseQuiesce(false);
    stopTaskDrain();
  });

  it("matches an exempt agent named in uppercase", () => {
    startTaskDrain({ exemptAgentIds: [agentId.toUpperCase()] });
    const now = new Date();
    expect(readTaskDrainExemptAgentIds(now)).toEqual([agentId]);
    expect(isAgentHeldByTaskDrain(agentId, now)).toBe(false);
    expect(isAgentHeldByTaskDrain(otherAgentId, now)).toBe(true);
  });

  it("holds every agent while the controller lease hold is on, whatever the drain exempts", () => {
    startTaskDrain({ exemptAgentIds: [agentId] });
    setControllerLeaseQuiesce(true);
    const now = new Date();
    expect(readTaskDrainExemptAgentIds(now)).toEqual([]);
    expect(isTaskDrainHoldingEveryAgent(now)).toBe(true);
    expect(isAgentHeldByTaskDrain(agentId, now)).toBe(true);

    setControllerLeaseQuiesce(false);
    expect(isAgentHeldByTaskDrain(agentId, new Date())).toBe(false);
  });

  it("counts run work tagged by agent or by an executing run as exempt", () => {
    startTaskDrain({ exemptAgentIds: [agentId] });
    const byAgent = Promise.resolve();
    const byRun = Promise.resolve();
    const heldRun = Promise.resolve();
    const untagged = Promise.resolve();
    tagAgentRunWork(byAgent, agentId);
    tagRunWork(byRun, "run-exempt");
    tagRunWork(heldRun, "run-held");
    noteExecutingRunAgent("run-exempt", agentId);
    noteExecutingRunAgent("run-held", otherAgentId);
    try {
      expect(countExemptAgentRunWork([byAgent, byRun, heldRun, untagged], new Date())).toBe(2);
    } finally {
      forgetExecutingRunAgent("run-exempt");
      forgetExecutingRunAgent("run-held");
    }
    expect(countExemptAgentRunWork([byRun], new Date())).toBe(0);
  });

  it("keeps a run's agent while another execution of the same run is still going", () => {
    startTaskDrain({ exemptAgentIds: [agentId] });
    const work = Promise.resolve();
    tagRunWork(work, "run-twice");
    noteExecutingRunAgent("run-twice", agentId);
    noteExecutingRunAgent("run-twice", agentId);
    forgetExecutingRunAgent("run-twice");
    expect(countExemptAgentRunWork([work], new Date())).toBe(1);
    forgetExecutingRunAgent("run-twice");
    expect(countExemptAgentRunWork([work], new Date())).toBe(0);
  });
});

import { describe, expect, it } from "vitest";
import { agentComputerHostsLogin } from "./agent-computer-login";

const computer = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const draft = {
  adapterType: "paperclip_runner",
  defaultEnvironmentId: computer,
  lifecycleState: "verifying" as const,
  status: "paused" as const,
};

describe("agentComputerHostsLogin", () => {
  it("accepts a setup draft whose computer is prepared", () => {
    expect(agentComputerHostsLogin(draft, computer, null)).toBe(true);
  });

  it("waits while the computer is still being prepared", () => {
    expect(agentComputerHostsLogin({ ...draft, lifecycleState: "preparing" }, computer, null)).toBe(false);
    expect(agentComputerHostsLogin({ ...draft, lifecycleState: "paused" }, computer, null)).toBe(false);
  });

  it("accepts a hired agent that is ready, but not one paused after preparation", () => {
    expect(agentComputerHostsLogin({ ...draft, lifecycleState: "ready", status: "idle" }, computer, null)).toBe(true);
    expect(agentComputerHostsLogin({ ...draft, lifecycleState: "ready", status: "paused" }, computer, null)).toBe(false);
  });

  it("refuses an agent awaiting approval or terminated", () => {
    expect(agentComputerHostsLogin({ ...draft, status: "pending_approval" }, computer, null)).toBe(false);
    expect(agentComputerHostsLogin({ ...draft, status: "terminated" }, computer, null)).toBe(false);
  });

  it("waits until the draft is saved as a Paperclip runner on the login environment", () => {
    expect(agentComputerHostsLogin({ ...draft, adapterType: "process" }, computer, null)).toBe(false);
    expect(agentComputerHostsLogin({ ...draft, defaultEnvironmentId: other }, computer, null)).toBe(false);
    expect(agentComputerHostsLogin(draft, null, null)).toBe(false);
  });

  it("follows the instance default when the agent has no environment of its own", () => {
    expect(agentComputerHostsLogin({ ...draft, defaultEnvironmentId: null }, computer, computer)).toBe(true);
    expect(agentComputerHostsLogin({ ...draft, defaultEnvironmentId: null }, computer, other)).toBe(false);
  });
});

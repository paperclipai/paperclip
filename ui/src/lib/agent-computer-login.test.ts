import { describe, expect, it } from "vitest";
import { agentComputerAwaitsHire, agentComputerHostsLogin } from "./agent-computer-login";

const computer = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const draft = {
  adapterType: "paperclip_runner",
  defaultEnvironmentId: computer,
  lifecycleState: "verifying" as const,
  status: "paused" as const,
};

describe("agentComputerHostsLogin", () => {
  it("accepts a prepared draft only once it is saved as a Paperclip runner on the login environment", () => {
    expect(agentComputerHostsLogin(draft, computer, null)).toBe(true);
    expect(agentComputerHostsLogin({ ...draft, lifecycleState: "preparing" }, computer, null)).toBe(false);
    expect(agentComputerHostsLogin({ ...draft, adapterType: "process" }, computer, null)).toBe(false);
    expect(agentComputerHostsLogin({ ...draft, defaultEnvironmentId: other }, computer, null)).toBe(false);
    expect(agentComputerHostsLogin({ ...draft, defaultEnvironmentId: null }, computer, computer)).toBe(true);
  });

  it("recognizes a saved draft that is held unprepared until its hire is approved", () => {
    expect(agentComputerAwaitsHire({ ...draft, lifecycleState: "paused" }, computer, null)).toBe(true);
    expect(agentComputerAwaitsHire({ ...draft, lifecycleState: "preparing" }, computer, null)).toBe(false);
    expect(agentComputerAwaitsHire({ ...draft, lifecycleState: "paused", adapterType: "process" }, computer, null)).toBe(false);
  });
});

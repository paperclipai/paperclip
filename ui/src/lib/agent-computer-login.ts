import { useEffect, useState } from "react";
import { isProviderApiPlacementAgent, type Agent } from "@paperclipai/shared";

type LoginComputerAgent = Pick<Agent, "id" | "adapterType" | "defaultEnvironmentId" | "lifecycleState" | "status"> & {
  adapterConfig?: unknown;
};

function savedForEnvironment(
  agent: Omit<LoginComputerAgent, "id">,
  environmentId: string | null,
  instanceDefaultEnvironmentId: string | null,
): boolean {
  if (isProviderApiPlacementAgent(agent)) return false;
  return Boolean(environmentId) && agent.adapterType === "paperclip_runner"
    && (agent.defaultEnvironmentId ?? instanceDefaultEnvironmentId) === environmentId;
}

export function agentComputerHostsLogin(
  agent: Omit<LoginComputerAgent, "id">,
  environmentId: string | null,
  instanceDefaultEnvironmentId: string | null,
): boolean {
  if (!savedForEnvironment(agent, environmentId, instanceDefaultEnvironmentId)) return false;
  if (agent.lifecycleState === "verifying") return !["terminated", "pending_approval"].includes(agent.status);
  return agent.lifecycleState === "ready" && !["paused", "terminated", "pending_approval"].includes(agent.status);
}

export function agentComputerAwaitsHire(
  agent: Omit<LoginComputerAgent, "id">,
  environmentId: string | null,
  instanceDefaultEnvironmentId: string | null,
): boolean {
  return savedForEnvironment(agent, environmentId, instanceDefaultEnvironmentId)
    && (agent.lifecycleState === "paused" || agent.lifecycleState === "pending_approval");
}

export function useAgentComputerLogin(input: {
  required: boolean;
  agent: LoginComputerAgent | null | undefined;
  environmentId: string | null;
  instanceDefaultEnvironmentId: string | null;
  settled: boolean;
  holdKey: string;
}): { ready: boolean; ownComputer: boolean } {
  const { required, agent, environmentId, instanceDefaultEnvironmentId, settled, holdKey } = input;
  const hosts = Boolean(required && agent && settled && agentComputerHostsLogin(agent, environmentId, instanceDefaultEnvironmentId));
  const key = required && agent ? JSON.stringify([agent.id, environmentId, holdKey]) : null;
  const [prepared, setPrepared] = useState<string | null>(null);
  useEffect(() => {
    setPrepared(current => current === key ? current : hosts && key ? key : null);
  }, [hosts, key]);
  if (!required) return { ready: true, ownComputer: false };
  if (hosts || (key !== null && prepared === key)) return { ready: true, ownComputer: true };
  if (agent && settled && agentComputerAwaitsHire(agent, environmentId, instanceDefaultEnvironmentId)) return { ready: true, ownComputer: false };
  return { ready: false, ownComputer: false };
}

type LoginHost = { environmentId: string | null; requiresAgent: boolean; agentId?: string; ready: boolean; canLogin: boolean };

/** Keep the admitted PTY target through this attempt, even if the draft or capability query updates. */
export function useLoginAttemptHost(scope: string, active: boolean, admit: boolean, candidate: LoginHost): LoginHost {
  const [attempt, setAttempt] = useState<{ scope: string; host: LoginHost } | null>(null);
  if (active && attempt?.scope === scope) return attempt.host;
  if (active && admit && candidate.ready && candidate.canLogin && candidate.environmentId) {
    setAttempt({ scope, host: candidate });
  } else if (attempt) {
    setAttempt(null);
  }
  return candidate;
}

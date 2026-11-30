import { useEffect, useState } from "react";
import type { Agent } from "@paperclipai/shared";

type LoginComputerAgent = Pick<Agent, "id" | "adapterType" | "defaultEnvironmentId" | "lifecycleState" | "status">;

export function agentComputerHostsLogin(
  agent: Omit<LoginComputerAgent, "id">,
  environmentId: string | null,
  instanceDefaultEnvironmentId: string | null,
): boolean {
  if (!environmentId || agent.adapterType !== "paperclip_runner") return false;
  if ((agent.defaultEnvironmentId ?? instanceDefaultEnvironmentId) !== environmentId) return false;
  if (agent.lifecycleState === "verifying") return !["terminated", "pending_approval"].includes(agent.status);
  return agent.lifecycleState === "ready" && !["paused", "terminated", "pending_approval"].includes(agent.status);
}

export function useAgentComputerLoginReady(input: {
  required: boolean;
  agent: LoginComputerAgent | null | undefined;
  environmentId: string | null;
  instanceDefaultEnvironmentId: string | null;
}): boolean {
  const { required, agent, environmentId, instanceDefaultEnvironmentId } = input;
  const hosts = Boolean(required && agent && agentComputerHostsLogin(agent, environmentId, instanceDefaultEnvironmentId));
  const key = required && agent ? JSON.stringify([agent.id, environmentId]) : null;
  const [prepared, setPrepared] = useState<string | null>(null);
  useEffect(() => {
    if (hosts && key) setPrepared(key);
  }, [hosts, key]);
  return !required || hosts || (key !== null && prepared === key);
}

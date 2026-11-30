import { useEffect, useState } from "react";
import type { Agent } from "@paperclipai/shared";

type LoginComputerAgent = Pick<Agent, "id" | "adapterType" | "defaultEnvironmentId" | "lifecycleState" | "status">;

/**
 * Whether this agent's computer can host a sign-in in `environmentId` now.
 *
 * The client side of the server's explicit login target check: a Paperclip
 * runner agent whose environment, its own or inherited from the instance, is
 * the login environment, with a prepared computer. A setup draft holds at
 * `verifying` once its computer is prepared; a hired agent is `ready`.
 *
 * A verification error does not withhold it: a computer that is prepared but
 * failing verification may be failing for want of the very credential this
 * sign-in provides.
 */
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

/**
 * Whether a sign-in on `agent`'s computer may be on screen.
 *
 * Latched per agent and environment once the computer first hosts a login.
 * Each change to a setup draft's configuration — a model pick, the
 * subscription binding saved at the end of the sign-in — sends it back
 * through preparation of the same computer, and that must not unmount a
 * sign-in already on screen. Always true when the login needs no agent.
 */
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

import type { Agent } from "@paperclipai/shared";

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
  agent: Pick<Agent, "adapterType" | "defaultEnvironmentId" | "lifecycleState" | "status">,
  environmentId: string | null,
  instanceDefaultEnvironmentId: string | null,
): boolean {
  if (!environmentId || agent.adapterType !== "paperclip_runner") return false;
  if ((agent.defaultEnvironmentId ?? instanceDefaultEnvironmentId) !== environmentId) return false;
  if (agent.lifecycleState === "verifying") return !["terminated", "pending_approval"].includes(agent.status);
  return agent.lifecycleState === "ready" && !["paused", "terminated", "pending_approval"].includes(agent.status);
}

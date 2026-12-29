/** Placement is a capability check. It does not grant binding or run authority. */
export type ExternalAssignmentProvider = "openai_dot" | "grok_bot" | "muse";

type AgentPlacement = { adapterType: string; adapterConfig: unknown };

export function configuredExternalProvider(agent: AgentPlacement): ExternalAssignmentProvider | null {
  if (agent.adapterType !== "paperclip_runner" || !agent.adapterConfig || typeof agent.adapterConfig !== "object"
      || Array.isArray(agent.adapterConfig)) return null;
  const provider = (agent.adapterConfig as Record<string, unknown>).provider;
  return provider === "openai_dot" || provider === "grok_bot" || provider === "muse" ? provider : null;
}

export class ExternalPlacementUnavailable extends Error {
  constructor(readonly reason: "interactive_client_unavailable" | "interactive_provider_mismatch") {
    super(reason === "interactive_client_unavailable"
      ? "interactive_client_unavailable: No supported interactive assignment client is configured for this adapter. Keep its default adapter."
      : "interactive_provider_mismatch: The requested interactive provider does not match the configured placement.");
  }
}

/** Explicit requests must fail before dispatch, rather than falling back to a local run.
 * Local adapters remain unavailable until a separate supported client contract exists.
 * Binding ownership, readiness, leases, budgets, and Stop retain their existing gates.
 */
export function requireExternalPlacement(agent: AgentPlacement, requestedProvider: unknown): ExternalAssignmentProvider {
  const configured = configuredExternalProvider(agent);
  if (configured === null) throw new ExternalPlacementUnavailable("interactive_client_unavailable");
  if (requestedProvider !== configured) throw new ExternalPlacementUnavailable("interactive_provider_mismatch");
  return configured;
}

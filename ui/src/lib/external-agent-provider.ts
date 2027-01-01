export function externalAgentProvider(agent: {
  adapterType: string;
  adapterConfig?: Record<string, unknown> | null;
} | null | undefined) {
  if (agent?.adapterType !== "paperclip_runner") return null;
  const provider = agent.adapterConfig?.provider;
  return provider === "openai_dot" || provider === "grok_bot" || provider === "muse" || provider === "claude_duet"
    ? provider : null;
}

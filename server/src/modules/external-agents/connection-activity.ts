import type { dotAgentBindings } from "@paperclipai/db";

type Provider = typeof dotAgentBindings.$inferSelect.providerKind;
type Event = "pairing_created" | "paired" | "intake_created" | "assignment_fenced" | "authority_fence_acknowledged" | "binding_revoked";

const prefixes = { openai_dot: "dot", grok_bot: "grok", claude_duet: "duet" };

export function connectionActivity(provider: Provider, event: Event, details: Record<string, unknown>) {
  return { action: `${prefixes[provider]}.${event}`, details: { ...details, provider } };
}

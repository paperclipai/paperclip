import type { ChatProvider } from "@/api/chatEndpoints";

export function chatPluginSlug(provider: ChatProvider): string {
  return provider === "github" ? "github-code-review-bot" : provider;
}

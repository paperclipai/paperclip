import { APP_STORE_DEFINITIONS, type AppDefinition } from "@paperclipai/shared";
import type { ChatProvider } from "@/api/chatEndpoints";

const definitionsByProvider = new Map<ChatProvider, AppDefinition>();
for (const definition of APP_STORE_DEFINITIONS) {
  for (const method of definition.methods) {
    if (method.purpose === "channel" && method.provider) {
      definitionsByProvider.set(method.provider, definition);
    }
  }
}

export const chatPluginDefinitions = [...definitionsByProvider.values()];

export function chatPluginDefinition(provider: ChatProvider): AppDefinition | undefined {
  return definitionsByProvider.get(provider);
}

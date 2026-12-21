import { models as claudeModels } from "@paperclipai/adapter-claude-local";
import { models as openai } from "@paperclipai/adapter-codex-local";
import { models as google } from "@paperclipai/adapter-gemini-local";
import { models as xai } from "@paperclipai/adapter-grok-local";
import type { AiConnectionMetadata } from "@paperclipai/shared";

// Claude Code interprets [1m], but the Messages API expects a plain model ID.
const anthropic = claudeModels.filter(model => !model.id.endsWith("[1m]"));

/** Catalogs follow the saved API connection, never the host CLI's credentials or environment. */
export function fastResponseCatalogModels(connection: Pick<AiConnectionMetadata, "provider" | "routing">) {
  if (connection.routing) return connection.routing.models ?? [];
  return { anthropic, openai, google, xai, openrouter: [], github: [] }[connection.provider];
}

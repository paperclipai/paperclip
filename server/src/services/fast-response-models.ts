import { models as anthropic } from "@2kfi/adapter-claude-local";
import { models as openai } from "@2kfi/adapter-codex-local";
import { models as google } from "@2kfi/adapter-gemini-local";
import { models as xai } from "@2kfi/adapter-grok-local";
import type { AiConnectionMetadata } from "@2kfi/shared";

/** Catalogs follow the saved API connection, never the host CLI's credentials or environment. */
export function fastResponseCatalogModels(connection: Pick<AiConnectionMetadata, "provider" | "routing">) {
  if (connection.routing) return connection.routing.models ?? [];
  return { anthropic, openai, google, xai, openrouter: [], github: [] }[connection.provider];
}

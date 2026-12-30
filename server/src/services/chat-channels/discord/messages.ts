import type { RuntimeContext } from "../runtime-types.js";
import type { DiscordAdapter } from "@chat-adapter/discord";
import type { FileUpload } from "chat";
import { createHash } from "node:crypto";

const DISCORD_MAX_CONTENT_LENGTH = 2000;

type DiscordEmbedField = { name?: unknown; value?: unknown };
type DiscordEmbed = { title?: unknown; description?: unknown; fields?: unknown };
type DiscordPayloadResult = {
  componentCount: number;
  embedCount: number;
  payload: Record<string, unknown>;
};
type DiscordPayloadAdapter = DiscordAdapter & {
  buildMessagePayload?: (
    message: unknown,
    options?: { clearContentForCard?: boolean },
  ) => DiscordPayloadResult;
  truncateContent?: (content: string) => string;
};

function formatDiscordEmbedsText(embeds: DiscordEmbed[]): string {
  const blocks: string[] = [];
  for (const embed of embeds) {
    const parts: string[] = [];
    if (typeof embed.title === "string" && embed.title.trim()) {
      parts.push(`**${embed.title.trim()}**`);
    }
    if (typeof embed.description === "string" && embed.description.trim()) {
      parts.push(embed.description.trim());
    }
    if (Array.isArray(embed.fields)) {
      const fieldLines = embed.fields
        .map((field) => {
          const record = field as DiscordEmbedField;
          const name = typeof record.name === "string" ? record.name.trim() : "";
          const value = typeof record.value === "string" ? record.value.trim() : "";
          if (name && value) return `**${name}**: ${value}`;
          return value || name;
        })
        .filter((line) => line.length > 0);
      if (fieldLines.length > 0) parts.push(fieldLines.join("\n"));
    }
    if (parts.length > 0) blocks.push(parts.join("\n\n"));
  }
  return blocks.join("\n\n");
}

function truncateDiscordContent(
  adapter: DiscordPayloadAdapter,
  content: string,
): string {
  if (typeof adapter.truncateContent === "function") {
    return adapter.truncateContent(content);
  }
  return content.length <= DISCORD_MAX_CONTENT_LENGTH
    ? content
    : `${content.slice(0, DISCORD_MAX_CONTENT_LENGTH - 3)}...`;
}

export function applyDiscordCardContentFallback(
  adapter: DiscordAdapter,
): DiscordAdapter {
  const target = adapter as DiscordPayloadAdapter;
  const original = target.buildMessagePayload;
  if (typeof original !== "function") return adapter;

  target.buildMessagePayload = function patchedBuildMessagePayload(
    message: unknown,
    options?: { clearContentForCard?: boolean },
  ): DiscordPayloadResult {
    const rendered = original.call(this, message, options);
    const embeds = Array.isArray(rendered.payload.embeds)
      ? (rendered.payload.embeds as DiscordEmbed[])
      : [];
    if (embeds.length === 0) return rendered;

    const text = formatDiscordEmbedsText(embeds);
    if (text) {
      rendered.payload.content = truncateDiscordContent(target, text);
      rendered.payload.allowed_mentions = { parse: [] };
      if (options?.clearContentForCard) rendered.payload.embeds = [];
      else delete rendered.payload.embeds;
      rendered.embedCount = 0;
    } else if (options?.clearContentForCard) {
      rendered.payload.embeds = [];
      rendered.embedCount = 0;
    }
    return rendered;
  };
  return adapter;
}


export function discordLifecycleFilesDigest(raw: unknown): string {
  const attachments =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).attachments
      : undefined;
  // Match the pinned Gateway adapter's flattened, ordered file projection.
  // Rotating CDN URLs are transport authority, never source revision identity.
  const projection = Array.isArray(attachments)
    ? attachments.map((attachment) => {
        const row =
          attachment &&
          typeof attachment === "object" &&
          !Array.isArray(attachment)
            ? (attachment as Record<string, unknown>)
            : {};
        return [
          ...["id", "filename", "content_type"].map((key) =>
            typeof row[key] === "string" ? row[key] : null,
          ),
          typeof row.size === "number" && Number.isFinite(row.size)
            ? row.size
            : null,
        ];
      })
    : [];
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}

export function discordMarkdownAttachment(text: string): FileUpload {
    return {
      data: Buffer.from(text, "utf8"),
      filename: "paperclip-response.md",
      mimeType: "text/markdown; charset=utf-8",
    };
  }

export async function admitDiscordSdkMessage(
  endpointId: string,
  runtimeContext: RuntimeContext | undefined,
  options: {
    ensureRuntimeIsCurrent: (endpointId: string, context: RuntimeContext) => Promise<boolean>;
    messageAdmissionBarrier: () => Promise<void> | void;
  },
): Promise<boolean> {
  if (!runtimeContext || !(await options.ensureRuntimeIsCurrent(endpointId, runtimeContext))) return false;
  await options.messageAdmissionBarrier();
  return true;
}

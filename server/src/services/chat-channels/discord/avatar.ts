import type { Readable } from "node:stream";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import {
  agents,
  assets,
  chatEndpoints,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  resolveAgentAppearance,
  type ChatEndpoint,
  type ToolCredentialSecretRef,
} from "@paperclipai/shared";
import {
  conflict,
  notFound,
  unprocessable,
} from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import type { StorageService } from "../../../storage/types.js";
import { logActivity } from "../../activity-log.js";
import { createAgentAvatarPool } from "../../agent-avatar-pool.js";
import type { AgentAvatarRequest } from "../../agent-avatars.js";
import type {
  chatCredentialMutationLease,
  CredentialMutationLeaseGuard,
} from "../../chat-credential-mutation-lease.js";
import type { ConnectionManagementContext } from "../../connection-management.js";
import type { DbOrTransaction, EndpointRecord, EndpointRow } from "../runtime-types.js";

const DISCORD_API_URL = "https://discord.com/api/v10";
const DISCORD_AVATAR_PX = 512;
const DISCORD_AVATAR_BG = { r: 23, g: 23, b: 23 } as const; // #171717
const MAX_CUSTOM_AVATAR_OBJECT_BYTES = 8 * 1024 * 1024;
const AVATAR_UPLOAD_TIMEOUT_MS = 15_000;

async function readStreamBounded(
  stream: Readable,
  maxBytes: number,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      stream.destroy();
      return null;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function avatarFilenameSlug(agentName: string): string {
  const candidate = (agentName || "paperclip")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${candidate || "paperclip"}-discord-avatar.png`;
}

/**
 * Render an agent avatar as an opaque 512x512 PNG on Paperclip's #171717 dark
 * background so Discord circular avatar crops look crisp in both dark and light
 * Discord themes.
 */
export async function renderDiscordBotAvatarPng(
  sourceBytes: Buffer,
): Promise<Buffer> {
  return sharp(sourceBytes)
    .rotate()
    .toColourspace("srgb")
    .ensureAlpha()
    .resize(DISCORD_AVATAR_PX, DISCORD_AVATAR_PX, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .flatten({ background: DISCORD_AVATAR_BG })
    .png({ palette: false })
    .toBuffer();
}

export async function uploadDiscordBotAvatar(input: {
  botToken: string;
  png: Buffer;
  fetch: typeof globalThis.fetch;
}): Promise<{ botAvatarUrl: string | null }> {
  const dataUri = `data:image/png;base64,${input.png.toString("base64")}`;
  const response = await input.fetch(`${DISCORD_API_URL}/users/@me`, {
    method: "PATCH",
    signal: AbortSignal.timeout(AVATAR_UPLOAD_TIMEOUT_MS),
    redirect: "error",
    headers: {
      authorization: `Bot ${input.botToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ avatar: dataUri }),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Non-JSON error body is handled below.
  }
  if (!response.ok) {
    const code =
      body && typeof body === "object" && "code" in body
        ? String((body as { code?: unknown }).code ?? "")
        : "";
    const safeCode = /^\d{1,10}$/.test(code) ? `, code ${code}` : "";
    throw new Error(
      `Discord avatar update failed (HTTP ${response.status}${safeCode})`,
    );
  }
  const user =
    body && typeof body === "object"
      ? (body as { id?: unknown; avatar?: unknown })
      : null;
  const botAvatarUrl =
    typeof user?.id === "string" &&
    /^\d{17,20}$/.test(user.id) &&
    typeof user.avatar === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(user.avatar)
      ? `https://cdn.discordapp.com/avatars/${encodeURIComponent(user.id)}/${encodeURIComponent(user.avatar)}.png`
      : null;
  return { botAvatarUrl };
}

export type DiscordAvatarServiceOptions = {
  endpointRecord: (endpointId: string) => Promise<EndpointRecord | null>;
  withCredentialMutationLease: ReturnType<typeof chatCredentialMutationLease>;
  resolveCredentialRefs: (
    endpoint: EndpointRow,
    refs: ToolCredentialSecretRef[],
    database?: DbOrTransaction,
  ) => Promise<Record<string, string>>;
  fetchImpl: typeof fetch;
  storage?: StorageService;
  renderAvatar?: (request: AgentAvatarRequest) => Promise<Buffer>;
  get: (endpointId: string) => Promise<ChatEndpoint>;
};

export function createDiscordAvatarService(
  db: Db,
  options: DiscordAvatarServiceOptions,
) {
  let avatarPool: ReturnType<typeof createAgentAvatarPool> | undefined;
  const renderPresetAvatar = (request: AgentAvatarRequest) =>
    (options.renderAvatar ?? (avatarPool ??= createAgentAvatarPool()).render)(
      request,
    );

  async function resolveAgentSourceAvatar(input: {
    companyId: string;
    agentId: string;
    agentAppearance: unknown;
  }): Promise<Buffer> {
    const fullAppearance = resolveAgentAppearance(
      input.agentAppearance,
      input.agentId,
    );
    if (fullAppearance.customAvatarAssetId && options.storage) {
      const [asset] = await db
        .select({
          objectKey: assets.objectKey,
          byteSize: assets.byteSize,
        })
        .from(assets)
        .where(
          and(
            eq(assets.id, fullAppearance.customAvatarAssetId),
            eq(assets.companyId, input.companyId),
          ),
        )
        .limit(1);
      if (asset && asset.byteSize <= MAX_CUSTOM_AVATAR_OBJECT_BYTES) {
        try {
          const stored = await options.storage.getObject(
            input.companyId,
            asset.objectKey,
          );
          const customBytes = await readStreamBounded(
            stored.stream,
            MAX_CUSTOM_AVATAR_OBJECT_BYTES,
          );
          if (customBytes && customBytes.length > 0) {
            await sharp(customBytes).metadata();
            return customBytes;
          }
        } catch {
          // Fall back cleanly to the agent's Cliptoon preset if the custom asset is unavailable.
        }
      }
    }

    const presetAppearance = { ...fullAppearance };
    delete presetAppearance.customAvatarAssetId;
    return renderPresetAvatar({
      appearance: presetAppearance,
      size: DISCORD_AVATAR_PX,
      scale: 1,
      pose: "rest",
      muted: false,
      background: "transparent",
      view: "front",
    });
  }

  async function loadDiscordEndpointWithAgent(endpointId: string) {
    const [row] = await db
      .select({
        endpoint: chatEndpoints,
        connectionStatus: toolConnections.status,
        agentId: agents.id,
        agentName: agents.name,
        agentAppearance: agents.appearance,
      })
      .from(chatEndpoints)
      .innerJoin(
        toolConnections,
        and(
          eq(toolConnections.id, chatEndpoints.connectionId),
          eq(toolConnections.companyId, chatEndpoints.companyId),
        ),
      )
      .innerJoin(
        agents,
        and(
          eq(agents.id, chatEndpoints.assignedAgentId),
          eq(agents.companyId, chatEndpoints.companyId),
        ),
      )
      .where(eq(chatEndpoints.id, endpointId))
      .limit(1);
    if (
      !row ||
      row.endpoint.status === "archived" ||
      row.connectionStatus === "archived"
    ) {
      throw notFound("Chat endpoint not found");
    }
    if (row.endpoint.provider !== "discord") {
      throw unprocessable(
        "Discord bot avatars are only available for Discord connections",
      );
    }
    return row;
  }

  async function renderDiscordAvatarForEndpoint(
    endpointId: string,
    managementContext?: ConnectionManagementContext,
  ): Promise<{ png: Buffer; filename: string }> {
    await managementContext?.reauthorize();
    const row = await loadDiscordEndpointWithAgent(endpointId);
    const sourceBytes = await resolveAgentSourceAvatar({
      companyId: row.endpoint.companyId,
      agentId: row.agentId,
      agentAppearance: row.agentAppearance,
    });
    const png = await renderDiscordBotAvatarPng(sourceBytes);
    return {
      png,
      filename: avatarFilenameSlug(row.agentName),
    };
  }

  async function syncDiscordBotAvatarBestEffort(
    endpoint: EndpointRow,
    botToken: string,
    credentialLease: CredentialMutationLeaseGuard,
  ): Promise<void> {
    try {
      const [agent] = await db
        .select({
          id: agents.id,
          appearance: agents.appearance,
        })
        .from(agents)
        .where(
          and(
            eq(agents.id, endpoint.assignedAgentId),
            eq(agents.companyId, endpoint.companyId),
          ),
        )
        .limit(1);
      if (!agent) return;
      const sourceBytes = await resolveAgentSourceAvatar({
        companyId: endpoint.companyId,
        agentId: agent.id,
        agentAppearance: agent.appearance,
      });
      const png = await renderDiscordBotAvatarPng(sourceBytes);
      await credentialLease.assertOwned(db);
      const uploaded = await uploadDiscordBotAvatar({
        botToken,
        png,
        fetch: options.fetchImpl,
      });
      const syncedAt = new Date().toISOString();
      await db.transaction(async (tx) => {
        await credentialLease.assertOwned(tx);
        const [current] = await tx
          .select({ setup: chatEndpoints.setup })
          .from(chatEndpoints)
          .where(eq(chatEndpoints.id, endpoint.id))
          .for("update");
        if (!current) return;
        await tx
          .update(chatEndpoints)
          .set({
            ...(uploaded.botAvatarUrl
              ? { botAvatarUrl: uploaded.botAvatarUrl }
              : {}),
            setup: {
              ...current.setup,
              avatarSyncedAt: syncedAt,
            },
            updatedAt: new Date(),
          })
          .where(eq(chatEndpoints.id, endpoint.id));
        await credentialLease.assertOwned(tx);
      });
    } catch (error) {
      logger.warn(
        {
          endpointId: endpoint.id,
          err: error instanceof Error ? error.message : String(error),
        },
        "Non-blocking Discord bot avatar sync skipped or failed",
      );
    }
  }

  async function syncDiscordBotAvatar(
    endpointId: string,
    actorUserId?: string | null,
    managementContext?: ConnectionManagementContext,
  ): Promise<ChatEndpoint> {
    await managementContext?.reauthorize();
    const initial = await options.endpointRecord(endpointId);
    if (!initial) throw notFound("Chat endpoint not found");
    if (initial.endpoint.provider !== "discord") {
      throw unprocessable(
        "Discord bot avatar sync is only available for Discord connections",
      );
    }
    if (!initial.endpoint.botExternalId || !initial.endpoint.providerAccountId) {
      throw conflict(
        "Verify your Discord bot credentials before syncing the bot avatar",
        { code: "chat_discord_credentials_required" },
      );
    }

    await options.withCredentialMutationLease(
      initial.endpoint,
      async (credentialLease) => {
        await managementContext?.reauthorize();
        const record = await options.endpointRecord(endpointId);
        if (!record) throw notFound("Chat endpoint not found");
        const credentials = await options.resolveCredentialRefs(
          record.endpoint,
          record.credentialSecretRefs,
        );
        if (!credentials.botToken) {
          throw conflict(
            "Verify your Discord bot credentials before syncing the bot avatar",
            { code: "chat_discord_credentials_required" },
          );
        }
        const row = await loadDiscordEndpointWithAgent(endpointId);
        const sourceBytes = await resolveAgentSourceAvatar({
          companyId: row.endpoint.companyId,
          agentId: row.agentId,
          agentAppearance: row.agentAppearance,
        });
        const png = await renderDiscordBotAvatarPng(sourceBytes);
        await managementContext?.reauthorize();
        await credentialLease.assertOwned(db);
        let uploaded: { botAvatarUrl: string | null };
        try {
          uploaded = await uploadDiscordBotAvatar({
            botToken: credentials.botToken,
            png,
            fetch: options.fetchImpl,
          });
        } catch (error) {
          throw unprocessable(
            error instanceof Error
              ? error.message
              : "Discord rejected the bot avatar update. Try again shortly.",
            { code: "chat_discord_avatar_sync_failed" },
          );
        }

        const syncedAt = new Date().toISOString();
        await managementContext?.reauthorize();
        await db.transaction(async (tx) => {
          await credentialLease.assertOwned(tx);
          const [current] = await tx
            .select({ setup: chatEndpoints.setup })
            .from(chatEndpoints)
            .where(eq(chatEndpoints.id, endpointId))
            .for("update");
          if (!current) throw notFound("Chat endpoint not found");
          await tx
            .update(chatEndpoints)
            .set({
              ...(uploaded.botAvatarUrl
                ? { botAvatarUrl: uploaded.botAvatarUrl }
                : {}),
              setup: {
                ...current.setup,
                avatarSyncedAt: syncedAt,
              },
              updatedAt: new Date(),
            })
            .where(eq(chatEndpoints.id, endpointId));
          await logActivity(tx as unknown as Db, {
            companyId: record.endpoint.companyId,
            ...(managementContext?.audit ?? {
              actorType: "user" as const,
              actorId: actorUserId ?? "board",
            }),
            action: "chat_endpoint.avatar_synced",
            entityType: "tool_connection",
            entityId: record.endpoint.connectionId,
            details: { endpointId, provider: "discord", avatarSyncedAt: syncedAt },
          });
          await credentialLease.assertOwned(tx);
        });
      },
    );

    return options.get(endpointId);
  }

  return {
    renderDiscordAvatarForEndpoint,
    syncDiscordBotAvatarBestEffort,
    syncDiscordBotAvatar,
    async close() {
      await avatarPool?.close();
    },
  };
}

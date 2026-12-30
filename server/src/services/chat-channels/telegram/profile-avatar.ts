import { eq } from "drizzle-orm";
import { agents, chatEndpoints, type Db } from "@paperclipai/db";
import { resolveAgentAppearance } from "@paperclipai/shared";
import { unprocessable } from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import { createAgentAvatarPool } from "../../agent-avatar-pool.js";
import type { AgentAvatarRequest } from "../../agent-avatars.js";
import type { CredentialMutationLeaseGuard } from "../../chat-credential-mutation-lease.js";
import type { EndpointRow, InternalSetupState } from "../runtime-types.js";

let sharedAvatarPool: ReturnType<typeof createAgentAvatarPool> | undefined;

export type TelegramProfileAvatarRenderer = (
  request: AgentAvatarRequest,
) => Promise<Buffer>;

export interface SyncTelegramBotAvatarInput {
  db: Db;
  endpoint: Pick<EndpointRow, "id" | "companyId" | "assignedAgentId">;
  botToken: string;
  fetchImpl: typeof globalThis.fetch;
  timeoutMs: number;
  credentialLease: CredentialMutationLeaseGuard;
  renderAvatar?: TelegramProfileAvatarRenderer;
}

export async function renderTelegramBotAvatarPng(
  db: Db,
  endpoint: Pick<EndpointRow, "assignedAgentId">,
  renderAvatar?: TelegramProfileAvatarRenderer,
): Promise<Buffer> {
  const [agent] = await db
    .select({ appearance: agents.appearance })
    .from(agents)
    .where(eq(agents.id, endpoint.assignedAgentId));
  const appearance = {
    ...resolveAgentAppearance(agent?.appearance ?? null, endpoint.assignedAgentId),
  };
  if (appearance.customAvatarAssetId) {
    throw unprocessable(
      "This agent uses a custom uploaded avatar. Download it and upload it via @BotFather /setuserpic instead.",
    );
  }
  const render =
    renderAvatar ??
    ((request: AgentAvatarRequest) =>
      (sharedAvatarPool ??= createAgentAvatarPool()).render(request));
  return render({
    appearance,
    size: 512,
    scale: 1,
    pose: "rest",
    muted: false,
    background: "paperclip-dark",
  });
}

/**
 * Uploads the assigned agent's 512x512 opaque PNG to Telegram via
 * `setMyProfilePhoto` and records `avatarSyncedAt` on the endpoint setup state.
 */
export async function syncTelegramBotAvatar(
  input: SyncTelegramBotAvatarInput,
): Promise<{ avatarSyncedAt: string }> {
  const {
    db,
    endpoint,
    botToken,
    fetchImpl,
    timeoutMs,
    credentialLease,
    renderAvatar,
  } = input;

  await credentialLease.assertOwned();
  const png = await renderTelegramBotAvatarPng(db, endpoint, renderAvatar);
  await credentialLease.assertOwned();

  const upload = new FormData();
  upload.set(
    "photo",
    JSON.stringify({ type: "static", photo: "attach://avatar" }),
  );
  upload.set(
    "avatar",
    new Blob([new Uint8Array(png)], { type: "image/png" }),
    "avatar.png",
  );

  const response = await fetchImpl(
    `https://api.telegram.org/bot${encodeURIComponent(botToken)}/setMyProfilePhoto`,
    {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      body: upload,
    },
  );
  const result = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    error_code?: number;
  };
  if (!response.ok || result.ok !== true) {
    throw unprocessable(
      "Telegram could not update the bot profile photo. You can download the PNG and upload it with @BotFather instead.",
    );
  }

  const syncedAt = new Date();
  const avatarSyncedAt = syncedAt.toISOString();
  await db.transaction(async (tx) => {
    await credentialLease.assertOwned(tx);
    const current = await tx
      .select({ setup: chatEndpoints.setup })
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, endpoint.id))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!current) return;
    await tx
      .update(chatEndpoints)
      .set({
        setup: {
          ...current.setup,
          avatarSyncedAt,
        } as InternalSetupState,
        updatedAt: syncedAt,
      })
      .where(eq(chatEndpoints.id, endpoint.id));
    await credentialLease.assertOwned(tx);
  });

  return { avatarSyncedAt };
}

/**
 * Best-effort wrapper used during initial Telegram setup. Never fails
 * `configure` if `setMyProfilePhoto` is unavailable or rate-limited.
 */
export async function trySyncTelegramBotAvatar(
  input: SyncTelegramBotAvatarInput,
): Promise<{ avatarSyncedAt: string } | null> {
  try {
    return await syncTelegramBotAvatar(input);
  } catch {
    logger.warn(
      { endpointId: input.endpoint.id },
      "Telegram bot avatar upload did not succeed; manual BotFather upload remains available",
    );
    return null;
  }
}

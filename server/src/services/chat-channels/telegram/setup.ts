import { createHash } from "node:crypto";
import { createTelegramMaintenance } from "./maintenance.js";
import { trySyncTelegramBotAvatar } from "./profile-avatar.js";
import { TELEGRAM_ALLOWED_UPDATES, TELEGRAM_POLLING_OFFSET_KEY } from "./polling.js";
import { createPaperclipChatSdkState } from "../../chat-sdk-state.js";
import { createChatSdkStatePersistence } from "../sdk-state.js";
import type { EndpointRow, InternalSetupState, RuntimeContext } from "../runtime-types.js";

import { type CredentialMutationLeaseGuard } from "../../chat-credential-mutation-lease.js";

import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatEndpoints } from "@paperclipai/db";

import type {
  ConfigureChatEndpointInput,
} from "@paperclipai/shared";

import {
  unprocessable,
} from "../../../errors.js";

import type { EndpointRecord } from "../runtime-types.js";

export function isLocalLoopbackOrigin(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host === "0.0.0.0"
    );
  } catch {
    return false;
  }
}

export function resolveTelegramTransportMode(
  webhookPublicBaseUrl: string | null,
  isSupportedWebhookBaseUrl: (baseUrl: string | null) => boolean,
  hasExplicitWebhookPublicBaseUrl = true,
): "webhook" | "long_polling" | "unsupported_webhook_url" {
  if (!webhookPublicBaseUrl || isLocalLoopbackOrigin(webhookPublicBaseUrl)) {
    return "long_polling";
  }
  if (isSupportedWebhookBaseUrl(webhookPublicBaseUrl)) {
    return "webhook";
  }
  return hasExplicitWebhookPublicBaseUrl
    ? "unsupported_webhook_url"
    : "long_polling";
}

type TelegramSetupOptions = {
  fetchImpl: typeof globalThis.fetch;
  getWebhookPublicBaseUrl: () => string | null;
  PROVIDER_CREDENTIAL_CHECK_TIMEOUT_MS: number;
  runtimeContextForRecord: (record: EndpointRecord) => RuntimeContext;
  recordTelegramStopSubscription: ReturnType<typeof createTelegramMaintenance>["recordTelegramStopSubscription"];
  stageTelegramMaintenance: ReturnType<typeof createTelegramMaintenance>["stageTelegramMaintenance"];
  processTelegramMaintenance: ReturnType<typeof createTelegramMaintenance>["processTelegramMaintenance"];
};
export function createTelegramSetup(db: Db, options: TelegramSetupOptions) {
  const { fetchImpl, getWebhookPublicBaseUrl, PROVIDER_CREDENTIAL_CHECK_TIMEOUT_MS, runtimeContextForRecord, recordTelegramStopSubscription, stageTelegramMaintenance, processTelegramMaintenance } = options;

  async function recordTelegramTransportVerified(
    endpoint: EndpointRow,
    transport: "webhook" | "long_polling",
    credentialLease: CredentialMutationLeaseGuard,
    webhookSecretSha256?: string | null,
  ) {
    const verifiedAt = new Date();
    await db.transaction(async (tx) => {
      await credentialLease.assertOwned(tx);
      const current = await tx
        .select({ setup: chatEndpoints.setup })
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, endpoint.id))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (!current) return;
      const nextSetup: InternalSetupState = {
        ...current.setup,
        webhookVerifiedAt: verifiedAt.toISOString(),
        telegramTransport: transport,
      };
      if (transport === "webhook" && webhookSecretSha256) {
        nextSetup.webhookSecretSha256 = webhookSecretSha256;
      } else {
        delete nextSetup.webhookSecretSha256;
      }
      await tx
        .update(chatEndpoints)
        .set({
          setup: nextSetup,
          updatedAt: verifiedAt,
        })
        .where(eq(chatEndpoints.id, endpoint.id));
      await credentialLease.assertOwned(tx);
    });
  }

  async function registerTelegramWebhook(endpoint: EndpointRow, input: ConfigureChatEndpointInput, credentials: Record<string, string>, credentialLease: CredentialMutationLeaseGuard, next: EndpointRecord) {
        const webhookUrl = `${getWebhookPublicBaseUrl()}/api/chat-webhooks/${endpoint.publicId}/telegram`;
        const infoResponse = await fetchImpl(
          `https://api.telegram.org/bot${encodeURIComponent(credentials.botToken)}/getWebhookInfo`,
          { signal: AbortSignal.timeout(PROVIDER_CREDENTIAL_CHECK_TIMEOUT_MS) },
        );
        const infoResult = (await infoResponse.json()) as {
          ok?: boolean;
          description?: string;
          result?: { url?: string };
        };
        if (!infoResponse.ok || !infoResult.ok) {
          throw unprocessable(
            `Telegram could not inspect the existing webhook: ${infoResult.description ?? infoResponse.status}`,
          );
        }
        await credentialLease.assertOwned();
        const response = await fetchImpl(
          `https://api.telegram.org/bot${encodeURIComponent(credentials.botToken)}/setWebhook`,
          {
            method: "POST",
            signal: AbortSignal.timeout(PROVIDER_CREDENTIAL_CHECK_TIMEOUT_MS),
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              url: webhookUrl,
              secret_token: credentials.webhookSecret,
              allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
              // A first-time connection may inherit stale updates from a bot
              // that was used before Paperclip owned it. Reconnect is
              // different: Telegram may be holding legitimate updates while
              // the old callback URL is unavailable. Preserve that backlog
              // even when an operator is rotating the public origin.
              drop_pending_updates: input.action === "configure",
            }),
          },
        );
        const result = (await response.json()) as {
          ok?: boolean;
          description?: string;
          result?: unknown;
        };
        if (!response.ok || !result.ok)
          throw unprocessable(
            `Telegram could not register the webhook: ${result.description ?? response.status}`,
          );
        await credentialLease.assertOwned();
        if (result.ok === true && result.result === true) {
          // Telegram's successful boolean receipt acknowledges the exact URL,
          // secret and allowed_updates request above. GET alone cannot prove
          // secret_token, which Telegram deliberately does not return.
          await recordTelegramStopSubscription(
            next.endpoint,
            runtimeContextForRecord(next),
            credentialLease,
          );
          const webhookSecretSha256 =
            typeof credentials.webhookSecret === "string" && credentials.webhookSecret.length > 0
              ? createHash("sha256").update(credentials.webhookSecret).digest("hex")
              : null;
          await recordTelegramTransportVerified(
            next.endpoint,
            "webhook",
            credentialLease,
            webhookSecretSha256,
          );
        }
        // Command discovery is optional for ingress, but its provider mutation
        // is still a durable, auditable action. A transient or rate-limited
        // failure is retried by the maintenance worker without blocking the
        // otherwise-valid webhook connection.
        const commandAction = await stageTelegramMaintenance(
          endpoint,
          "register_commands",
        );
        if (commandAction)
          await processTelegramMaintenance(
            commandAction.id,
            false,
            credentialLease,
          );
        if (input.action === "configure") {
          await trySyncTelegramBotAvatar({
            db,
            endpoint: next.endpoint,
            botToken: credentials.botToken,
            fetchImpl,
            timeoutMs: PROVIDER_CREDENTIAL_CHECK_TIMEOUT_MS,
            credentialLease,
          });
        }
      }

  async function configureTelegramPolling(
    endpoint: EndpointRow,
    input: ConfigureChatEndpointInput,
    credentials: Record<string, string>,
    credentialLease: CredentialMutationLeaseGuard,
    next: EndpointRecord,
  ) {
    await credentialLease.assertOwned();
    const response = await fetchImpl(
      `https://api.telegram.org/bot${encodeURIComponent(credentials.botToken)}/deleteWebhook`,
      {
        method: "POST",
        signal: AbortSignal.timeout(PROVIDER_CREDENTIAL_CHECK_TIMEOUT_MS),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          drop_pending_updates: input.action === "configure",
        }),
      },
    );
    const result = (await response.json()) as {
      ok?: boolean;
      description?: string;
      result?: unknown;
    };
    if (!response.ok || !result.ok) {
      throw unprocessable(
        `Telegram could not prepare long-polling mode: ${result.description ?? response.status}`,
      );
    }
    await credentialLease.assertOwned();
    await recordTelegramTransportVerified(
      next.endpoint,
      "long_polling",
      credentialLease,
    );
    const commandAction = await stageTelegramMaintenance(
      endpoint,
      "register_commands",
    );
    if (commandAction) {
      await processTelegramMaintenance(
        commandAction.id,
        false,
        credentialLease,
      );
    }
    if (input.action === "configure") {
      await trySyncTelegramBotAvatar({
        db,
        endpoint: next.endpoint,
        botToken: credentials.botToken,
        fetchImpl,
        timeoutMs: PROVIDER_CREDENTIAL_CHECK_TIMEOUT_MS,
        credentialLease,
      });
    }
  }

  async function dropTelegramPendingUpdatesOnResume(
    endpoint: EndpointRow,
    credentials: Record<string, string>,
    credentialLease: CredentialMutationLeaseGuard,
  ) {
    if (
      endpoint.provider !== "telegram" ||
      endpoint.setup.telegramTransport !== "long_polling" ||
      !credentials.botToken
    ) {
      return;
    }
    await credentialLease.assertOwned();
    const response = await fetchImpl(
      `https://api.telegram.org/bot${encodeURIComponent(credentials.botToken)}/deleteWebhook`,
      {
        method: "POST",
        signal: AbortSignal.timeout(PROVIDER_CREDENTIAL_CHECK_TIMEOUT_MS),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ drop_pending_updates: true }),
      },
    );
    const result = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
    };
    if (!response.ok || !result.ok) {
      throw unprocessable(
        `Telegram could not drop pending updates before resuming: ${result.description ?? response.status}`,
      );
    }
    const state = createPaperclipChatSdkState({
      companyId: endpoint.companyId,
      endpointId: endpoint.id,
      persistence: createChatSdkStatePersistence(db),
    });
    await state.connect();
    await state.delete(TELEGRAM_POLLING_OFFSET_KEY).catch(() => undefined);
  }

  return {
    registerTelegramWebhook,
    configureTelegramPolling,
    dropTelegramPendingUpdatesOnResume,
  };
}

const TELEGRAM_WEBHOOK_PORTS = new Set(["", "80", "88", "443", "8443"]);

export function isSupportedTelegramWebhookBaseUrl(value: string | null): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && TELEGRAM_WEBHOOK_PORTS.has(url.port);
  } catch {
    return false;
  }
}

import { createHash } from "node:crypto";
import type { ActionEvent } from "chat";
import type { ChatSdkCallbackEvent } from "../../chat-sdk-runtime.js";
import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";

const TELEGRAM_CALLBACK_IN_FLIGHT_LEASE_MS = 30_000;
const TELEGRAM_CALLBACK_DEDUPE_TTL_MS = 24 * 60 * 60 * 1_000;
const TELEGRAM_CALLBACK_CLAIM_ATTEMPTS = 4;
const TELEGRAM_CUSTOM_PROMPT_MAX_CHARS = 500;

export function isTelegramMessageNotModifiedError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return text.toLowerCase().includes("message is not modified");
}

export function telegramCallbackQueryId(
  event: ChatSdkCallbackEvent<ActionEvent>,
): string | null {
  const raw = event.event.raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const id = (raw as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}

export function clampTelegramPromptExcerpt(prompt: string): string {
  const points = Array.from(prompt.trim());
  if (points.length <= TELEGRAM_CUSTOM_PROMPT_MAX_CHARS) {
    return points.join("");
  }
  return `${points.slice(0, TELEGRAM_CUSTOM_PROMPT_MAX_CHARS - 1).join("").trimEnd()}…`;
}

export function callbackDedupeKey(callbackId: string): string {
  const digest = createHash("sha256")
    .update(`telegram-callback-control:${callbackId}`)
    .digest("hex");
  return `telegram-cb:${digest}`;
}

export type TelegramCallbackClaim =
  | {
      claimed: false;
    }
  | {
      claimed: true;
      complete: () => Promise<void>;
      release: () => Promise<void>;
    };

/**
 * Lease-based callback deduplication for Telegram `callback_query.id`.
 *
 * Claims a short in-flight lease while the callback executes. On durable
 * success, promotes the record to `completed` (24h TTL) so webhook/polling
 * retries never double-toggle or double-post. On failure before durable work
 * finishes, releases the lease so Telegram's retry can complete the tap.
 */
export function createTelegramCallbackDedupe(
  persistence: ChatSdkStatePersistence,
) {
  async function claimCallback(input: {
    companyId: string;
    endpointId: string;
    callbackId: string | null;
    control: unknown;
    publicationId: string;
  }): Promise<TelegramCallbackClaim> {
    if (!input.callbackId) {
      return {
        claimed: true,
        complete: async () => undefined,
        release: async () => undefined,
      };
    }

    const key = callbackDedupeKey(input.callbackId);
    const scope = { companyId: input.companyId, endpointId: input.endpointId };
    let claimedVersion: number | null = null;

    for (let attempt = 0; attempt < TELEGRAM_CALLBACK_CLAIM_ATTEMPTS; attempt += 1) {
      const now = Date.now();
      const processingValue = {
        status: "processing" as const,
        control: input.control,
        publicationId: input.publicationId,
        startedAt: now,
      };
      const leaseExpiresAt = new Date(now + TELEGRAM_CALLBACK_IN_FLIGHT_LEASE_MS);
      const inserted = await persistence.compareAndSet({
        ...scope,
        key,
        expectedVersion: null,
        value: processingValue,
        expiresAt: leaseExpiresAt,
      });
      if (inserted) {
        claimedVersion = 1;
        break;
      }

      const existing = await persistence.read(scope, key);
      if (!existing) {
        continue;
      }
      const expired =
        existing.expiresAt !== null && existing.expiresAt.getTime() <= now;
      const existingStatus =
        existing.value &&
        typeof existing.value === "object" &&
        !Array.isArray(existing.value)
          ? (existing.value as { status?: unknown }).status
          : undefined;

      if (!expired && existingStatus === "completed") {
        return { claimed: false };
      }
      if (!expired && existingStatus === "processing") {
        return { claimed: false };
      }

      const reclaimed = await persistence.compareAndSet({
        ...scope,
        key,
        expectedVersion: existing.version,
        value: processingValue,
        expiresAt: leaseExpiresAt,
      });
      if (reclaimed) {
        claimedVersion = existing.version + 1;
        break;
      }
    }

    if (claimedVersion === null) {
      return { claimed: false };
    }

    const activeVersion = claimedVersion;
    let settled = false;
    return {
      claimed: true,
      complete: async () => {
        if (settled) return;
        settled = true;
        await persistence
          .compareAndSet({
            ...scope,
            key,
            expectedVersion: activeVersion,
            value: {
              status: "completed" as const,
              control: input.control,
              publicationId: input.publicationId,
            },
            expiresAt: new Date(Date.now() + TELEGRAM_CALLBACK_DEDUPE_TTL_MS),
          })
          .catch(() => undefined);
      },
      release: async () => {
        if (settled) return;
        settled = true;
        await persistence
          .deleteIfVersion({
            ...scope,
            key,
            expectedVersion: activeVersion,
          })
          .catch(() => undefined);
      },
    };
  }

  return { claimCallback };
}

import { eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatEndpoints, toolConnections } from "@paperclipai/db";
import { logger } from "../../../middleware/logger.js";
import { redactSensitiveText } from "../../../redaction.js";
import {
  createPaperclipChatSdkState,
  type ChatSdkStatePersistence,
  type PaperclipChatSdkStateAdapter,
} from "../../chat-sdk-state.js";
import {
  parseChatProviderLifecycle,
  type ChatProviderLifecycleEffect,
} from "../../chat-provider-lifecycle.js";
import { notifyChatConnectionHealth } from "../connection-health-notifications.js";
import { notifyChatEndpointConfiguration } from "../configuration-work-notifications.js";
import { notifyChatReceiver } from "../runtime/receiver-work-notifications.js";
import type {
  DbTransaction,
  EndpointRow,
  RuntimeContext,
} from "../runtime-types.js";
import { telegramLifecycleEventFromPayload } from "./messages.js";

export const TELEGRAM_ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "callback_query",
  "stopped_message_generation",
  "message_reaction",
  "my_chat_member",
] as const;

export const TELEGRAM_POLLING_OFFSET_KEY = "telegram:polling-offset";
const TELEGRAM_POLLING_LONG_POLL_TIMEOUT_SECONDS = 25;
const TELEGRAM_POLLING_REQUEST_TIMEOUT_MS = 35_000;
const TELEGRAM_POLLING_MAX_BACKOFF_MS = 30_000;
const TELEGRAM_POLLING_INITIAL_BACKOFF_MS = 1_000;
const TELEGRAM_POLLING_MAX_UPDATE_RETRIES = 5;

export interface TelegramPolledUpdate {
  update_id: number;
  [key: string]: unknown;
}

function telegramPolledMediaGroupKey(update: TelegramPolledUpdate): string | null {
  const message = update.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const record = message as {
    media_group_id?: unknown;
    chat?: { id?: unknown };
  };
  if (
    typeof record.media_group_id !== "string" ||
    record.media_group_id.length === 0
  ) {
    return null;
  }
  const chatId = record.chat?.id;
  const normalizedChatId =
    typeof chatId === "number" || typeof chatId === "string" ? String(chatId) : null;
  return normalizedChatId ? `${normalizedChatId}:${record.media_group_id}` : null;
}

export interface TelegramPollingLoopOptions {
  apiBaseUrl?: string;
  botToken: string;
  companyId: string;
  endpointId: string;
  persistence: ChatSdkStatePersistence;
  fetchImpl?: typeof globalThis.fetch;
  pollTimeoutSeconds?: number;
  assertOwned: () => Promise<boolean>;
  onUpdate: (update: TelegramPolledUpdate) => Promise<boolean>;
  onFatalError?: (status: number, description: string) => void | Promise<void>;
}

function isPositiveSafeUpdateId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

/**
 * Lease-guarded Telegram getUpdates long-polling loop for local dev and NAT
 * self-hosted deployments where no public HTTPS webhook URL is configured.
 *
 * Offset advancement is strictly post-admission: each update_id + 1 is written
 * to durable chat_sdk_state only after Paperclip's webhook ingress pipeline
 * returns 2xx for that update. Pausing, removing, or losing the single-owner
 * lease aborts any in-flight poll immediately.
 */
export class TelegramPollingLoop {
  private readonly apiBaseUrl: string;
  private readonly botToken: string;
  private readonly endpointId: string;
  private readonly stateAdapter: PaperclipChatSdkStateAdapter;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly pollTimeoutSeconds: number;
  private readonly assertOwned: () => Promise<boolean>;
  private readonly onUpdate: (update: TelegramPolledUpdate) => Promise<boolean>;
  private readonly onFatalError?: (
    status: number,
    description: string,
  ) => void | Promise<void>;
  private abortController: AbortController | null = null;
  private task: Promise<void> | null = null;
  private stateConnected = false;

  constructor(options: TelegramPollingLoopOptions) {
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telegram.org").replace(
      /\/+$/,
      "",
    );
    this.botToken = options.botToken;
    this.endpointId = options.endpointId;
    this.stateAdapter = createPaperclipChatSdkState({
      companyId: options.companyId,
      endpointId: options.endpointId,
      persistence: options.persistence,
    });
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.pollTimeoutSeconds =
      options.pollTimeoutSeconds ?? TELEGRAM_POLLING_LONG_POLL_TIMEOUT_SECONDS;
    this.assertOwned = options.assertOwned;
    this.onUpdate = options.onUpdate;
    this.onFatalError = options.onFatalError;
  }

  start(): void {
    if (this.task) return;
    const abort = new AbortController();
    this.abortController = abort;
    this.task = this.run(abort.signal).finally(() => {
      if (this.abortController === abort) {
        this.abortController = null;
      }
      this.task = null;
    });
  }

  async stop(): Promise<void> {
    this.abortController?.abort();
    const pending = this.task;
    if (pending) {
      await pending.catch(() => undefined);
    }
  }

  private async ensureStateConnected(): Promise<void> {
    if (this.stateConnected) return;
    await this.stateAdapter.connect();
    this.stateConnected = true;
  }

  private async loadOffset(): Promise<number | undefined> {
    await this.ensureStateConnected();
    const saved = await this.stateAdapter.get<number>(
      TELEGRAM_POLLING_OFFSET_KEY,
    );
    return isPositiveSafeUpdateId(saved) ? saved : undefined;
  }

  private async saveOffset(nextOffset: number): Promise<void> {
    await this.ensureStateConnected();
    await this.stateAdapter.set(TELEGRAM_POLLING_OFFSET_KEY, nextOffset);
  }

  private async waitBackoff(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || ms <= 0) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  private async run(signal: AbortSignal): Promise<void> {
    let offset = await this.loadOffset().catch(() => undefined);
    let failureStreak = 0;
    let lastFailedUpdateId: number | null = null;
    let sameUpdateFailureCount = 0;

    while (!signal.aborted) {
      try {
        const owned = await this.assertOwned();
        if (!owned || signal.aborted) return;

        const requestTimeoutMs = Math.max(
          TELEGRAM_POLLING_REQUEST_TIMEOUT_MS,
          (this.pollTimeoutSeconds + 10) * 1_000,
        );
        const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
        const combinedSignal = AbortSignal.any([signal, timeoutSignal]);

        const response = await this.fetchImpl(
          `${this.apiBaseUrl}/bot${encodeURIComponent(this.botToken)}/getUpdates`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...(offset !== undefined ? { offset } : {}),
              timeout: this.pollTimeoutSeconds,
              allowed_updates: TELEGRAM_ALLOWED_UPDATES,
            }),
            signal: combinedSignal,
          },
        );
        if (signal.aborted) return;

        const body = (await response.json().catch(() => ({}))) as {
          ok?: boolean;
          description?: string;
          parameters?: { retry_after?: number };
          result?: unknown;
        };

        if (!response.ok || !body.ok) {
          if (response.status === 401 || response.status === 404) {
            await this.onFatalError?.(
              response.status,
              body.description ?? `Telegram getUpdates failed (${response.status})`,
            );
            return;
          }
          failureStreak = Math.min(failureStreak + 1, 8);
          logger.warn(
            {
              endpointId: this.endpointId,
              status: response.status,
              failureStreak,
              description: redactSensitiveText(
                body.description ?? `HTTP ${response.status}`,
              ),
            },
            response.status === 409
              ? "Telegram long-polling conflict (409): another poller or webhook is active"
              : "Telegram long-polling getUpdates returned an error",
          );
          const retryAfterMs =
            typeof body.parameters?.retry_after === "number" &&
            Number.isFinite(body.parameters.retry_after) &&
            body.parameters.retry_after > 0
              ? body.parameters.retry_after * 1_000
              : Math.min(
                  TELEGRAM_POLLING_MAX_BACKOFF_MS,
                  TELEGRAM_POLLING_INITIAL_BACKOFF_MS * 2 ** (failureStreak - 1),
                );
          await this.waitBackoff(retryAfterMs, signal);
          continue;
        }

        failureStreak = 0;
        const rawUpdates = Array.isArray(body.result) ? body.result : [];
        const validUpdates: TelegramPolledUpdate[] = [];
        for (const candidate of rawUpdates) {
          if (
            candidate &&
            typeof candidate === "object" &&
            !Array.isArray(candidate) &&
            isPositiveSafeUpdateId((candidate as { update_id?: unknown }).update_id)
          ) {
            validUpdates.push(candidate as TelegramPolledUpdate);
          }
        }
        let batchFailed = false;
        let idx = 0;
        while (idx < validUpdates.length) {
          if (signal.aborted) return;
          const first = validUpdates[idx]!;
          const groupKey = telegramPolledMediaGroupKey(first);
          const groupBatch: TelegramPolledUpdate[] = [first];
          idx += 1;
          if (groupKey) {
            while (
              idx < validUpdates.length &&
              telegramPolledMediaGroupKey(validUpdates[idx]!) === groupKey
            ) {
              groupBatch.push(validUpdates[idx]!);
              idx += 1;
            }
          }
          const stillOwnedBefore = await this.assertOwned();
          if (!stillOwnedBefore || signal.aborted) return;

          // Dispatch same-album updates concurrently so the Telegram adapter
          // coalesces the media group instead of timing out each item alone.
          // Let thrown transient errors propagate to the outer backoff handler
          // without counting toward permanent poison-update skipping.
          const outcomes =
            groupBatch.length === 1
              ? [await this.onUpdate(groupBatch[0]!)]
              : await Promise.all(
                  groupBatch.map((item) => this.onUpdate(item)),
                );
          const stillOwnedAfter = await this.assertOwned();
          if (!stillOwnedAfter || signal.aborted) return;

          const allAccepted = outcomes.every(Boolean);
          const batchMaxUpdateId = Math.max(
            ...groupBatch.map((item) => item.update_id),
          );
          if (!allAccepted) {
            if (lastFailedUpdateId === batchMaxUpdateId) {
              sameUpdateFailureCount += 1;
            } else {
              lastFailedUpdateId = batchMaxUpdateId;
              sameUpdateFailureCount = 1;
            }
            if (sameUpdateFailureCount >= TELEGRAM_POLLING_MAX_UPDATE_RETRIES) {
              logger.error(
                {
                  endpointId: this.endpointId,
                  updateId: batchMaxUpdateId,
                  retries: sameUpdateFailureCount,
                },
                "Skipping permanently failing Telegram polled update after repeated rejections",
              );
              const nextOffset = batchMaxUpdateId + 1;
              offset = nextOffset;
              await this.saveOffset(nextOffset);
              lastFailedUpdateId = null;
              sameUpdateFailureCount = 0;
              continue;
            }
            batchFailed = true;
            break;
          }
          lastFailedUpdateId = null;
          sameUpdateFailureCount = 0;
          const nextOffset = batchMaxUpdateId + 1;
          offset = nextOffset;
          await this.saveOffset(nextOffset);
        }
        if (batchFailed) {
          failureStreak = Math.min(failureStreak + 1, 8);
          await this.waitBackoff(
            Math.min(
              TELEGRAM_POLLING_MAX_BACKOFF_MS,
              TELEGRAM_POLLING_INITIAL_BACKOFF_MS * 2 ** (failureStreak - 1),
            ),
            signal,
          );
        }
      } catch (error) {
        if (signal.aborted) return;
        failureStreak = Math.min(failureStreak + 1, 8);
        logger.warn(
          {
            endpointId: this.endpointId,
            failureStreak,
            error: redactSensitiveText(
              error instanceof Error ? error.message : String(error),
            ),
          },
          "Telegram long-polling iteration failed; backing off",
        );
        await this.waitBackoff(
          Math.min(
            TELEGRAM_POLLING_MAX_BACKOFF_MS,
            TELEGRAM_POLLING_INITIAL_BACKOFF_MS * 2 ** (failureStreak - 1),
          ),
          signal,
        );
      }
    }
  }
}

export type TelegramLifecycleDeliveryInput = {
  endpointId: string;
} & NonNullable<ReturnType<typeof telegramLifecycleEventFromPayload>>;

export interface TelegramPolledUpdateHandlerOptions {
  endpoint: EndpointRow;
  webhookSecret: string;
  assertOwned: () => Promise<boolean>;
  getCurrentRuntime: () => {
    handleWebhook: (
      request: Request,
      options?: undefined,
      responseDeadlineAt?: number,
      serviceReceivedAtMs?: number,
    ) => Promise<Response>;
    acceptsProviderScope: (payload: unknown) => boolean;
  } | null;
  applyProviderLifecycleEffects: (
    endpoint: EndpointRow,
    effects: ChatProviderLifecycleEffect[],
  ) => Promise<void>;
  recordLifecycleDelivery: (
    input: TelegramLifecycleDeliveryInput,
  ) => Promise<unknown>;
}

/**
 * Canonical post-acceptance lifecycle and delivery pipeline shared by both
 * HTTPS webhook ingress and long-polling updates so ordering cannot diverge.
 */
export async function processAcceptedTelegramUpdate(input: {
  endpoint: EndpointRow;
  headers: Headers;
  payload: unknown;
  acceptsProviderScope: (payload: unknown) => boolean;
  applyProviderLifecycleEffects: (
    endpoint: EndpointRow,
    effects: ChatProviderLifecycleEffect[],
  ) => Promise<void>;
  recordLifecycleDelivery: (
    input: TelegramLifecycleDeliveryInput,
  ) => Promise<unknown>;
}): Promise<void> {
  if (input.acceptsProviderScope(input.payload)) {
    const effects = parseChatProviderLifecycle({
      provider: "telegram",
      headers: input.headers,
      payload: input.payload,
      botExternalId: input.endpoint.botExternalId,
    });
    await input.applyProviderLifecycleEffects(input.endpoint, effects);
  }
  const lifecycle = telegramLifecycleEventFromPayload(input.payload);
  if (lifecycle) {
    await input.recordLifecycleDelivery({
      endpointId: input.endpoint.id,
      ...lifecycle,
    });
  }
}

/**
 * Feeds a Telegram getUpdates payload through the exact same webhook
 * verification, adapter normalization, and provider-lifecycle pipeline as
 * HTTPS webhook ingress, keeping Telegram protocol details inside `telegram/`.
 */
export function createTelegramPolledUpdateHandler(
  options: TelegramPolledUpdateHandlerOptions,
): (update: TelegramPolledUpdate) => Promise<boolean> {
  return async (update) => {
    const currentRuntime = options.getCurrentRuntime();
    if (!currentRuntime) return false;
    if (!(await options.assertOwned())) return false;
    const request = new Request(
      `https://telegram-polling.local/api/chat-webhooks/${encodeURIComponent(options.endpoint.publicId)}/telegram`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": options.webhookSecret,
        },
        body: JSON.stringify(update),
      },
    );
    const response = await currentRuntime.handleWebhook(
      request,
      undefined,
      undefined,
      Date.now(),
    );
    if (!response.ok) {
      // Treat 5xx / 429 ingress failures as transient errors so the polling
      // loop backs off without counting them toward permanent poison-update
      // skipping; only non-retryable 4xx rejections return false.
      if (response.status >= 500 || response.status === 429) {
        throw new Error(
          `Transient Telegram polled-update ingress error (${response.status})`,
        );
      }
      return false;
    }
    if (!(await options.assertOwned())) return false;
    await processAcceptedTelegramUpdate({
      endpoint: options.endpoint,
      headers: request.headers,
      payload: update,
      acceptsProviderScope: (payload) => currentRuntime.acceptsProviderScope(payload),
      applyProviderLifecycleEffects: options.applyProviderLifecycleEffects,
      recordLifecycleDelivery: options.recordLifecycleDelivery,
    });
    return true;
  };
}

export async function handleTelegramPollingFatalError(
  db: Db,
  input: {
    endpointId: string;
    status: number;
    description: string;
    context: RuntimeContext;
    runtimeCallbackEndpoint: (
      tx: DbTransaction,
      endpointId: string,
      context: RuntimeContext,
      allowedStatuses: Array<EndpointRow["status"]>,
    ) => Promise<EndpointRow | null>;
    invalidateRuntime: (
      endpointId: string,
      expectedContext?: RuntimeContext,
    ) => Promise<boolean>;
  },
): Promise<void> {
  const message =
    input.status === 401
      ? "Telegram rejected the bot token during long-polling. Reconnect this bot with a valid BotFather token."
      : `Telegram long-polling failed (${input.status}): ${input.description}. Reconnect this bot in Settings.`;
  const shouldInvalidate = await db.transaction(async (tx) => {
    const endpoint = await input.runtimeCallbackEndpoint(
      tx,
      input.endpointId,
      input.context,
      ["verifying", "active", "attention"],
    );
    if (!endpoint) return false;
    await notifyChatReceiver(tx, endpoint);
    await notifyChatEndpointConfiguration(tx, endpoint);
    await notifyChatConnectionHealth(tx, endpoint);
    const setupGeneration = (
      endpoint.setup as { runtimeGeneration?: unknown } | null | undefined
    )?.runtimeGeneration;
    const nextGeneration =
      typeof setupGeneration === "number" &&
      Number.isSafeInteger(setupGeneration) &&
      setupGeneration >= 1
        ? setupGeneration + 1
        : input.context.generation + 1;
    const generationPatch = JSON.stringify({
      runtimeGeneration: nextGeneration,
    });
    await tx
      .update(chatEndpoints)
      .set({
        status: "attention",
        healthMessage: message,
        lastError: message,
        setup: sql`${chatEndpoints.setup} || ${generationPatch}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(chatEndpoints.id, endpoint.id));
    await tx
      .update(toolConnections)
      .set({
        status: "disabled",
        enabled: false,
        healthStatus: "failed",
        healthMessage: message,
        lastError: message,
        updatedAt: new Date(),
      })
      .where(eq(toolConnections.id, endpoint.connectionId));
    return true;
  });
  if (!shouldInvalidate) return;
  // Retire outside the polling callback to avoid self-joining stop(), and only
  // invalidate the exact runtime context that reported the fatal failure.
  void input.invalidateRuntime(input.endpointId, input.context).catch(() => undefined);
}

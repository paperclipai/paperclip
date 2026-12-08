import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";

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

export interface TelegramPolledUpdate {
  update_id: number;
  [key: string]: unknown;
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
  onFatalError?: (status: number, description: string) => void;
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
  private readonly companyId: string;
  private readonly endpointId: string;
  private readonly persistence: ChatSdkStatePersistence;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly pollTimeoutSeconds: number;
  private readonly assertOwned: () => Promise<boolean>;
  private readonly onUpdate: (update: TelegramPolledUpdate) => Promise<boolean>;
  private readonly onFatalError?: (status: number, description: string) => void;
  private abortController: AbortController | null = null;
  private task: Promise<void> | null = null;

  constructor(options: TelegramPollingLoopOptions) {
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telegram.org").replace(
      /\/+$/,
      "",
    );
    this.botToken = options.botToken;
    this.companyId = options.companyId;
    this.endpointId = options.endpointId;
    this.persistence = options.persistence;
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

  private async loadOffset(): Promise<number | undefined> {
    const saved = await this.persistence.get(
      this.companyId,
      this.endpointId,
      TELEGRAM_POLLING_OFFSET_KEY,
    );
    return isPositiveSafeUpdateId(saved) ? saved : undefined;
  }

  private async saveOffset(nextOffset: number): Promise<void> {
    await this.persistence.set(
      this.companyId,
      this.endpointId,
      TELEGRAM_POLLING_OFFSET_KEY,
      nextOffset,
    );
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
            this.onFatalError?.(
              response.status,
              body.description ?? `Telegram getUpdates failed (${response.status})`,
            );
            return;
          }
          failureStreak = Math.min(failureStreak + 1, 8);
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
        const updates = Array.isArray(body.result) ? body.result : [];
        let batchFailed = false;
        for (const candidate of updates) {
          if (signal.aborted) return;
          if (
            !candidate ||
            typeof candidate !== "object" ||
            Array.isArray(candidate) ||
            !isPositiveSafeUpdateId((candidate as { update_id?: unknown }).update_id)
          ) {
            continue;
          }
          const update = candidate as TelegramPolledUpdate;
          const stillOwned = await this.assertOwned();
          if (!stillOwned || signal.aborted) return;

          const accepted = await this.onUpdate(update);
          if (!accepted) {
            batchFailed = true;
            break;
          }
          const nextOffset = update.update_id + 1;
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
      } catch {
        if (signal.aborted) return;
        failureStreak = Math.min(failureStreak + 1, 8);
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

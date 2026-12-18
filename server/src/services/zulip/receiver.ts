import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatEndpoints, toolConnections } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { redactSensitiveText } from "../../redaction.js";
import { ZulipApiError, type ZulipClient, type ZulipRawMessage } from "./client.js";

const ZULIP_RECEIVER_INITIAL_BACKOFF_MS = 1_000;
const ZULIP_RECEIVER_MAX_BACKOFF_MS = 30_000;

export interface ZulipReceiverOptions {
  client: ZulipClient;
  endpointId: string;
  botUserId: string;
  assertOwned: () => Promise<boolean>;
  onMessage: (raw: ZulipRawMessage, flags: string[]) => Promise<void>;
  onFatalError?: (status: number, message: string) => void | Promise<void>;
}

/**
 * Lease-guarded Zulip long-polling event queue receiver.
 *
 * Zulip streams events via `POST /api/v1/register` + `GET /api/v1/events`,
 * requiring no inbound HTTPS webhook URL. `lastEventId` advances only after
 * Paperclip's inbound callback resolves for each event.
 */
export class ZulipReceiver {
  private readonly client: ZulipClient;
  private readonly endpointId: string;
  private readonly botUserId: string;
  private readonly assertOwned: () => Promise<boolean>;
  private readonly onMessage: (
    raw: ZulipRawMessage,
    flags: string[],
  ) => Promise<void>;
  private readonly onFatalError?: (
    status: number,
    message: string,
  ) => void | Promise<void>;
  private abortController: AbortController | null = null;
  private task: Promise<void> | null = null;

  constructor(options: ZulipReceiverOptions) {
    this.client = options.client;
    this.endpointId = options.endpointId;
    this.botUserId = options.botUserId;
    this.assertOwned = options.assertOwned;
    this.onMessage = options.onMessage;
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
    let queueId: string | null = null;
    let lastEventId = -1;
    let failureStreak = 0;
    let badQueueStreak = 0;

    while (!signal.aborted) {
      try {
        const owned = await this.assertOwned();
        if (!owned || signal.aborted) return;

        if (!queueId) {
          const registered = await this.client.registerQueue(signal);
          if (signal.aborted) return;
          queueId = registered.queueId;
          lastEventId = registered.lastEventId;
        }

        const events = await this.client.getEvents(queueId, lastEventId, signal);
        if (signal.aborted) return;
        badQueueStreak = 0;

        for (const event of events) {
          if (signal.aborted) return;
          const stillOwned = await this.assertOwned();
          if (!stillOwned || signal.aborted) return;

          if (
            event.type === "message" &&
            event.message &&
            String(event.message.sender_id) !== this.botUserId
          ) {
            try {
              await this.onMessage(event.message, event.flags ?? []);
            } catch (dispatchError) {
              if (signal.aborted) return;
              const ownedAfterError = await this.assertOwned();
              if (!ownedAfterError || signal.aborted) return;
              // Advance past a single unprocessable event after logging it so a
              // poison payload cannot replay indefinitely at 1s intervals.
              logger.warn(
                {
                  endpointId: this.endpointId,
                  eventId: event.id,
                  messageId: event.message.id,
                  error: redactSensitiveText(
                    dispatchError instanceof Error
                      ? dispatchError.message
                      : String(dispatchError),
                  ),
                },
                "Zulip message dispatch failed; advancing event cursor past poison event",
              );
            }
          }
          if (event.id > lastEventId) {
            lastEventId = event.id;
          }
        }
        // Reset backoff only after the entire event batch has been processed.
        failureStreak = 0;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ZulipApiError) {
          if (error.code === "BAD_EVENT_QUEUE_ID") {
            queueId = null;
            badQueueStreak = Math.min(badQueueStreak + 1, 8);
            if (badQueueStreak > 1) {
              const delayMs = Math.min(
                ZULIP_RECEIVER_MAX_BACKOFF_MS,
                ZULIP_RECEIVER_INITIAL_BACKOFF_MS * 2 ** (badQueueStreak - 2),
              );
              logger.warn(
                { endpointId: this.endpointId, badQueueStreak, delayMs },
                "Zulip event queue expired repeatedly; backing off",
              );
              await this.waitBackoff(delayMs, signal);
            }
            continue;
          }
          if (error.status === 401 || error.status === 403) {
            await this.onFatalError?.(
              error.status,
              redactSensitiveText(error.message),
            );
            return;
          }
          failureStreak = Math.min(failureStreak + 1, 8);
          const delayMs = error.retryAfterSeconds
            ? error.retryAfterSeconds * 1_000
            : Math.min(
                ZULIP_RECEIVER_MAX_BACKOFF_MS,
                ZULIP_RECEIVER_INITIAL_BACKOFF_MS * 2 ** (failureStreak - 1),
              );
          logger.warn(
            {
              endpointId: this.endpointId,
              status: error.status,
              code: error.code,
              failureStreak,
            },
            "Zulip event queue poll returned an API error; backing off",
          );
          await this.waitBackoff(delayMs, signal);
          continue;
        }

        failureStreak = Math.min(failureStreak + 1, 8);
        const delayMs = Math.min(
          ZULIP_RECEIVER_MAX_BACKOFF_MS,
          ZULIP_RECEIVER_INITIAL_BACKOFF_MS * 2 ** (failureStreak - 1),
        );
        logger.warn(
          {
            endpointId: this.endpointId,
            failureStreak,
            error: redactSensitiveText(
              error instanceof Error ? error.message : String(error),
            ),
          },
          "Zulip event queue poll failed; backing off",
        );
        await this.waitBackoff(delayMs, signal);
      }
    }
  }
}

export async function handleZulipFatalError<
  TContext extends {
    credentialFingerprint: string;
    generation: number;
  },
>(
  db: Db,
  input: {
    endpointId: string;
    status: number;
    description: string;
    context: TContext;
    runtimeCallbackEndpoint: (
      tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
      endpointId: string,
      context: TContext,
      allowedStatuses: Array<typeof chatEndpoints.$inferSelect.status>,
    ) => Promise<typeof chatEndpoints.$inferSelect | null>;
    notifyChatReceiver: (
      tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
      endpoint: typeof chatEndpoints.$inferSelect,
    ) => Promise<void>;
    invalidateRuntime: (
      endpointId: string,
      expectedContext?: TContext,
    ) => Promise<boolean>;
  },
): Promise<void> {
  const message =
    input.status === 401 || input.status === 403
      ? "Zulip rejected the bot credentials. Reconnect with a valid Zulip bot email and API key."
      : `Zulip event queue failed (${input.status}): ${input.description}. Reconnect this bot in Settings.`;
  const shouldInvalidate = await db.transaction(async (tx) => {
    const endpoint = await input.runtimeCallbackEndpoint(
      tx,
      input.endpointId,
      input.context,
      ["verifying", "active", "attention"],
    );
    if (!endpoint) return false;
    await input.notifyChatReceiver(tx, endpoint);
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
      .where(and(eq(chatEndpoints.id, endpoint.id), eq(chatEndpoints.companyId, endpoint.companyId)));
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
  void input.invalidateRuntime(input.endpointId, input.context).catch(() => undefined);
}

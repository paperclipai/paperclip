import { createHash } from "node:crypto";
import type { SafeChatPublicationPayload } from "@paperclipai/shared";
import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";
import type { ChatEndpointRuntime } from "../../voice/voice-runtime.js";
import { isTelegramMessageNotModifiedError } from "./callback-dedupe.js";
import {
  telegramCardStateKey,
  telegramPublicationCard,
  type TelegramCardState,
} from "./interaction-cards.js";

const TELEGRAM_CARD_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const TELEGRAM_CARD_STATE_CAS_ATTEMPTS = 16;
const TELEGRAM_CARD_RECONCILE_MAX_PASSES = 6;

export function cardStateStorageKey(publicationId: string): string {
  const digest = createHash("sha256")
    .update(telegramCardStateKey(publicationId))
    .digest("hex");
  return `telegram-card:${digest}`;
}

export function decodeCardState(raw: unknown): TelegramCardState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as { page?: unknown; selectedActionIds?: unknown };
  return {
    page:
      typeof record.page === "number" &&
      Number.isSafeInteger(record.page) &&
      record.page >= 0
        ? record.page
        : 0,
    ...(Array.isArray(record.selectedActionIds) &&
    record.selectedActionIds.every((item) => typeof item === "string")
      ? { selectedActionIds: record.selectedActionIds as string[] }
      : {}),
  };
}

export function createTelegramCardState(persistence: ChatSdkStatePersistence) {
  // Serialize Telegram editMessage calls per card in-process so overlapping
  // rapid clicks never deliver an older card snapshot after a newer one.
  const cardEditChains = new Map<string, Promise<void>>();

  async function loadCardState(
    companyId: string,
    endpointId: string,
    publicationId: string,
  ): Promise<{ state: TelegramCardState | null; version: number | null }> {
    const record = await persistence.read(
      { companyId, endpointId },
      cardStateStorageKey(publicationId),
    );
    if (!record) return { state: null, version: null };
    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
      return { state: null, version: record.version };
    }
    return { state: decodeCardState(record.value), version: record.version };
  }

  /**
   * Atomically updates shared Telegram card state using optimistic CAS so
   * rapid overlapping button taps never overwrite each other's toggles.
   */
  async function updateCardStateCas(
    companyId: string,
    endpointId: string,
    publicationId: string,
    updater: (current: TelegramCardState | null) => TelegramCardState,
  ): Promise<{
    previousState: TelegramCardState | null;
    nextState: TelegramCardState;
    writtenVersion: number;
  }> {
    const key = cardStateStorageKey(publicationId);
    for (
      let attempt = 0;
      attempt < TELEGRAM_CARD_STATE_CAS_ATTEMPTS;
      attempt += 1
    ) {
      const { state: current, version } = await loadCardState(
        companyId,
        endpointId,
        publicationId,
      );
      const nextState = updater(current);
      const written = await persistence.compareAndSet({
        companyId,
        endpointId,
        key,
        expectedVersion: version,
        value: nextState,
        expiresAt: new Date(Date.now() + TELEGRAM_CARD_STATE_TTL_MS),
      });
      if (written) {
        return {
          previousState: current,
          nextState,
          writtenVersion: (version ?? 0) + 1,
        };
      }
    }
    throw new Error(
      "Could not update Telegram card state after concurrent clicks",
    );
  }

  async function rollbackCardState(input: {
    companyId: string;
    endpointId: string;
    publicationId: string;
    previousState: TelegramCardState | null;
    writtenVersion: number;
  }): Promise<boolean> {
    const key = cardStateStorageKey(input.publicationId);
    if (input.previousState) {
      return persistence
        .compareAndSet({
          companyId: input.companyId,
          endpointId: input.endpointId,
          key,
          expectedVersion: input.writtenVersion,
          value: input.previousState,
          expiresAt: new Date(Date.now() + TELEGRAM_CARD_STATE_TTL_MS),
        })
        .catch(() => false);
    }
    return persistence
      .deleteIfVersion({
        companyId: input.companyId,
        endpointId: input.endpointId,
        key,
        expectedVersion: input.writtenVersion,
      })
      .catch(() => false);
  }

  /**
   * Serializes card edits per publication and reconciles until the last
   * completed Telegram edit matches the latest saved CAS version, preventing
   * out-of-order renders from leaving visible checkboxes behind saved state.
   */
  async function syncCardMessage(input: {
    companyId: string;
    endpointId: string;
    publicationId: string;
    payload: SafeChatPublicationPayload;
    runtimeThread: ReturnType<ChatEndpointRuntime["thread"]>;
    messageId: string;
    initialState: TelegramCardState;
    initialVersion: number;
  }): Promise<void> {
    const lockKey = `${input.companyId}:${input.endpointId}:${input.publicationId}`;
    const prev = cardEditChains.get(lockKey) ?? Promise.resolve();
    let releaseSelf!: () => void;
    const self = new Promise<void>((resolve) => {
      releaseSelf = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => self);
    cardEditChains.set(lockKey, tail);

    try {
      await prev.catch(() => undefined);

      let targetState = input.initialState;
      let targetVersion = input.initialVersion;

      // Jump straight to the newest persisted state if another tap landed
      // while we waited for the per-card edit lock.
      const beforeEdit = await loadCardState(
        input.companyId,
        input.endpointId,
        input.publicationId,
      );
      if (
        beforeEdit.state &&
        beforeEdit.version !== null &&
        beforeEdit.version > targetVersion
      ) {
        targetState = beforeEdit.state;
        targetVersion = beforeEdit.version;
      }

      for (let pass = 0; pass < TELEGRAM_CARD_RECONCILE_MAX_PASSES; pass += 1) {
        const card = telegramPublicationCard(input.payload, targetState);
        if (!card) return;
        try {
          await input.runtimeThread.adapter.editMessage(
            input.runtimeThread.id,
            input.messageId,
            {
              card,
              fallbackText: input.payload.text,
            },
          );
        } catch (error) {
          if (!isTelegramMessageNotModifiedError(error)) {
            if (pass === 0) throw error;
            return;
          }
        }

        const afterEdit = await loadCardState(
          input.companyId,
          input.endpointId,
          input.publicationId,
        );
        if (
          !afterEdit.state ||
          afterEdit.version === null ||
          afterEdit.version <= targetVersion
        ) {
          return;
        }
        targetState = afterEdit.state;
        targetVersion = afterEdit.version;
      }
    } finally {
      releaseSelf();
      if (cardEditChains.get(lockKey) === tail) {
        cardEditChains.delete(lockKey);
      }
    }
  }

  return {
    loadCardState,
    updateCardStateCas,
    rollbackCardState,
    syncCardMessage,
  };
}

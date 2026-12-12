import { createHash, randomBytes } from "node:crypto";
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
const TELEGRAM_CARD_APPLIED_CALLBACKS_MAX = 64;

const TELEGRAM_CARD_RENDERED_ENTRIES_MAX = 128;
const TELEGRAM_CARD_RENDERED_CAS_ATTEMPTS = 8;

export function cardCallbackMarker(callbackId: string): string {
  return createHash("sha256")
    .update(`telegram-card-callback:${callbackId}`)
    .digest("hex")
    .slice(0, 24);
}

function callbackEntryMarker(entry: string): string {
  const separator = entry.indexOf(":");
  return separator === -1 ? entry : entry.slice(0, separator);
}

function findCallbackEntry(
  state: TelegramCardState,
  marker: string,
): string | null {
  return (
    state.appliedCallbacks?.find(
      (entry) => callbackEntryMarker(entry) === marker,
    ) ?? null
  );
}

function withoutCallbackMarker(
  state: TelegramCardState,
  marker: string,
): TelegramCardState {
  const { appliedCallbacks, ...rest } = state;
  const remaining = (appliedCallbacks ?? []).filter(
    (entry) => callbackEntryMarker(entry) !== marker,
  );
  return remaining.length > 0 ? { ...rest, appliedCallbacks: remaining } : rest;
}

function withCallbackEntry(
  state: TelegramCardState,
  marker: string,
): TelegramCardState {
  const previous = (state.appliedCallbacks ?? []).filter(
    (entry) => callbackEntryMarker(entry) !== marker,
  );
  const entry = `${marker}:${randomBytes(6).toString("hex")}`;
  return {
    ...state,
    appliedCallbacks: [...previous, entry].slice(
      -TELEGRAM_CARD_APPLIED_CALLBACKS_MAX,
    ),
  };
}

export type TelegramCardCallbackUpdate = {
  alreadyApplied: boolean;
  nextState: TelegramCardState;
  writtenVersion: number;
  appliedEntry: string | null;
  rollback: { state: TelegramCardState | null } | null;
};

export function cardRenderedStorageKey(publicationId: string): string {
  const digest = createHash("sha256")
    .update(`rendered:${telegramCardStateKey(publicationId)}`)
    .digest("hex");
  return `telegram-card-rendered:${digest}`;
}

export function cardStateStorageKey(publicationId: string): string {
  const digest = createHash("sha256")
    .update(telegramCardStateKey(publicationId))
    .digest("hex");
  return `telegram-card:${digest}`;
}

export function decodeCardState(raw: unknown): TelegramCardState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as {
    page?: unknown;
    selectedActionIds?: unknown;
    appliedCallbacks?: unknown;
  };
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
    ...(Array.isArray(record.appliedCallbacks) &&
    record.appliedCallbacks.length > 0 &&
    record.appliedCallbacks.every((item) => typeof item === "string")
      ? { appliedCallbacks: record.appliedCallbacks as string[] }
      : {}),
  };
}

export function createTelegramCardState(persistence: ChatSdkStatePersistence) {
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

  async function applyCardCallbackCas(input: {
    companyId: string;
    endpointId: string;
    publicationId: string;
    callbackId: string | null;
    initialState: () => TelegramCardState;
    apply: (current: TelegramCardState) => TelegramCardState;
    revert?: (current: TelegramCardState) => TelegramCardState;
  }): Promise<TelegramCardCallbackUpdate> {
    const marker = input.callbackId ? cardCallbackMarker(input.callbackId) : null;
    let alreadyApplied = false;
    let appliedEntry: string | null = null;
    let rollback: TelegramCardCallbackUpdate["rollback"] = null;
    const result = await updateCardStateCas(
      input.companyId,
      input.endpointId,
      input.publicationId,
      (saved) => {
        const current = saved ?? input.initialState();
        const existingEntry = marker ? findCallbackEntry(current, marker) : null;
        if (marker && existingEntry) {
          alreadyApplied = true;
          appliedEntry = existingEntry;
          rollback = input.revert
            ? { state: withoutCallbackMarker(input.revert(current), marker) }
            : null;
          return current;
        }
        alreadyApplied = false;
        rollback = { state: saved };
        const next = input.apply(current);
        if (!marker) {
          appliedEntry = null;
          return next;
        }
        const withEntry = withCallbackEntry(next, marker);
        appliedEntry = findCallbackEntry(withEntry, marker);
        return withEntry;
      },
    );
    return {
      alreadyApplied,
      nextState: result.nextState,
      writtenVersion: result.writtenVersion,
      appliedEntry,
      rollback,
    };
  }

  async function loadRenderedEntries(
    companyId: string,
    endpointId: string,
    publicationId: string,
  ): Promise<{ entries: string[]; version: number | null }> {
    const record = await persistence.read(
      { companyId, endpointId },
      cardRenderedStorageKey(publicationId),
    );
    if (!record) return { entries: [], version: null };
    const raw = record.value as { entries?: unknown } | null;
    const live = !record.expiresAt || record.expiresAt.getTime() > Date.now();
    const entries =
      live &&
      raw &&
      Array.isArray(raw.entries) &&
      raw.entries.every((item) => typeof item === "string")
        ? (raw.entries as string[])
        : [];
    return { entries, version: record.version };
  }

  async function recordRenderedEntries(
    companyId: string,
    endpointId: string,
    publicationId: string,
    rendered: string[],
  ): Promise<void> {
    if (rendered.length === 0) return;
    for (
      let attempt = 0;
      attempt < TELEGRAM_CARD_RENDERED_CAS_ATTEMPTS;
      attempt += 1
    ) {
      const { entries, version } = await loadRenderedEntries(
        companyId,
        endpointId,
        publicationId,
      );
      const known = new Set(entries);
      const added = rendered.filter((entry) => !known.has(entry));
      if (added.length === 0) return;
      const written = await persistence.compareAndSet({
        companyId,
        endpointId,
        key: cardRenderedStorageKey(publicationId),
        expectedVersion: version,
        value: {
          entries: [...entries, ...added].slice(
            -TELEGRAM_CARD_RENDERED_ENTRIES_MAX,
          ),
        },
        expiresAt: new Date(Date.now() + TELEGRAM_CARD_STATE_TTL_MS),
      });
      if (written) return;
    }
  }

  async function isEntryRendered(
    companyId: string,
    endpointId: string,
    publicationId: string,
    entry: string,
  ): Promise<boolean> {
    const { entries } = await loadRenderedEntries(
      companyId,
      endpointId,
      publicationId,
    );
    return entries.includes(entry);
  }

  async function rollbackCardCallback(input: {
    companyId: string;
    endpointId: string;
    publicationId: string;
    update: TelegramCardCallbackUpdate;
  }): Promise<boolean> {
    const { update } = input;
    if (!update.rollback) return false;
    if (update.alreadyApplied) {
      if (!update.appliedEntry) return false;
      const rendered = await isEntryRendered(
        input.companyId,
        input.endpointId,
        input.publicationId,
        update.appliedEntry,
      ).catch(() => false);
      if (rendered) return false;
    }
    return rollbackCardState({
      companyId: input.companyId,
      endpointId: input.endpointId,
      publicationId: input.publicationId,
      previousState: update.rollback.state,
      writtenVersion: update.writtenVersion,
    });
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
        await recordRenderedEntries(
          input.companyId,
          input.endpointId,
          input.publicationId,
          targetState.appliedCallbacks ?? [],
        ).catch(() => undefined);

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
    applyCardCallbackCas,
    rollbackCardState,
    rollbackCardCallback,
    syncCardMessage,
  };
}

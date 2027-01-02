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
const TELEGRAM_CARD_RENDERED_CAS_ATTEMPTS = 16;
const TELEGRAM_API_REQUEST_TIMEOUT_MS = 45_000;
const TELEGRAM_EDIT_MAX_REQUESTS = 3;
export const TELEGRAM_CARD_RENDER_ATTEMPT_TTL_MS =
  TELEGRAM_API_REQUEST_TIMEOUT_MS * (TELEGRAM_EDIT_MAX_REQUESTS + 1);

export class TelegramCardRenderPersistError extends Error {
  constructor(cause?: unknown) {
    super("Could not save confirmed Telegram card render state", { cause });
    this.name = "TelegramCardRenderPersistError";
  }
}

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

export type TelegramConfirmedSelectionResult =
  | { status: "ready"; selectedActionIds: string[] }
  | {
      status: "pending_reconcile";
      targetState: TelegramCardState;
      targetVersion: number;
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
    const key = cardStateStorageKey(input.publicationId);
    for (
      let attempt = 0;
      attempt < TELEGRAM_CARD_STATE_CAS_ATTEMPTS;
      attempt += 1
    ) {
      const { state: saved, version } = await loadCardState(
        input.companyId,
        input.endpointId,
        input.publicationId,
      );
      const current = saved ?? input.initialState();
      const existingEntry = marker ? findCallbackEntry(current, marker) : null;
      if (marker && existingEntry && version !== null) {
        return {
          alreadyApplied: true,
          nextState: current,
          writtenVersion: version,
          appliedEntry: existingEntry,
          rollback: input.revert
            ? { state: withoutCallbackMarker(input.revert(current), marker) }
            : null,
        };
      }
      const next = input.apply(current);
      const nextState = marker ? withCallbackEntry(next, marker) : next;
      const written = await persistence.compareAndSet({
        companyId: input.companyId,
        endpointId: input.endpointId,
        key,
        expectedVersion: version,
        value: nextState,
        expiresAt: new Date(Date.now() + TELEGRAM_CARD_STATE_TTL_MS),
      });
      if (written) {
        return {
          alreadyApplied: false,
          nextState,
          writtenVersion: (version ?? 0) + 1,
          appliedEntry: marker ? findCallbackEntry(nextState, marker) : null,
          rollback: { state: saved },
        };
      }
    }
    throw new Error(
      "Could not update Telegram card state after concurrent clicks",
    );
  }

  type TelegramCardRenderRecord = {
    entries: string[];
    attempts: string[];
    renderedSelectedActionIds?: string[];
    renderedVersion?: number;
    reconcileRequired?: boolean;
    reconcileEpoch?: number;
  };

  async function loadRenderRecord(
    companyId: string,
    endpointId: string,
    publicationId: string,
  ): Promise<TelegramCardRenderRecord & { version: number | null }> {
    const record = await persistence.read(
      { companyId, endpointId },
      cardRenderedStorageKey(publicationId),
    );
    if (!record) return { entries: [], attempts: [], version: null };
    const raw = record.value as {
      entries?: unknown;
      attempts?: unknown;
      renderedSelectedActionIds?: unknown;
      renderedVersion?: unknown;
      reconcileRequired?: unknown;
      reconcileEpoch?: unknown;
    } | null;
    const live = !record.expiresAt || record.expiresAt.getTime() > Date.now();
    const strings = (value: unknown) =>
      live &&
      Array.isArray(value) &&
      value.every((item) => typeof item === "string")
        ? (value as string[])
        : [];
    const renderedSelectedActionIds =
      live &&
      Array.isArray(raw?.renderedSelectedActionIds) &&
      raw.renderedSelectedActionIds.every((item) => typeof item === "string")
        ? (raw.renderedSelectedActionIds as string[])
        : undefined;
    const renderedVersion =
      live &&
      typeof raw?.renderedVersion === "number" &&
      Number.isSafeInteger(raw.renderedVersion) &&
      raw.renderedVersion >= 0
        ? raw.renderedVersion
        : undefined;
    const reconcileRequired = live && raw?.reconcileRequired === true;
    const reconcileEpoch =
      live &&
      typeof raw?.reconcileEpoch === "number" &&
      Number.isSafeInteger(raw.reconcileEpoch) &&
      raw.reconcileEpoch >= 0
        ? raw.reconcileEpoch
        : 0;
    return {
      entries: strings(raw?.entries),
      attempts: strings(raw?.attempts),
      ...(renderedSelectedActionIds !== undefined
        ? { renderedSelectedActionIds }
        : {}),
      ...(renderedVersion !== undefined ? { renderedVersion } : {}),
      ...(reconcileRequired ? { reconcileRequired: true } : {}),
      ...(reconcileEpoch > 0 ? { reconcileEpoch } : {}),
      version: record.version,
    };
  }

  function sameStringArray(
    left: string[] | undefined,
    right: string[] | undefined,
  ): boolean {
    if (left === right) return true;
    if (!left || !right || left.length !== right.length) return false;
    return left.every((value, index) => value === right[index]);
  }

  function sameSelectionSet(left: string[], right: string[]): boolean {
    const leftSet = new Set(left);
    const rightSet = new Set(right);
    if (leftSet.size !== rightSet.size) return false;
    for (const token of leftSet) {
      if (!rightSet.has(token)) return false;
    }
    return true;
  }

  async function updateRenderRecord(
    companyId: string,
    endpointId: string,
    publicationId: string,
    update: (
      record: TelegramCardRenderRecord,
    ) => TelegramCardRenderRecord | null,
  ): Promise<boolean> {
    for (
      let attempt = 0;
      attempt < TELEGRAM_CARD_RENDERED_CAS_ATTEMPTS;
      attempt += 1
    ) {
      const current = await loadRenderRecord(
        companyId,
        endpointId,
        publicationId,
      );
      const next = update(current);
      if (!next) return true;
      const written = await persistence.compareAndSet({
        companyId,
        endpointId,
        key: cardRenderedStorageKey(publicationId),
        expectedVersion: current.version,
        value: {
          entries: next.entries.slice(-TELEGRAM_CARD_RENDERED_ENTRIES_MAX),
          attempts: next.attempts.slice(-TELEGRAM_CARD_RENDERED_ENTRIES_MAX),
          ...(next.renderedSelectedActionIds !== undefined
            ? { renderedSelectedActionIds: next.renderedSelectedActionIds }
            : {}),
          ...(next.renderedVersion !== undefined
            ? { renderedVersion: next.renderedVersion }
            : {}),
          ...(next.reconcileRequired ? { reconcileRequired: true } : {}),
          ...(next.reconcileEpoch && next.reconcileEpoch > 0
            ? { reconcileEpoch: next.reconcileEpoch }
            : {}),
        },
        expiresAt: new Date(Date.now() + TELEGRAM_CARD_STATE_TTL_MS),
      });
      if (written) return true;
    }
    return false;
  }

  function parseAttempt(
    attempt: string,
  ): { entry: string; attemptId: string; startedAt: number } | null {
    const parts = attempt.split("|");
    if (parts.length !== 3) return null;
    const startedAt = Number(parts[2]);
    if (!Number.isSafeInteger(startedAt)) return null;
    return { entry: parts[0]!, attemptId: parts[1]!, startedAt };
  }

  function isLiveAttempt(attempt: string, now: number): boolean {
    const parsed = parseAttempt(attempt);
    return (
      parsed !== null &&
      now - parsed.startedAt < TELEGRAM_CARD_RENDER_ATTEMPT_TTL_MS
    );
  }

  function isAttemptBy(attempt: string, attemptId: string): boolean {
    return parseAttempt(attempt)?.attemptId === attemptId;
  }

  function isLiveAttemptForEntry(
    attempt: string,
    entry: string,
    now: number,
  ): boolean {
    return parseAttempt(attempt)?.entry === entry && isLiveAttempt(attempt, now);
  }

  async function beginRenderAttempt(
    companyId: string,
    endpointId: string,
    publicationId: string,
    entries: string[],
    attemptId: string,
  ): Promise<number> {
    if (entries.length === 0) {
      const record = await loadRenderRecord(
        companyId,
        endpointId,
        publicationId,
      );
      return record.reconcileEpoch ?? 0;
    }
    let observedEpoch = 0;
    const written = await updateRenderRecord(
      companyId,
      endpointId,
      publicationId,
      (record) => {
        observedEpoch = record.reconcileEpoch ?? 0;
        const now = Date.now();
        const pending = entries.filter((entry) => !record.entries.includes(entry));
        if (pending.length === 0) return null;
        const kept = record.attempts.filter(
          (item) => isLiveAttempt(item, now) && !isAttemptBy(item, attemptId),
        );
        const added = pending.map((entry) => `${entry}|${attemptId}|${now}`);
        return {
          ...record,
          entries: record.entries,
          attempts: [...kept, ...added],
        };
      },
    );
    if (!written) {
      throw new Error("Could not record Telegram render attempt");
    }
    return observedEpoch;
  }

  async function finishRenderAttempt(
    companyId: string,
    endpointId: string,
    publicationId: string,
    rendered: string[],
    attemptId: string,
    renderedSelection?: { version: number; selectedActionIds: string[] },
    options?: {
      expectedReconcileEpoch?: number | null;
      markReconcileRequired?: boolean;
    },
  ): Promise<boolean> {
    return updateRenderRecord(companyId, endpointId, publicationId, (record) => {
      const now = Date.now();
      const known = new Set(record.entries);
      const added = rendered.filter((entry) => !known.has(entry));
      const attempts = record.attempts.filter(
        (item) => isLiveAttempt(item, now) && !isAttemptBy(item, attemptId),
      );
      const currentEpoch = record.reconcileEpoch ?? 0;
      const currentReconcileRequired = record.reconcileRequired === true;
      const outOfOrderSelection =
        renderedSelection !== undefined &&
        record.renderedVersion !== undefined &&
        renderedSelection.version < record.renderedVersion;
      const shouldUpdateSelection =
        renderedSelection !== undefined && !outOfOrderSelection;
      const nextRenderedVersion = shouldUpdateSelection
        ? renderedSelection.version
        : record.renderedVersion;
      const nextRenderedSelectedActionIds = shouldUpdateSelection
        ? [...renderedSelection.selectedActionIds]
        : record.renderedSelectedActionIds;
      let nextReconcileRequired = currentReconcileRequired;
      let nextReconcileEpoch = currentEpoch;
      if (options?.markReconcileRequired || outOfOrderSelection) {
        nextReconcileRequired = true;
        nextReconcileEpoch = currentEpoch + 1;
      } else if (
        shouldUpdateSelection &&
        currentReconcileRequired &&
        options?.expectedReconcileEpoch !== undefined &&
        options.expectedReconcileEpoch !== null &&
        options.expectedReconcileEpoch === currentEpoch
      ) {
        nextReconcileRequired = false;
      }
      const selectionChanged =
        nextRenderedVersion !== record.renderedVersion ||
        !sameStringArray(
          nextRenderedSelectedActionIds,
          record.renderedSelectedActionIds,
        );
      const reconcileChanged =
        nextReconcileRequired !== currentReconcileRequired ||
        nextReconcileEpoch !== currentEpoch;
      if (
        added.length === 0 &&
        attempts.length === record.attempts.length &&
        !selectionChanged &&
        !reconcileChanged
      ) {
        return null;
      }
      return {
        entries: [...record.entries, ...added],
        attempts,
        ...(nextRenderedSelectedActionIds !== undefined
          ? { renderedSelectedActionIds: nextRenderedSelectedActionIds }
          : {}),
        ...(nextRenderedVersion !== undefined
          ? { renderedVersion: nextRenderedVersion }
          : {}),
        ...(nextReconcileRequired ? { reconcileRequired: true } : {}),
        ...(nextReconcileEpoch > 0
          ? { reconcileEpoch: nextReconcileEpoch }
          : {}),
      };
    });
  }

  async function loadRenderedSelection(
    companyId: string,
    endpointId: string,
    publicationId: string,
  ): Promise<string[] | null> {
    const record = await loadRenderRecord(companyId, endpointId, publicationId);
    return record.renderedSelectedActionIds ?? null;
  }

  async function loadConfirmedSelection(
    companyId: string,
    endpointId: string,
    publicationId: string,
    defaultSelection: string[],
  ): Promise<TelegramConfirmedSelectionResult> {
    const [record, { state: saved, version: savedVersion }] = await Promise.all(
      [
        loadRenderRecord(companyId, endpointId, publicationId),
        loadCardState(companyId, endpointId, publicationId),
      ],
    );
    if (record.reconcileRequired) {
      return {
        status: "pending_reconcile",
        targetState: saved ?? { page: 0, selectedActionIds: defaultSelection },
        targetVersion: Math.max(savedVersion ?? 0, record.renderedVersion ?? 0),
      };
    }
    const legacyAppliedCallbacks = saved?.appliedCallbacks ?? [];
    const hasUnrenderedLegacyCallback =
      record.renderedSelectedActionIds === undefined &&
      legacyAppliedCallbacks.length > 0 &&
      !legacyAppliedCallbacks.every((entry) => record.entries.includes(entry));
    if (hasUnrenderedLegacyCallback && saved && savedVersion !== null) {
      return {
        status: "pending_reconcile",
        targetState: saved,
        targetVersion: savedVersion,
      };
    }
    const legacyFullyRendered =
      record.renderedSelectedActionIds === undefined &&
      saved?.selectedActionIds !== undefined &&
      legacyAppliedCallbacks.length > 0 &&
      legacyAppliedCallbacks.every((entry) => record.entries.includes(entry));
    const confirmed = legacyFullyRendered
      ? saved!.selectedActionIds!
      : (record.renderedSelectedActionIds ?? defaultSelection);
    if (
      saved?.selectedActionIds !== undefined &&
      savedVersion !== null &&
      !sameSelectionSet(confirmed, saved.selectedActionIds)
    ) {
      return {
        status: "pending_reconcile",
        targetState: saved,
        targetVersion: savedVersion,
      };
    }
    return { status: "ready", selectedActionIds: confirmed };
  }

  async function isCardCallbackRendered(
    companyId: string,
    endpointId: string,
    publicationId: string,
    appliedEntry: string,
  ): Promise<boolean> {
    const record = await loadRenderRecord(companyId, endpointId, publicationId);
    return record.entries.includes(appliedEntry);
  }

  async function rollbackCardCallback(input: {
    companyId: string;
    endpointId: string;
    publicationId: string;
    update: TelegramCardCallbackUpdate;
  }): Promise<boolean> {
    const { update } = input;
    if (!update.rollback) return false;
    if (update.alreadyApplied && !update.appliedEntry) return false;
    if (update.appliedEntry) {
      const entry = update.appliedEntry;
      let mayBeVisible: boolean;
      try {
        const record = await loadRenderRecord(
          input.companyId,
          input.endpointId,
          input.publicationId,
        );
        const now = Date.now();
        mayBeVisible =
          record.entries.includes(entry) ||
          record.attempts.some((item) =>
            isLiveAttemptForEntry(item, entry, now),
          );
      } catch {
        mayBeVisible = update.alreadyApplied;
      }
      if (mayBeVisible) return false;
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
    onRenderFailure?: () => Promise<unknown>;
    isInteractionStillPending?: () => Promise<boolean>;
  }): Promise<void> {
    const attemptId = randomBytes(6).toString("hex");
    const lockKey = `${input.companyId}:${input.endpointId}:${input.publicationId}`;
    const prev = cardEditChains.get(lockKey) ?? Promise.resolve();
    let releaseSelf!: () => void;
    const self = new Promise<void>((resolve) => {
      releaseSelf = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => self);
    cardEditChains.set(lockKey, tail);

    try {
      await beginRenderAttempt(
        input.companyId,
        input.endpointId,
        input.publicationId,
        input.initialState.appliedCallbacks ?? [],
        attemptId,
      ).catch(() => undefined);
      await prev.catch(() => undefined);

      let targetState = input.initialState;
      let targetVersion = input.initialVersion;

      for (let pass = 0; pass < TELEGRAM_CARD_RECONCILE_MAX_PASSES; pass += 1) {
        let entries = targetState.appliedCallbacks ?? [];
        let expectedReconcileEpoch: number | null = null;
        for (let refresh = 0; ; refresh += 1) {
          expectedReconcileEpoch = await beginRenderAttempt(
            input.companyId,
            input.endpointId,
            input.publicationId,
            entries,
            attemptId,
          ).catch(() => null);
          const beforeEdit = await loadCardState(
            input.companyId,
            input.endpointId,
            input.publicationId,
          );
          if (
            !beforeEdit.state ||
            beforeEdit.version === null ||
            beforeEdit.version <= targetVersion ||
            refresh + 1 >= TELEGRAM_CARD_RECONCILE_MAX_PASSES
          ) {
            break;
          }
          targetState = beforeEdit.state;
          targetVersion = beforeEdit.version;
          entries = targetState.appliedCallbacks ?? [];
        }
        const card = telegramPublicationCard(input.payload, targetState);
        if (!card) return;
        if (input.isInteractionStillPending) {
          const stillPending = await input
            .isInteractionStillPending()
            .catch(() => true);
          if (!stillPending) return;
        }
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
            await finishRenderAttempt(
              input.companyId,
              input.endpointId,
              input.publicationId,
              [],
              attemptId,
              undefined,
              pass > 0 ? { markReconcileRequired: true } : undefined,
            ).catch(() => undefined);
            if (pass === 0) {
              await input.onRenderFailure?.();
            }
            throw error;
          }
        }
        let persisted = false;
        let persistError: unknown;
        try {
          persisted = await finishRenderAttempt(
            input.companyId,
            input.endpointId,
            input.publicationId,
            entries,
            attemptId,
            targetState.selectedActionIds !== undefined
              ? {
                  version: targetVersion,
                  selectedActionIds: targetState.selectedActionIds,
                }
              : undefined,
            { expectedReconcileEpoch },
          );
        } catch (error) {
          persistError = error;
        }
        if (!persisted) {
          throw new TelegramCardRenderPersistError(persistError);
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
      await finishRenderAttempt(
        input.companyId,
        input.endpointId,
        input.publicationId,
        [],
        attemptId,
        undefined,
        { markReconcileRequired: true },
      ).catch(() => undefined);
    } finally {
      await finishRenderAttempt(
        input.companyId,
        input.endpointId,
        input.publicationId,
        [],
        attemptId,
      ).catch(() => undefined);
      releaseSelf();
      if (cardEditChains.get(lockKey) === tail) {
        cardEditChains.delete(lockKey);
      }
    }
  }

  return {
    loadCardState,
    loadRenderedSelection,
    loadConfirmedSelection,
    isCardCallbackRendered,
    updateCardStateCas,
    applyCardCallbackCas,
    rollbackCardState,
    rollbackCardCallback,
    syncCardMessage,
  };
}

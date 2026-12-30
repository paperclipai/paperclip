import { createHash } from "node:crypto";
import type { SafeChatPublicationPayload } from "@paperclipai/shared";
import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";
import {
  DISCORD_MAX_SELECT_OPTIONS,
  defaultDiscordSelectionTokens,
  type DiscordCardState,
} from "./cards.js";

const DISCORD_CARD_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const DISCORD_CARD_STATE_CAS_ATTEMPTS = 12;

export function discordCardStateStorageKey(publicationId: string): string {
  const digest = createHash("sha256")
    .update(`discord-card:${publicationId}`)
    .digest("hex");
  return `discord-card:${digest}`;
}

export function decodeDiscordCardState(raw: unknown): DiscordCardState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as { page?: unknown; selectedActionIds?: unknown };
  const page =
    typeof record.page === "number" &&
    Number.isSafeInteger(record.page) &&
    record.page >= 0
      ? record.page
      : 0;
  const selectedActionIds =
    Array.isArray(record.selectedActionIds) &&
    record.selectedActionIds.every((item) => typeof item === "string")
      ? (record.selectedActionIds as string[])
      : undefined;
  return {
    page,
    ...(selectedActionIds !== undefined ? { selectedActionIds } : {}),
  };
}

export function createDiscordCardState(persistence: ChatSdkStatePersistence) {
  async function loadState(
    companyId: string,
    endpointId: string,
    publicationId: string,
  ): Promise<DiscordCardState | null> {
    const record = await persistence.read(
      { companyId, endpointId },
      discordCardStateStorageKey(publicationId),
    );
    if (!record) return null;
    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
      return null;
    }
    return decodeDiscordCardState(record.value);
  }

  async function updateState(
    companyId: string,
    endpointId: string,
    publicationId: string,
    updater: (current: DiscordCardState | null) => DiscordCardState,
  ): Promise<DiscordCardState> {
    const key = discordCardStateStorageKey(publicationId);
    for (let attempt = 0; attempt < DISCORD_CARD_STATE_CAS_ATTEMPTS; attempt++) {
      const prior = await persistence.read({ companyId, endpointId }, key);
      const current =
        prior && (!prior.expiresAt || prior.expiresAt.getTime() > Date.now())
          ? decodeDiscordCardState(prior.value)
          : null;
      const next = updater(current);
      const ok = await persistence.compareAndSet({
        companyId,
        endpointId,
        key,
        expectedVersion: prior?.version ?? null,
        value: next,
        expiresAt: new Date(Date.now() + DISCORD_CARD_STATE_TTL_MS),
      });
      if (ok) return next;
    }
    throw new Error("Discord card state updated concurrently; please retry");
  }

  async function resolveSelectionValues(input: {
    companyId: string;
    endpointId: string;
    publicationId: string;
    payload: SafeChatPublicationPayload;
  }): Promise<string[]> {
    const selection = input.payload.card?.selection;
    if (!selection) return [];
    const saved = await loadState(
      input.companyId,
      input.endpointId,
      input.publicationId,
    );
    const allowed = new Set(selection.options.map((option) => option.actionId));
    const raw =
      saved?.selectedActionIds ?? defaultDiscordSelectionTokens(selection);
    return raw.filter((token) => allowed.has(token));
  }

  async function applyPageTurn(input: {
    companyId: string;
    endpointId: string;
    publicationId: string;
    payload: SafeChatPublicationPayload;
    direction: "prev" | "next";
  }): Promise<DiscordCardState> {
    const selection = input.payload.card?.selection;
    const totalPages = selection
      ? Math.max(
          1,
          Math.ceil(selection.options.length / DISCORD_MAX_SELECT_OPTIONS),
        )
      : 1;
    const defaults = selection ? defaultDiscordSelectionTokens(selection) : [];
    return updateState(
      input.companyId,
      input.endpointId,
      input.publicationId,
      (current) => {
        const currentPage = current?.page ?? 0;
        const nextPage =
          input.direction === "next"
            ? Math.min(totalPages - 1, currentPage + 1)
            : Math.max(0, currentPage - 1);
        return {
          page: nextPage,
          ...(selection?.multiple
            ? { selectedActionIds: current?.selectedActionIds ?? defaults }
            : {}),
        };
      },
    );
  }

  async function applyPageSelectionUpdate(input: {
    companyId: string;
    endpointId: string;
    publicationId: string;
    payload: SafeChatPublicationPayload;
    pageSelectedTokens: readonly string[];
  }): Promise<DiscordCardState> {
    const selection = input.payload.card?.selection;
    if (!selection) return { page: 0, selectedActionIds: [] };
    const totalPages = Math.max(
      1,
      Math.ceil(selection.options.length / DISCORD_MAX_SELECT_OPTIONS),
    );
    const defaults = defaultDiscordSelectionTokens(selection);
    const allowedAll = new Set(
      selection.options.map((option) => option.actionId),
    );
    return updateState(
      input.companyId,
      input.endpointId,
      input.publicationId,
      (current) => {
        const page = Math.min(Math.max(current?.page ?? 0, 0), totalPages - 1);
        const start = page * DISCORD_MAX_SELECT_OPTIONS;
        const pageTokenSet = new Set(
          selection.options
            .slice(start, start + DISCORD_MAX_SELECT_OPTIONS)
            .map((option) => option.actionId),
        );
        const priorSelected = (
          current?.selectedActionIds ?? defaults
        ).filter((token) => allowedAll.has(token) && !pageTokenSet.has(token));
        const nextPageSelected = input.pageSelectedTokens.filter((token) =>
          pageTokenSet.has(token),
        );
        const merged = Array.from(
          new Set([...priorSelected, ...nextPageSelected]),
        );
        return {
          page,
          selectedActionIds: merged,
        };
      },
    );
  }

  return {
    loadState,
    resolveSelectionValues,
    applyPageTurn,
    applyPageSelectionUpdate,
  };
}

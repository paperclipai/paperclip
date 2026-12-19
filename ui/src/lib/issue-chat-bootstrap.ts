import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { ISSUE_CHAT_BOOTSTRAP_MAX_IDS, type Agent, type Issue } from "@paperclipai/shared";
import { api } from "@/api/client";
import { issuesApi } from "@/api/issues";
import {
  collectKnownBootstrapAliases,
  refKey,
  resolveCanonicalIssueId,
} from "@/lib/issue-alias-cache";
import {
  EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL,
  EARLY_CHAT_BOOTSTRAP_GLOBAL,
} from "@/lib/issue-detail-preload-events";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";
import { whenPageSettles } from "@/lib/when-page-settles";
import {
  hasFreshIssueChatFirstFrame,
  ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
  seedIssueChatBootstrap,
  type IssueChatBootstrapEntry,
} from "@/lib/issueChatBootstrapCache";

// A task opens instantly when everything its chat reads before the first frame
// is already cached. One bootstrap request returns those reads for up to ten
// tasks, in the shapes of the per-task endpoints, and `issueChatBootstrapCache`
// writes them under the exact keys the task page reads. This module decides
// when to send that request and lets the page's reads share it:
//
// - Task lists and the sidebar's Recents preload their top rows in the background.
// - A cold open (direct link, or a task that was not preloaded) starts one
//   bootstrap for that task, and the page's gating reads wait for it instead of
//   sending about ten requests of their own.
// - A hard load of a task URL adopts the fetch the HTML started (see
//   `vite-issue-detail-preload`).

export type ChatBootstrapItem = IssueChatBootstrapEntry;

/**
 * How many top rows of a task list are preloaded: one request. Each task
 * costs the server about fifty queries, and a resting hover warms any other
 * row before it is clicked.
 */
export const CHAT_BOOTSTRAP_PRELOAD_LIMIT = ISSUE_CHAT_BOOTSTRAP_MAX_IDS;
/** How long after it arrives a bootstrap answer may stand in for a page read. */
const SHARE_WINDOW_MS = 2_000;
/**
 * How long a page read waits for a loading bootstrap before it reads the
 * server itself. A stalled bootstrap must not keep the chat (or its Retry)
 * from loading.
 */
export const CHAT_BOOTSTRAP_SHARE_DEADLINE_MS = 5_000;

/**
 * The account a request was sent for: a user id, `null` when the session has
 * no user, or `undefined` while this document has not read its session yet.
 * `revoked` marks a request whose answer must never be used.
 */
type Owner = { account: string | null | undefined; revoked: boolean };

/**
 * One task's part of a bootstrap request. It is never used by another account.
 * `batched` marks a part of a request for several tasks: it settles only when
 * the slowest of them has been read.
 */
type Entry = { promise: Promise<ChatBootstrapItem | undefined>; owner: Owner; startedAt: number; settledAt?: number; batched: boolean };
const entries = new Map<string, Entry>();

export { resolveCanonicalIssueId };

/** The session's user id, `null` without a user, `undefined` before the first session read. */
function sessionAccount(queryClient: QueryClient): string | null | undefined {
  const session = queryClient.getQueryState<{ user?: { id?: unknown } | null } | null>(queryKeys.auth.session)?.data;
  if (session === undefined) return undefined;
  return typeof session?.user?.id === "string" ? session.user.id : null;
}

/**
 * Whether `owner`'s answer may be used now. A request sent before the first
 * session read (a hard load's early fetch) can only have used this
 * document's original sign-in, so it belongs to the first account the
 * session reports; a session without a user revokes it.
 */
function ownerMatches(owner: Owner, current: string | null | undefined) {
  if (owner.revoked) return false;
  if (owner.account !== undefined) return owner.account === current;
  if (current === undefined) return true;
  if (current === null) {
    owner.revoked = true;
    return false;
  }
  owner.account = current;
  return true;
}

/** Owners sent before the first session read, bound as soon as the session is known. */
const pendingOwners = new Set<Owner>();
let stopWatchingSession: (() => void) | null = null;

function newOwner(queryClient: QueryClient): Owner {
  const owner: Owner = { account: sessionAccount(queryClient), revoked: false };
  if (owner.account !== undefined) return owner;
  pendingOwners.add(owner);
  stopWatchingSession ??= queryClient.getQueryCache().subscribe(() => {
    const current = sessionAccount(queryClient);
    if (current === undefined) return;
    // Bind (or, for a session without a user, revoke) before anything else
    // can sign in, so a later account never inherits these answers.
    for (const pending of pendingOwners) ownerMatches(pending, current);
    pendingOwners.clear();
    stopWatchingSession?.();
    stopWatchingSession = null;
  });
  return owner;
}

function isExpired(entry: Entry, now: number) {
  return entry.settledAt !== undefined && now - entry.settledAt >= ISSUE_CHAT_BOOTSTRAP_FRESH_MS;
}

/** This account's entry for `ref` that is loading or loaded recently. */
function currentEntry(queryClient: QueryClient, ref: string, now = Date.now()) {
  const entry = entries.get(refKey(ref));
  if (!entry || isExpired(entry, now)) return undefined;
  return ownerMatches(entry.owner, sessionAccount(queryClient)) ? entry : undefined;
}

/** Remove `entry` from every ref that still points at it. */
function forget(entry: Entry) {
  for (const [key, value] of entries) if (value === entry) entries.delete(key);
}

/**
 * Track one task's part of a request under every ref it is known by: the
 * refs the caller gave at once, and the task's id and identifier when the
 * answer arrives. A list (identifiers) and Recents (ids) then never load the
 * same task twice, even while a request is in flight. Expired entries are
 * dropped, so answers do not stay in memory.
 */
function track(queryClient: QueryClient, refs: readonly string[], owner: Owner, startedAt: number, promise: Promise<ChatBootstrapItem | undefined>, batched = false) {
  const now = Date.now();
  for (const [key, entry] of entries) if (isExpired(entry, now)) entries.delete(key);
  const entry: Entry = { startedAt, owner, promise, batched };
  for (const ref of refs) entries.set(refKey(ref), entry);
  void promise.then((item) => {
    entry.settledAt = Date.now();
    if (!item) {
      // A failed or empty answer must not suppress later reads or preloads.
      forget(entry);
      return;
    }
    for (const alias of [item.issue.id, item.issue.identifier]) {
      if (alias && !currentEntry(queryClient, alias)) entries.set(refKey(alias), entry);
    }
  });
}

/** One task to request: the ref sent to the server, plus every ref it is known by. */
type Wanted = { ref: string; refs: string[] };

function startChunk(
  queryClient: QueryClient,
  companyId: string,
  wanted: readonly Wanted[],
  options: { background?: boolean } = {},
) {
  const refs = wanted.map((target) => target.ref);
  const requestedAt = Date.now();
  const owner = newOwner(queryClient);
  // A synchronous throw (bad input) is only a missed preload as well.
  const request = Promise.resolve().then(() => issuesApi.chatBootstrap(companyId, refs)).then((response) => {
    const byRef = new Map<string, ChatBootstrapItem>();
    // Never seed or share an answer read with the previous account's cookie.
    if (!ownerMatches(owner, sessionAccount(queryClient))) return byRef;
    const seededAt = Date.now();
    for (const item of response.items) {
      if (!seedIssueChatBootstrap(queryClient, item, { companyId, requestedAt })) continue;
      byRef.set(refKey(item.ref), item);
      const aliases = [item.ref, item.issue.id, item.issue.identifier].filter((ref): ref is string => !!ref);
      rememberBackgroundPreload(queryClient, aliases, seededAt);
    }
    return byRef;
  });
  for (const target of wanted) {
    track(queryClient, target.refs, owner, requestedAt, request.then((byRef) => byRef.get(refKey(target.ref)), () => undefined), wanted.length > 1);
  }
  return request.then(() => undefined, () => undefined);
}

/**
 * How long a background preload (a task list) skips a task it already
 * preloaded. A list that stays open re-renders as live events reorder it;
 * events keep a preloaded task's cache current or mark it stale, so the list
 * does not need to preload the same task again every 30 seconds.
 */
export const CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS = 5 * 60_000;
/**
 * When each task was last preloaded in the background, per cache and per
 * account: another account (after a sign-out) starts with an empty cache and
 * must preload its own tasks.
 */
let backgroundPreloadedAt = new WeakMap<QueryClient, Map<string, number>>();
/** Serializes background bootstrap requests per cache so two warmups never overlap. */
let backgroundChains = new WeakMap<QueryClient, Promise<void>>();

export type BackgroundBootstrapPriority = "page" | "sidebar";

type BackgroundWarmupSource = {
  companyId: string;
  priority: BackgroundBootstrapPriority;
  getTargets: () => readonly ChatBootstrapTarget[];
};

type BackgroundWarmupState = {
  sources: Set<BackgroundWarmupSource>;
  cancelSettle: (() => void) | null;
  controllers: Set<AbortController>;
};

let backgroundWarmups = new WeakMap<QueryClient, Map<string, BackgroundWarmupState>>();
const activeBackgroundWarmupStates = new Set<BackgroundWarmupState>();

function backgroundKey(queryClient: QueryClient, ref: string) {
  return `${sessionAccount(queryClient) ?? ""}:${refKey(ref)}`;
}

function backgroundPreloads(queryClient: QueryClient) {
  let preloads = backgroundPreloadedAt.get(queryClient);
  if (!preloads) backgroundPreloadedAt.set(queryClient, preloads = new Map());
  return preloads;
}

function preloadedInBackgroundRecently(queryClient: QueryClient, refs: readonly string[], now: number) {
  const preloads = backgroundPreloads(queryClient);
  return refs.some((ref) => {
    const at = preloads.get(backgroundKey(queryClient, ref));
    return at !== undefined && now - at < CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS;
  });
}

function rememberBackgroundPreload(queryClient: QueryClient, refs: readonly string[], now: number) {
  const preloads = backgroundPreloads(queryClient);
  for (const [key, at] of preloads) if (now - at >= CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS) preloads.delete(key);
  for (const ref of refs) preloads.set(backgroundKey(queryClient, ref), now);
}

export function rememberIssueChatBackgroundWarm(
  queryClient: QueryClient,
  refs: readonly (string | null | undefined)[],
  now = Date.now(),
) {
  const valid = refs.filter((ref): ref is string => Boolean(ref));
  if (valid.length > 0) rememberBackgroundPreload(queryClient, valid, now);
}

function forgetBackgroundPreload(queryClient: QueryClient, refs: readonly string[]) {
  const preloads = backgroundPreloads(queryClient);
  for (const ref of refs) preloads.delete(backgroundKey(queryClient, ref));
}

function runInBackgroundQueue(queryClient: QueryClient, task: () => Promise<void>): Promise<void> {
  const previous = backgroundChains.get(queryClient);
  const next = (previous ? previous.then(task, task) : task()).finally(() => {
    if (backgroundChains.get(queryClient) === next) backgroundChains.delete(queryClient);
  });
  backgroundChains.set(queryClient, next);
  return next;
}

/** A task to preload: a ref, or its id with the identifier it may also be cached under. */
export type ChatBootstrapTarget = string | { id: string; identifier: string | null };

function targetRefs(target: ChatBootstrapTarget): string[] {
  if (typeof target === "string") return target ? [target] : [];
  const refs: string[] = [];
  if (target.id) refs.push(target.id);
  if (target.identifier && refKey(target.identifier) !== refKey(target.id)) refs.push(target.identifier);
  return refs;
}

function filterWantedTargets(
  queryClient: QueryClient,
  targets: readonly ChatBootstrapTarget[],
  options: { background?: boolean },
): Wanted[] {
  const now = Date.now();
  const deduped: Wanted[] = [];
  const seen = new Map<string, Wanted>();
  for (const target of targets) {
    const refs = targetRefs(target);
    if (!refs.length) continue;
    let existing: Wanted | undefined;
    for (const ref of refs) {
      const match = seen.get(refKey(ref));
      if (match) {
        existing = match;
        break;
      }
    }
    if (existing) {
      for (const ref of refs) {
        const key = refKey(ref);
        if (!seen.has(key)) {
          existing.refs.push(ref);
          seen.set(key, existing);
        }
      }
      continue;
    }
    const entry: Wanted = { ref: refs[0]!, refs: [...refs] };
    deduped.push(entry);
    for (const ref of refs) seen.set(refKey(ref), entry);
  }
  return deduped.filter(({ refs }) => {
    if (refs.some((ref) => currentEntry(queryClient, ref, now))) return false;
    if (hasFreshIssueChatFirstFrame(queryClient, refs, now)) return false;
    if (options.background && preloadedInBackgroundRecently(queryClient, refs, now)) return false;
    return true;
  });
}

export function hasBackgroundChatBootstrapWork(
  queryClient: QueryClient,
  targets: readonly ChatBootstrapTarget[],
): boolean {
  return filterWantedTargets(queryClient, targets, { background: true }).length > 0;
}

async function executeWantedChunks(
  queryClient: QueryClient,
  companyId: string,
  ordered: readonly Wanted[],
  options: { signal?: AbortSignal; background?: boolean },
) {
  let remaining = [...ordered];
  let chunkIndex = 0;
  while (remaining.length > 0) {
    if (options.signal?.aborted) return;
    if (chunkIndex > 0) {
      const now = Date.now();
      remaining = remaining.filter(({ refs }) => {
        if (refs.some((ref) => currentEntry(queryClient, ref, now))) return false;
        if (hasFreshIssueChatFirstFrame(queryClient, refs, now)) return false;
        if (options.background && preloadedInBackgroundRecently(queryClient, refs, now)) return false;
        return true;
      });
      if (remaining.length === 0) return;
    }
    const chunk = remaining.slice(0, ISSUE_CHAT_BOOTSTRAP_MAX_IDS);
    remaining = remaining.slice(chunk.length);
    chunkIndex += 1;
    if (options.background) rememberBackgroundPreload(queryClient, chunk.flatMap((target) => target.refs), Date.now());
    await startChunk(queryClient, companyId, chunk, { background: options.background });
    // A failed or partial answer leaves those tasks cold: the next preload may retry them.
    if (options.background) {
      for (const target of chunk) {
        if (!hasFreshIssueChatFirstFrame(queryClient, target.refs)) forgetBackgroundPreload(queryClient, target.refs);
      }
    }
  }
}

function collectCoordinatedBackgroundTargets(
  queryClient: QueryClient,
  sources: Iterable<BackgroundWarmupSource>,
): Wanted[] {
  const pageRaw: ChatBootstrapTarget[] = [];
  const sidebarRaw: ChatBootstrapTarget[] = [];
  for (const source of sources) {
    const targets = source.getTargets();
    if (source.priority === "page") pageRaw.push(...targets);
    else sidebarRaw.push(...targets);
  }
  const pageWanted = filterWantedTargets(queryClient, pageRaw, { background: true });
  const sidebarWanted = filterWantedTargets(queryClient, sidebarRaw, { background: true });
  const combined: Wanted[] = [];
  const seen = new Map<string, Wanted>();
  const tryAdd = (candidate: Wanted) => {
    if (combined.length >= CHAT_BOOTSTRAP_PRELOAD_LIMIT) return;
    for (const ref of candidate.refs) {
      const existing = seen.get(refKey(ref));
      if (existing) {
        for (const alias of candidate.refs) {
          const key = refKey(alias);
          if (!seen.has(key)) {
            existing.refs.push(alias);
            seen.set(key, existing);
          }
        }
        return;
      }
    }
    const entry: Wanted = { ref: candidate.ref, refs: [...candidate.refs] };
    combined.push(entry);
    for (const ref of entry.refs) seen.set(refKey(ref), entry);
  };
  const maxLen = Math.max(pageWanted.length, sidebarWanted.length);
  for (let index = 0; index < maxLen && combined.length < CHAT_BOOTSTRAP_PRELOAD_LIMIT; index += 1) {
    if (index < pageWanted.length) tryAdd(pageWanted[index]!);
    if (index < sidebarWanted.length) tryAdd(sidebarWanted[index]!);
  }
  return combined;
}

function runSerializedBackgroundBootstrap(
  queryClient: QueryClient,
  companyId: string,
  resolveWanted: () => readonly Wanted[],
  signal?: AbortSignal,
): Promise<void> {
  return runInBackgroundQueue(queryClient, async () => {
    if (signal?.aborted) return;
    const ordered = resolveWanted();
    if (ordered.length === 0) return;
    await executeWantedChunks(queryClient, companyId, ordered, {
      signal,
      background: true,
    });
  });
}

/**
 * Coordinate background chat-bootstrap warmups across mounted sources (such as
 * a page task list and the sidebar's Recents) for the same company. Sources
 * mounted during the same settle window coalesce into one `chat-bootstrap`
 * request capped at `CHAT_BOOTSTRAP_PRELOAD_LIMIT` tasks instead of firing
 * overlapping requests. Returns an unregister cleanup function.
 */
export function scheduleBackgroundIssueChatBootstrap(
  queryClient: QueryClient,
  source: BackgroundWarmupSource,
): () => void {
  let byCompany = backgroundWarmups.get(queryClient);
  if (!byCompany) backgroundWarmups.set(queryClient, byCompany = new Map());
  let state = byCompany.get(source.companyId);
  if (!state) {
    state = { sources: new Set(), cancelSettle: null, controllers: new Set() };
    byCompany.set(source.companyId, state);
    activeBackgroundWarmupStates.add(state);
  }
  state.sources.add(source);
  if (!state.cancelSettle) {
    const companyId = source.companyId;
    const currentState = state;
    currentState.cancelSettle = whenPageSettles(queryClient, () => {
      currentState.cancelSettle = null;
      if (currentState.sources.size === 0) return;
      const controller = new AbortController();
      currentState.controllers.add(controller);
      void runSerializedBackgroundBootstrap(
        queryClient,
        companyId,
        () => (currentState.sources.size === 0 ? [] : collectCoordinatedBackgroundTargets(queryClient, currentState.sources)),
        controller.signal,
      ).finally(() => {
        currentState.controllers.delete(controller);
      });
    });
  }
  return () => {
    state!.sources.delete(source);
    if (state!.sources.size > 0) return;
    state!.cancelSettle?.();
    state!.cancelSettle = null;
    for (const controller of state!.controllers) controller.abort();
    state!.controllers.clear();
    activeBackgroundWarmupStates.delete(state!);
    byCompany?.delete(source.companyId);
  };
}

/**
 * Load the bootstrap for these tasks in requests of at most ten, one request
 * at a time, and seed the cache as each one arrives. Tasks loading, loaded
 * within `ISSUE_CHAT_BOOTSTRAP_FRESH_MS`, or whose first frame is already cached
 * and fresh are skipped.
 *
 * `signal` stops later requests, never one in flight: a click that unmounts
 * the list must still be able to use the answer for the task it opens.
 * `background` (a list's preload) also skips tasks it preloaded within
 * `CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS` and serializes behind any in-flight
 * background bootstrap on the same `QueryClient`.
 */
export async function loadIssueChatBootstraps(
  queryClient: QueryClient,
  companyId: string,
  targets: readonly ChatBootstrapTarget[],
  options: { signal?: AbortSignal; background?: boolean } = {},
) {
  if (options.background) {
    return runSerializedBackgroundBootstrap(
      queryClient,
      companyId,
      () => filterWantedTargets(queryClient, targets, { background: true }),
      options.signal,
    );
  }
  const ordered = filterWantedTargets(queryClient, targets, options);
  if (ordered.length === 0) return;
  await executeWantedChunks(queryClient, companyId, ordered, options);
}

/** Set by the inline script; `startedAt` is the request's `Date.now()`. */
type EarlyChatBootstrap = { ref: string; startedAt?: number; promise: Promise<ChatBootstrapItem | null> };

/** Payload returned by `GET /api/companies/by-prefix/:prefix/chats/:agentRef/bootstrap`. */
export type EarlyAgentChatBootstrapPayload = {
  companyId: string;
  userId: string;
  agentRef: string;
  agent: Agent;
  chat: Issue | null;
  bootstrap: ChatBootstrapItem | null;
};

/** Set by the inline script on a hard load of `/:companyPrefix/chats/:agentRef`. */
type EarlyAgentChatBootstrap = {
  prefix: string;
  agentRef: string;
  startedAt?: number;
  promise: Promise<EarlyAgentChatBootstrapPayload | null>;
};

type AdoptedAgentChatBootstrap = {
  prefix: string;
  agentRef: string;
  owner: Owner;
  startedAt: number;
  settledAt?: number;
  payload: EarlyAgentChatBootstrapPayload | null;
  promise: Promise<EarlyAgentChatBootstrapPayload | null>;
};

export type AdoptedAgentChatBootstrapHandle = {
  payload: EarlyAgentChatBootstrapPayload | null;
  settled: boolean;
  promise: Promise<EarlyAgentChatBootstrapPayload | null>;
};

let adoptedAgentChatBootstrap: AdoptedAgentChatBootstrap | null = null;

function agentChatBootstrapOwnerMatches(
  adopted: AdoptedAgentChatBootstrap,
  currentAccount: string | null | undefined,
  payloadUserId?: string | null,
): boolean {
  if (currentAccount === null) {
    adopted.owner.revoked = true;
    return false;
  }
  if (!ownerMatches(adopted.owner, currentAccount)) return false;
  if (payloadUserId && currentAccount !== undefined && currentAccount !== payloadUserId) {
    adopted.owner.revoked = true;
    return false;
  }
  return true;
}

function isValidEarlyAgentChatPayload(value: unknown): value is EarlyAgentChatBootstrapPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<EarlyAgentChatBootstrapPayload>;
  if (
    typeof candidate.companyId !== "string" || !candidate.companyId ||
    typeof candidate.userId !== "string" || !candidate.userId ||
    typeof candidate.agentRef !== "string" || !candidate.agentRef ||
    !candidate.agent || typeof candidate.agent !== "object" ||
    typeof candidate.agent.id !== "string" || !candidate.agent.id ||
    candidate.agent.companyId !== candidate.companyId
  ) {
    return false;
  }
  if (candidate.chat !== null && candidate.chat !== undefined) {
    if (
      typeof candidate.chat !== "object" ||
      typeof candidate.chat.id !== "string" || !candidate.chat.id ||
      candidate.chat.companyId !== candidate.companyId ||
      (candidate.chat.conversationUserId ?? null) !== candidate.userId
    ) {
      return false;
    }
  }
  return true;
}

function consumeGlobalEarlyAgentChatBootstrap(queryClient: QueryClient): AdoptedAgentChatBootstrap | null {
  if (typeof window === "undefined") return adoptedAgentChatBootstrap;
  const holder = window as unknown as Record<string, EarlyAgentChatBootstrap | undefined>;
  const early = holder[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
  if (!early) return adoptedAgentChatBootstrap;
  delete holder[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
  if (typeof early.prefix !== "string" || !early.prefix || typeof early.agentRef !== "string" || !early.agentRef) {
    return adoptedAgentChatBootstrap;
  }
  const startedAt = typeof early.startedAt === "number" ? early.startedAt : Date.now();
  if (Date.now() - startedAt >= ISSUE_CHAT_BOOTSTRAP_FRESH_MS) return null;
  if (sessionAccount(queryClient) === null) return null;
  const owner = newOwner(queryClient);
  const adopted: AdoptedAgentChatBootstrap = {
    prefix: early.prefix.toUpperCase(),
    agentRef: early.agentRef,
    owner,
    startedAt,
    payload: null,
    promise: Promise.resolve(null),
  };
  adopted.promise = Promise.resolve(early.promise).then((raw) => {
    adopted.settledAt = Date.now();
    if (Date.now() - startedAt >= ISSUE_CHAT_BOOTSTRAP_FRESH_MS) return null;
    if (!isValidEarlyAgentChatPayload(raw)) return null;
    if (!agentChatBootstrapOwnerMatches(adopted, sessionAccount(queryClient), raw.userId)) return null;
    adopted.payload = raw;
    const chat = raw.chat ?? null;
    if (chat && raw.bootstrap?.issue?.id === chat.id && raw.bootstrap.issue.companyId === raw.companyId) {
      if (seedIssueChatBootstrap(queryClient, raw.bootstrap, { companyId: raw.companyId, requestedAt: startedAt })) {
        const aliases = [chat.id, chat.identifier].filter((r): r is string => !!r);
        rememberBackgroundPreload(queryClient, aliases, Date.now());
        track(queryClient, aliases, owner, startedAt, Promise.resolve(raw.bootstrap));
      }
    }
    const detailKey = queryKeys.agentChats.detail(raw.companyId, raw.userId, raw.agent.id);
    const existingDetail = queryClient.getQueryState(detailKey);
    if (!existingDetail || (existingDetail.data === undefined && !existingDetail.isInvalidated)) {
      queryClient.setQueryData<Issue | null>(detailKey, chat);
    }
    return raw;
  }, () => {
    adopted.settledAt = Date.now();
    return null;
  });
  adoptedAgentChatBootstrap = adopted;
  return adopted;
}

/**
 * Return the in-flight or settled early agent-chat bootstrap started by the
 * inline `<head>` script for `/:companyPrefix/chats/:agentRef`, when it still
 * matches the active route and signed-in account.
 */
export function getAdoptedEarlyAgentChatBootstrap(
  queryClient: QueryClient,
  companyPrefix: string | null | undefined,
  agentRef: string | null | undefined,
): AdoptedAgentChatBootstrapHandle | null {
  const adopted = consumeGlobalEarlyAgentChatBootstrap(queryClient);
  if (!adopted || !agentRef) return null;
  const now = Date.now();
  if (now - adopted.startedAt >= ISSUE_CHAT_BOOTSTRAP_FRESH_MS) {
    if (adoptedAgentChatBootstrap === adopted) adoptedAgentChatBootstrap = null;
    return null;
  }
  if (companyPrefix && adopted.prefix !== companyPrefix.toUpperCase()) return null;
  if (refKey(adopted.agentRef) !== refKey(agentRef)) return null;
  if (!agentChatBootstrapOwnerMatches(adopted, sessionAccount(queryClient), adopted.payload?.userId)) {
    return null;
  }
  return {
    payload: adopted.payload,
    settled: adopted.settledAt !== undefined,
    promise: adopted.promise,
  };
}

/**
 * Adopt the fetch the page's inline script started on a hard load of this task
 * (see `vite-issue-detail-preload`), so the first answer needs no new request.
 */
function adoptEarlyChatBootstrap(queryClient: QueryClient, companyId: string | null | undefined, ref: string) {
  if (typeof window === "undefined") return false;
  const holder = window as unknown as Record<string, EarlyChatBootstrap | undefined>;
  const early = holder[EARLY_CHAT_BOOTSTRAP_GLOBAL];
  if (!early || refKey(early.ref) !== refKey(ref)) return false;
  delete holder[EARLY_CHAT_BOOTSTRAP_GLOBAL];
  // Staleness counts from when the server could last have read the task.
  const startedAt = typeof early.startedAt === "number" ? early.startedAt : Date.now();
  // A page that took this long to start reads the task itself.
  if (Date.now() - startedAt >= ISSUE_CHAT_BOOTSTRAP_FRESH_MS) return false;
  const owner = newOwner(queryClient);
  track(queryClient, [ref], owner, startedAt, early.promise.then((item) => {
    // The answer belongs to the account that loaded the page.
    if (!item?.issue || !ownerMatches(owner, sessionAccount(queryClient))) return undefined;
    // The route's task is the one the page opens; a known company must match it.
    const ownerCompanyId = companyId ?? item.issue.companyId;
    if (!seedIssueChatBootstrap(queryClient, item, { companyId: ownerCompanyId, requestedAt: startedAt })) return undefined;
    rememberBackgroundPreload(queryClient, [ref, item.issue.id, item.issue.identifier].filter((r): r is string => !!r), Date.now());
    return item;
  }, () => undefined));
  return true;
}

/**
 * At app start, adopt the bootstrap a hard load of a task URL started, so
 * every reader of that task's chat shares it, including ones that start before
 * the task page mounts. A task the saved read cache restored is also known by
 * its id and identifier. Starts no request of its own.
 */
export function adoptHardLoadChatBootstrap(queryClient: QueryClient) {
  if (typeof window === "undefined") return;
  consumeGlobalEarlyAgentChatBootstrap(queryClient);
  const early = (window as unknown as Record<string, EarlyChatBootstrap | undefined>)[EARLY_CHAT_BOOTSTRAP_GLOBAL];
  if (!early?.ref || currentEntry(queryClient, early.ref)) return;
  const restored = queryClient.getQueryData<{ id?: unknown; identifier?: unknown; companyId?: unknown }>([...queryKeys.issues.detail(early.ref), "core"]);
  const companyId = typeof restored?.companyId === "string" ? restored.companyId : null;
  if (!adoptEarlyChatBootstrap(queryClient, companyId, early.ref)) return;
  const entry = currentEntry(queryClient, early.ref);
  for (const alias of [restored?.id, restored?.identifier]) {
    if (entry && typeof alias === "string" && alias && !currentEntry(queryClient, alias)) entries.set(refKey(alias), entry);
  }
}

/**
 * The single-task route, for a task whose company the caller does not know
 * (a link's open intent). The task's own company owns the answer.
 */
function startSingle(queryClient: QueryClient, ref: string, refs: readonly string[] = [ref]) {
  const requestedAt = Date.now();
  const owner = newOwner(queryClient);
  const path = `/issues/${encodeURIComponent(ref)}/chat-bootstrap`;
  track(queryClient, refs, owner, requestedAt, Promise.resolve().then(() => api.get<ChatBootstrapItem>(path, { cache: "no-store" })).then((item) => {
    if (!item?.issue || !ownerMatches(owner, sessionAccount(queryClient))) return undefined;
    if (!seedIssueChatBootstrap(queryClient, item, { companyId: item.issue.companyId, requestedAt })) return undefined;
    rememberBackgroundPreload(queryClient, [ref, item.issue.id, item.issue.identifier].filter((r): r is string => !!r), Date.now());
    return item;
  }, () => undefined));
}

/**
 * Start a single-task bootstrap for a cold open or an open intent, unless one
 * is loading, loaded recently, or the task's first frame is cached and fresh.
 * A task whose only request is a background preload of several tasks, still
 * loading, gets its own request. Without a company it uses the single-task route. Resolves when the task's
 * bootstrap (new or already loading) settles; it never rejects.
 *
 * `aliases` are other refs the caller already knows the task by (a restored
 * task's id or navigation header seed): reads keyed by them share the request
 * immediately while it is loading.
 */
export function startIssueChatBootstrap(
  queryClient: QueryClient,
  companyId: string | null | undefined,
  ref: string | null | undefined,
  aliases: readonly (string | null | undefined)[] = [],
): Promise<unknown> {
  if (!ref) return Promise.resolve();
  const knownRefs = collectKnownBootstrapAliases(queryClient, ref, aliases);
  const settled = () => {
    const entry = knownRefs.map((candidate) => currentEntry(queryClient, candidate)).find(Boolean);
    if (!entry) return Promise.resolve();
    for (const alias of knownRefs) if (alias && !currentEntry(queryClient, alias)) entries.set(refKey(alias), entry);
    return entry.promise;
  };
  const existing = knownRefs.map((candidate) => currentEntry(queryClient, candidate)).find(Boolean);
  // A task being opened must not wait for the rest of a background preload
  // (Recents or a list reads ten tasks in one request): it is read on its own,
  // and its reads share that answer instead. The preload's later answer only
  // fills what is still empty.
  if (existing?.batched && existing.settledAt === undefined) {
    if (companyId) void startChunk(queryClient, companyId, [{ ref, refs: knownRefs }]);
    else startSingle(queryClient, ref, knownRefs);
    const single = currentEntry(queryClient, ref);
    if (single && single !== existing) {
      for (const [key, value] of entries) if (value === existing) entries.set(key, single);
    }
    return settled();
  }
  if (existing) return settled();
  if (adoptEarlyChatBootstrap(queryClient, companyId, ref)) return settled();
  if (companyId) {
    if (!hasFreshIssueChatFirstFrame(queryClient, knownRefs)) {
      void startChunk(queryClient, companyId, [{ ref, refs: knownRefs }]);
    }
    return settled();
  }
  if (hasFreshIssueChatFirstFrame(queryClient, knownRefs)) return Promise.resolve();
  startSingle(queryClient, ref, knownRefs);
  return settled();
}

type InFlightFallback<T = unknown> = {
  promise: Promise<T>;
  controller: AbortController;
  subscribers: number;
  keys: string[];
};

let inFlightFallbacks = new WeakMap<QueryClient, Map<string, InFlightFallback>>();

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && (error as { name?: unknown }).name === "AbortError";
}

function shouldCoalesceFallbackKey(key: QueryKey): boolean {
  return key.length >= 3 && key[0] === "issues" && (key[1] === "live-runs" || key[1] === "active-run");
}

function fallbackSliceKey(key: QueryKey, aliasKeys: ReadonlySet<string>): string {
  const normalized = key.map((part) => (typeof part === "string" && aliasKeys.has(refKey(part)) ? "__ref__" : part));
  return JSON.stringify(normalized);
}

function getFallbackMap(queryClient: QueryClient): Map<string, InFlightFallback> {
  let map = inFlightFallbacks.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightFallbacks.set(queryClient, map);
  }
  return map;
}

function invokeFallbackRead<T>(
  queryClient: QueryClient,
  key: QueryKey,
  ref: string,
  read: (options?: { signal?: AbortSignal }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (!shouldCoalesceFallbackKey(key)) {
    return signal ? read({ signal }) : read();
  }
  return coalesceFallbackRead(queryClient, key, ref, read, signal, false);
}

function coalesceFallbackRead<T>(
  queryClient: QueryClient,
  key: QueryKey,
  ref: string,
  read: (options?: { signal?: AbortSignal }) => Promise<T>,
  signal: AbortSignal | undefined,
  retriedAfterPeerAbort: boolean,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  const knownRefs = collectKnownBootstrapAliases(queryClient, ref, []);
  const aliasKeys = new Set(knownRefs.map(refKey));
  const slice = fallbackSliceKey(key, aliasKeys);
  const account = sessionAccount(queryClient) ?? "";
  const lookupKeys = [...aliasKeys].map((aliasKey) => `${account}:${slice}:${aliasKey}`);
  const map = getFallbackMap(queryClient);

  let inFlight: InFlightFallback<T> | undefined;
  for (const lookupKey of lookupKeys) {
    const existing = map.get(lookupKey) as InFlightFallback<T> | undefined;
    if (existing) {
      inFlight = existing;
      break;
    }
  }

  const cleanupEntry = (target: InFlightFallback<T>) => {
    for (const lookupKey of target.keys) {
      if (map.get(lookupKey) === target) map.delete(lookupKey);
    }
  };

  const startedByCaller = !inFlight;
  if (!inFlight) {
    const controller = new AbortController();
    const created: InFlightFallback<T> = {
      promise: Promise.resolve() as Promise<T>,
      controller,
      subscribers: 0,
      keys: [...lookupKeys],
    };
    let rawPromise: Promise<T>;
    try {
      rawPromise = read({ signal: controller.signal });
    } catch (error) {
      rawPromise = Promise.reject(error);
    }
    const promise = rawPromise.finally(() => cleanupEntry(created));
    // Prevent unhandled rejection when all subscribers abort before the underlying promise settles.
    void promise.catch(() => undefined);
    created.promise = promise;
    for (const lookupKey of lookupKeys) map.set(lookupKey, created);
    inFlight = created;
  } else {
    for (const lookupKey of lookupKeys) {
      if (!map.has(lookupKey)) {
        map.set(lookupKey, inFlight);
        inFlight.keys.push(lookupKey);
      }
    }
  }

  inFlight.subscribers += 1;
  const activeEntry = inFlight;

  const recoverIfPeerAborted = (error: unknown): Promise<T> => {
    // If a joined peer's own closure signal aborted the shared fetch while this
    // subscriber is still active, retry once with this subscriber's own read.
    if (!startedByCaller && !retriedAfterPeerAbort && !signal?.aborted && isAbortError(error)) {
      cleanupEntry(activeEntry);
      return coalesceFallbackRead(queryClient, key, ref, read, signal, true);
    }
    return Promise.reject(error);
  };

  if (!signal) {
    return activeEntry.promise.catch(recoverIfPeerAborted);
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
      if (activeEntry.subscribers === 0) {
        cleanupEntry(activeEntry);
        activeEntry.controller.abort(signal.reason);
      }
      reject(createAbortError(signal.reason));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    activeEntry.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        recoverIfPeerAborted(error).then(resolve, reject);
      },
    );
  });
}

function awaitBootstrapEntry(
  promise: Promise<ChatBootstrapItem | undefined>,
  signal?: AbortSignal,
): Promise<ChatBootstrapItem | undefined | "stalled"> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<ChatBootstrapItem | undefined | "stalled">((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve("stalled");
    }, CHAT_BOOTSTRAP_SHARE_DEADLINE_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * For a task page's first read of `key`: when this account's bootstrap for
 * the task is loading or just arrived, use its part of the answer instead of
 * sending another request. A key that already holds data read in this
 * document is being refreshed (after a write, an invalidation or a poll), so
 * it always asks the server. Data restored from the saved read cache has not
 * been read yet: its first revalidation shares the bootstrap like an empty key.
 * Falls back to the normal read when there is no bootstrap, or it lacks the task.
 * Concurrent fallback reads for `live-runs` and `active-run` (across identifier
 * and UUID aliases) coalesce onto a single in-flight request with shared abort
 * reference counting; receipt-sensitive slices (such as `comment-inputs` and
 * `work-products`) always bypass coalescing.
 */
export async function readFromIssueChatBootstrap<T>(
  queryClient: QueryClient,
  key: QueryKey,
  ref: string,
  pick: (item: ChatBootstrapItem) => T | undefined,
  read: (options?: { signal?: AbortSignal }) => Promise<T>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  if (options?.signal?.aborted) {
    throw createAbortError(options.signal.reason);
  }
  if (queryClient.getQueryData(key) !== undefined && !isRestoredSavedRead(queryClient, key)) {
    return invokeFallbackRead(queryClient, key, ref, read, options?.signal);
  }
  let entry = currentEntry(queryClient, ref);
  if (!entry) {
    for (const candidate of collectKnownBootstrapAliases(queryClient, ref, [])) {
      entry = currentEntry(queryClient, candidate);
      if (entry) break;
    }
  }
  // Only share an answer that is still loading or a moment old.
  if (entry && (entry.settledAt === undefined || Date.now() - entry.settledAt < SHARE_WINDOW_MS)) {
    const answer = await awaitBootstrapEntry(entry.promise, options?.signal);
    if (answer === "stalled") {
      // Later reads (and Retry) go to the server instead of the stuck request.
      forget(entry);
      return invokeFallbackRead(queryClient, key, ref, read, options?.signal);
    }
    const item = answer;
    const value = item ? pick(item) : undefined;
    if (value !== undefined) return value;
  }
  return invokeFallbackRead(queryClient, key, ref, read, options?.signal);
}

/** Whether two sorted id lists are the same set. */
export function sameIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** Test seam. */
export function resetIssueChatBootstrapsForTest() {
  entries.clear();
  adoptedAgentChatBootstrap = null;
  inFlightFallbacks = new WeakMap();
  backgroundPreloadedAt = new WeakMap();
  backgroundChains = new WeakMap();
  for (const state of activeBackgroundWarmupStates) {
    state.cancelSettle?.();
    state.cancelSettle = null;
    for (const controller of state.controllers) controller.abort();
    state.controllers.clear();
    state.sources.clear();
  }
  activeBackgroundWarmupStates.clear();
  backgroundWarmups = new WeakMap();
  pendingOwners.clear();
  stopWatchingSession?.();
  stopWatchingSession = null;
}

/** Test seam: how many refs hold an entry. */
export function issueChatBootstrapEntryCountForTest() {
  return entries.size;
}

import type { QueryClient } from "@tanstack/react-query";
import type { Agent, Issue } from "@paperclipai/shared";
import { classifyError } from "@/api/errors";
import { hasUnverifiedSession } from "@/lib/cached-session";
import { refKey } from "@/lib/issue-alias-cache";
import { EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL } from "@/lib/issue-detail-preload-events";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS, type IssueChatBootstrapEntry } from "@/lib/issueChatBootstrapCache";
import { failClosedPersistedSession, isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";

/** Payload returned by `GET /api/companies/by-prefix/:prefix/chats/:agentRef/bootstrap`. */
export type EarlyAgentChatBootstrapPayload = {
  companyId: string;
  userId: string;
  agentRef: string;
  agent: Agent;
  chat: Issue | null;
  bootstrap: IssueChatBootstrapEntry | null;
};

/** Non-ok 401/403 marker preserved by the inline `<head>` bootstrap script. */
export type EarlyAgentChatBootstrapAuthRefusal = {
  __earlyBootstrapHttpStatus: 401 | 403;
};

/** Set by the inline script on a hard load of `/:companyPrefix/chats/:agentRef`. */
type EarlyAgentChatBootstrap = {
  prefix: string;
  agentRef: string;
  startedAt?: number;
  promise: Promise<EarlyAgentChatBootstrapPayload | EarlyAgentChatBootstrapAuthRefusal | null>;
};

type Owner = { account: string | null | undefined; revoked: boolean };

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

export type SeedEarlyIssueBootstrapFn = (
  queryClient: QueryClient,
  companyId: string,
  item: IssueChatBootstrapEntry,
  startedAt: number,
  userId?: string,
) => boolean;

let adoptedAgentChatBootstrap: AdoptedAgentChatBootstrap | null = null;
const pendingOwners = new Set<Owner>();
let stopWatchingSession: (() => void) | null = null;

function sessionAccount(queryClient: QueryClient): string | null | undefined {
  const session = queryClient.getQueryState<{ user?: { id?: unknown } | null } | null>(queryKeys.auth.session)?.data;
  if (session === undefined) return undefined;
  return typeof session?.user?.id === "string" ? session.user.id : null;
}

function bindOwner(owner: Owner, current: string | null | undefined): boolean {
  if (owner.revoked) return false;
  if (current === null) {
    owner.revoked = true;
    return false;
  }
  if (owner.account !== undefined) return owner.account === current;
  if (current === undefined) return true;
  owner.account = current;
  return true;
}

function newOwner(queryClient: QueryClient): Owner {
  const owner: Owner = { account: sessionAccount(queryClient), revoked: false };
  if (owner.account === null) {
    owner.revoked = true;
    return owner;
  }
  if (owner.account !== undefined) return owner;
  pendingOwners.add(owner);
  stopWatchingSession ??= queryClient.getQueryCache().subscribe(() => {
    const current = sessionAccount(queryClient);
    if (current === undefined) return;
    for (const pending of pendingOwners) bindOwner(pending, current);
    pendingOwners.clear();
    stopWatchingSession?.();
    stopWatchingSession = null;
  });
  return owner;
}

function agentChatBootstrapOwnerMatches(
  adopted: AdoptedAgentChatBootstrap,
  currentAccount: string | null | undefined,
  payloadUserId?: string | null,
): boolean {
  if (!bindOwner(adopted.owner, currentAccount)) return false;
  if (payloadUserId && currentAccount !== undefined && currentAccount !== payloadUserId) {
    adopted.owner.revoked = true;
    return false;
  }
  return true;
}

function isEarlyAgentChatAuthRefusal(value: unknown): value is EarlyAgentChatBootstrapAuthRefusal {
  if (!value || typeof value !== "object") return false;
  const status = (value as { __earlyBootstrapHttpStatus?: unknown }).__earlyBootstrapHttpStatus;
  return status === 401 || status === 403;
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

export function consumeGlobalEarlyAgentChatBootstrap(
  queryClient: QueryClient,
  seedIssueBootstrap: SeedEarlyIssueBootstrapFn,
): AdoptedAgentChatBootstrap | null {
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
    if (isEarlyAgentChatAuthRefusal(raw)) {
      adopted.owner.revoked = true;
      if (hasUnverifiedSession(queryClient)) {
        failClosedPersistedSession(queryClient);
      }
      return null;
    }
    if (Date.now() - startedAt >= ISSUE_CHAT_BOOTSTRAP_FRESH_MS) return null;
    if (!isValidEarlyAgentChatPayload(raw)) return null;
    const currentAccount = sessionAccount(queryClient);
    if (!agentChatBootstrapOwnerMatches(adopted, currentAccount, raw.userId)) {
      if (currentAccount && currentAccount !== raw.userId && hasUnverifiedSession(queryClient)) {
        failClosedPersistedSession(queryClient);
      }
      return null;
    }
    adopted.payload = raw;
    const chat = raw.chat ?? null;
    if (chat && raw.bootstrap?.issue?.id === chat.id && raw.bootstrap.issue.companyId === raw.companyId) {
      seedIssueBootstrap(queryClient, raw.companyId, raw.bootstrap, startedAt, raw.userId);
    }
    const detailKey = queryKeys.agentChats.detail(raw.companyId, raw.userId, raw.agent.id);
    const existingDetail = queryClient.getQueryState(detailKey);
    if (
      !existingDetail ||
      (isRestoredSavedRead(queryClient, detailKey) && existingDetail.fetchStatus !== "fetching") ||
      (existingDetail.data === undefined && !existingDetail.isInvalidated)
    ) {
      queryClient.setQueryData<Issue | null>(detailKey, chat);
    }
    return raw;
  }, (error) => {
    adopted.settledAt = Date.now();
    if (["auth", "forbidden"].includes(classifyError(error))) {
      adopted.owner.revoked = true;
      if (hasUnverifiedSession(queryClient)) {
        failClosedPersistedSession(queryClient);
      }
    }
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
export function readAdoptedEarlyAgentChatBootstrap(
  queryClient: QueryClient,
  companyPrefix: string | null | undefined,
  agentRef: string | null | undefined,
  seedIssueBootstrap: SeedEarlyIssueBootstrapFn,
): AdoptedAgentChatBootstrapHandle | null {
  const adopted = consumeGlobalEarlyAgentChatBootstrap(queryClient, seedIssueBootstrap);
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
 * Await an early agent-chat bootstrap with a hard deadline and optional abort
 * signal so a stalled early fetch never blocks normal chat loading.
 */
export function awaitEarlyAgentChatBootstrap(
  promise: Promise<EarlyAgentChatBootstrapPayload | null>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<EarlyAgentChatBootstrapPayload | null | "stalled"> {
  if (signal?.aborted) {
    const reason = signal.reason;
    return Promise.reject(
      reason instanceof Error
        ? reason
        : typeof DOMException !== "undefined"
          ? new DOMException("The operation was aborted.", "AbortError")
          : Object.assign(new Error("The operation was aborted."), { name: "AbortError" }),
    );
  }
  return new Promise<EarlyAgentChatBootstrapPayload | null | "stalled">((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const reason = signal?.reason;
      reject(
        reason instanceof Error
          ? reason
          : typeof DOMException !== "undefined"
            ? new DOMException("The operation was aborted.", "AbortError")
            : Object.assign(new Error("The operation was aborted."), { name: "AbortError" }),
      );
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve("stalled");
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(null);
      },
    );
  });
}

export function getInFlightEarlyAgentChatBootstrap(): {
  prefix: string;
  agentRef: string;
  startedAt: number;
  promise: Promise<EarlyAgentChatBootstrapPayload | null>;
} | null {
  const adopted = adoptedAgentChatBootstrap;
  if (!adopted || adopted.settledAt !== undefined || adopted.owner.revoked) return null;
  if (Date.now() - adopted.startedAt >= ISSUE_CHAT_BOOTSTRAP_FRESH_MS) return null;
  return {
    prefix: adopted.prefix,
    agentRef: adopted.agentRef,
    startedAt: adopted.startedAt,
    promise: adopted.promise,
  };
}

export function getInFlightEarlyAgentChatBootstrapPromise(): Promise<EarlyAgentChatBootstrapPayload | null> | null {
  return getInFlightEarlyAgentChatBootstrap()?.promise ?? null;
}

export function hasActiveEarlyAgentChatBootstrap(): boolean {
  const adopted = adoptedAgentChatBootstrap;
  if (!adopted || adopted.owner.revoked) return false;
  return Date.now() - adopted.startedAt < ISSUE_CHAT_BOOTSTRAP_FRESH_MS;
}

export function getAdoptedEarlyAgentChatIssueAliases(): string[] {
  const adopted = adoptedAgentChatBootstrap;
  if (!adopted || adopted.owner.revoked || !adopted.payload?.chat) return [];
  if (Date.now() - adopted.startedAt >= ISSUE_CHAT_BOOTSTRAP_FRESH_MS) return [];
  const { chat, bootstrap } = adopted.payload;
  return [bootstrap?.ref, chat.id, chat.identifier].filter((ref): ref is string => Boolean(ref));
}

export function resetEarlyAgentChatBootstrapForTest() {
  adoptedAgentChatBootstrap = null;
  pendingOwners.clear();
  stopWatchingSession?.();
  stopWatchingSession = null;
}

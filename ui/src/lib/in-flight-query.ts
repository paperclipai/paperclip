import type { QueryClient } from "@tanstack/react-query";
import { collectKnownBootstrapAliases, refKey } from "./issue-alias-cache";
import { isRestoredSavedRead } from "./persisted-query-cache";
import { queryKeys } from "./queryKeys";

export interface QuerySessionOwner {
  account: string | null | undefined;
  revoked: boolean;
}

export function getQuerySessionAccount(queryClient: QueryClient): string | null | undefined {
  const session = queryClient.getQueryState<{ user?: { id?: unknown } | null } | null>(queryKeys.auth.session)?.data;
  if (session === undefined) return undefined;
  return typeof session?.user?.id === "string" ? session.user.id : null;
}

export function captureQuerySessionOwner(queryClient: QueryClient): QuerySessionOwner {
  return {
    account: getQuerySessionAccount(queryClient),
    revoked: false,
  };
}

export function isQueryOwnerCurrent(queryClient: QueryClient, owner: QuerySessionOwner): boolean {
  if (owner.revoked) return false;
  const current = getQuerySessionAccount(queryClient);
  if (owner.account !== undefined) return owner.account === current;
  if (current === undefined) return true;
  if (current === null) {
    owner.revoked = true;
    return false;
  }
  owner.account = current;
  return true;
}

export function queryOwnerScopeKey(queryClient: QueryClient): string {
  const account = getQuerySessionAccount(queryClient);
  if (account === undefined) return "__pending__";
  if (account === null) return "__anon__";
  return account;
}

export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && (error as { name?: unknown }).name === "AbortError";
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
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
        reject(error);
      },
    );
  });
}

export function findFreshAliasQueryEntry<T>(
  queryClient: QueryClient,
  issueRef: string,
  keyForRef: (ref: string) => readonly unknown[],
  staleTimeMs: number,
  now: number,
  options?: {
    extraAliases?: readonly (string | null | undefined)[];
    getOriginUpdatedAt?: (data: T, dataUpdatedAt: number) => number;
  },
): { data: T; updatedAt: number } | undefined {
  const targetKey = refKey(issueRef);
  for (const alias of collectKnownBootstrapAliases(queryClient, issueRef, options?.extraAliases ?? [])) {
    if (refKey(alias) === targetKey) continue;
    const aliasKey = keyForRef(alias);
    const state = queryClient.getQueryState<T>(aliasKey);
    if (
      state === undefined ||
      state.data === undefined ||
      state.isInvalidated ||
      isRestoredSavedRead(queryClient, aliasKey)
    ) {
      continue;
    }
    const updatedAt = options?.getOriginUpdatedAt
      ? options.getOriginUpdatedAt(state.data, state.dataUpdatedAt)
      : state.dataUpdatedAt;
    if (now - updatedAt < staleTimeMs) {
      return { data: state.data, updatedAt };
    }
  }
  return undefined;
}

export function findFreshAliasQueryData<T>(
  queryClient: QueryClient,
  issueRef: string,
  keyForRef: (ref: string) => readonly unknown[],
  staleTimeMs: number,
  now: number,
): T | undefined {
  return findFreshAliasQueryEntry<T>(queryClient, issueRef, keyForRef, staleTimeMs, now)?.data;
}

export async function fetchWithAliasInFlightDedupe<T>(
  queryClient: QueryClient,
  inFlightMap: Map<string, Promise<T>>,
  issueRef: string,
  loader: () => Promise<T>,
  options?: {
    signal?: AbortSignal;
    extraAliases?: readonly (string | null | undefined)[];
    skipJoin?: boolean;
  },
): Promise<T> {
  const owner = captureQuerySessionOwner(queryClient);
  const scope = queryOwnerScopeKey(queryClient);
  const aliases = collectKnownBootstrapAliases(queryClient, issueRef, options?.extraAliases ?? []);
  const aliasKeys = [...new Set(aliases.map((alias) => `${scope}:${refKey(alias)}`))];

  if (!options?.skipJoin) {
    for (const aliasKey of aliasKeys) {
      const existing = inFlightMap.get(aliasKey);
      if (existing) {
        try {
          const shared = await awaitWithSignal(existing, options?.signal);
          if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
          return shared;
        } catch (error) {
          if (options?.signal?.aborted || !isAbortError(error) || !isQueryOwnerCurrent(queryClient, owner)) {
            throw error;
          }
        }
        break;
      }
    }
  }

  if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
  const rawRequest = loader().finally(() => {
    for (const aliasKey of aliasKeys) {
      if (inFlightMap.get(aliasKey) === rawRequest) inFlightMap.delete(aliasKey);
    }
  });
  for (const aliasKey of aliasKeys) {
    inFlightMap.set(aliasKey, rawRequest);
  }
  const result = await rawRequest;
  if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
  return result;
}

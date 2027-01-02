import type { PrincipalType } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

export const CACHE_INVALIDATION_PEER_TOPIC = "cache-invalidation" as const;

export const CACHE_INVALIDATION_SCOPES = [
  "company_memberships",
  "instance_user_roles",
  "principal_permission_grants",
  "auth_users",
  "auth_sessions",
  "assigned_mcp_tools",
  "company_secrets",
  "tool_applications",
  "tool_connections",
  "tool_profile_entries",
  "decisions",
  "cost_events",
  "agent_instructions",
  "plugins",
  "agent_interaction_permissions",
  "environment_leases",
] as const;

export type CacheInvalidationScope = (typeof CACHE_INVALIDATION_SCOPES)[number];

const VALID_SCOPES = new Set<string>(CACHE_INVALIDATION_SCOPES);
const MAX_ID_LENGTH = 256;
export const CACHE_INVALIDATION_MAX_TRACKED_ORIGINS = 256;
export const CACHE_INVALIDATION_SEQ_WINDOW = 256;
export const CACHE_INVALIDATION_MAX_STALE_ENVELOPE_AGE_MS = 60_000;

export type CacheInvalidationEvent = {
  scope: CacheInvalidationScope;
  companyId?: string;
  principalType?: PrincipalType;
  principalId?: string;
  userId?: string;
  agentId?: string;
  gatewayPublicId?: string;
  reason?: string;
};

export type PeerCacheInvalidationEnvelope = CacheInvalidationEvent & {
  version: 1;
  originBootId: string;
  originSeq: number;
  emittedAtMs: number;
};

export type CacheInvalidationPeerTransport = {
  localBootId: string;
  broadcast: (envelope: PeerCacheInvalidationEnvelope) => Promise<unknown> | unknown;
  onBroadcastError?: (error: unknown, envelope: PeerCacheInvalidationEnvelope) => void;
};

export type CacheInvalidationHandler = (
  event: CacheInvalidationEvent,
  meta: {
    source: "local" | "remote";
    originBootId?: string;
    originSeq?: number;
  },
) => void;

export type SubscribeCacheInvalidationOptions = {
  /**
   * When false (default), the handler is only invoked for inbound remote peer
   * invalidations (ideal for caches that already apply synchronous 0ms local
   * invalidation per Db handle). When true, the handler is also invoked for
   * local `publishCacheInvalidation` calls unless skipped by the publisher.
   */
  includeLocal?: boolean;
};

export type PublishCacheInvalidationOptions = {
  skipLocalSubscribers?: boolean;
};

export type ReceiveCacheInvalidationResult =
  | { applied: true; envelope: PeerCacheInvalidationEnvelope }
  | {
      applied: false;
      reason: "invalid_envelope" | "self_origin" | "duplicate" | "stale_sequence";
    };

type SubscriberEntry = {
  handler: CacheInvalidationHandler;
  includeLocal: boolean;
};

type OriginSequenceState = {
  maxSeq: number;
  seenSeqs: Set<number>;
};

export type ReceivePeerCacheInvalidationOptions = {
  localBootId?: string;
};

export type CacheInvalidationBus = {
  attachPeerTransport(transport: CacheInvalidationPeerTransport): () => void;
  detachPeerTransport(transport?: CacheInvalidationPeerTransport): void;
  getAttachedPeerTransport(): CacheInvalidationPeerTransport | null;
  subscribe(
    scope: CacheInvalidationScope,
    handler: CacheInvalidationHandler,
    options?: SubscribeCacheInvalidationOptions,
  ): () => void;
  publish(
    event: CacheInvalidationEvent,
    options?: PublishCacheInvalidationOptions,
  ): PeerCacheInvalidationEnvelope | null;
  receivePeerInvalidation(
    envelope: unknown,
    options?: ReceivePeerCacheInvalidationOptions,
  ): ReceiveCacheInvalidationResult;
  trackedOriginCount(): number;
  resetForTests(): void;
};

function isNonEmptyBoundedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function isOptionalBoundedString(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyBoundedString(value);
}

function isOptionalPrincipalType(value: unknown): value is PrincipalType | undefined {
  return value === undefined || value === "user" || value === "agent";
}

function normalizeEvent(event: CacheInvalidationEvent): CacheInvalidationEvent {
  const normalized: CacheInvalidationEvent = { scope: event.scope };
  if (event.companyId !== undefined) normalized.companyId = event.companyId;
  if (event.principalType !== undefined) normalized.principalType = event.principalType;
  if (event.principalId !== undefined) normalized.principalId = event.principalId;
  if (event.userId !== undefined) normalized.userId = event.userId;
  if (event.agentId !== undefined) normalized.agentId = event.agentId;
  if (event.gatewayPublicId !== undefined) normalized.gatewayPublicId = event.gatewayPublicId;
  if (event.reason !== undefined) normalized.reason = event.reason;
  return normalized;
}

export function parsePeerCacheInvalidationEnvelope(
  raw: unknown,
): PeerCacheInvalidationEnvelope | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.version !== 1) return null;
  if (!isNonEmptyBoundedString(candidate.originBootId)) return null;
  if (
    typeof candidate.originSeq !== "number" ||
    !Number.isSafeInteger(candidate.originSeq) ||
    candidate.originSeq < 1
  ) {
    return null;
  }
  if (
    typeof candidate.emittedAtMs !== "number" ||
    !Number.isFinite(candidate.emittedAtMs) ||
    candidate.emittedAtMs < 0
  ) {
    return null;
  }
  if (typeof candidate.scope !== "string" || !VALID_SCOPES.has(candidate.scope)) {
    return null;
  }
  if (
    !isOptionalBoundedString(candidate.companyId) ||
    !isOptionalPrincipalType(candidate.principalType) ||
    !isOptionalBoundedString(candidate.principalId) ||
    !isOptionalBoundedString(candidate.userId) ||
    !isOptionalBoundedString(candidate.agentId) ||
    !isOptionalBoundedString(candidate.gatewayPublicId) ||
    !isOptionalBoundedString(candidate.reason)
  ) {
    return null;
  }

  const parsed: PeerCacheInvalidationEnvelope = {
    version: 1,
    originBootId: candidate.originBootId,
    originSeq: candidate.originSeq,
    emittedAtMs: candidate.emittedAtMs,
    scope: candidate.scope as CacheInvalidationScope,
  };
  if (candidate.companyId !== undefined) parsed.companyId = candidate.companyId;
  if (candidate.principalType !== undefined) parsed.principalType = candidate.principalType;
  if (candidate.principalId !== undefined) parsed.principalId = candidate.principalId;
  if (candidate.userId !== undefined) parsed.userId = candidate.userId;
  if (candidate.agentId !== undefined) parsed.agentId = candidate.agentId;
  if (candidate.gatewayPublicId !== undefined) parsed.gatewayPublicId = candidate.gatewayPublicId;
  if (candidate.reason !== undefined) parsed.reason = candidate.reason;
  return parsed;
}

export function createCacheInvalidationBus(options?: {
  maxTrackedOrigins?: number;
  seqWindowSize?: number;
  maxStaleEnvelopeAgeMs?: number;
  now?: () => number;
}): CacheInvalidationBus {
  const maxTrackedOrigins = Math.max(
    1,
    options?.maxTrackedOrigins ?? CACHE_INVALIDATION_MAX_TRACKED_ORIGINS,
  );
  const seqWindowSize = Math.max(1, options?.seqWindowSize ?? CACHE_INVALIDATION_SEQ_WINDOW);
  const maxStaleEnvelopeAgeMs = Math.max(
    0,
    options?.maxStaleEnvelopeAgeMs ?? CACHE_INVALIDATION_MAX_STALE_ENVELOPE_AGE_MS,
  );
  const now = options?.now ?? Date.now;

  let peerTransport: CacheInvalidationPeerTransport | null = null;
  let localSeq = 0;
  let inRemoteDispatchDepth = 0;
  const subscribersByScope = new Map<CacheInvalidationScope, Set<SubscriberEntry>>();
  const originStates = new Map<string, OriginSequenceState>();

  function getScopeSubscribers(scope: CacheInvalidationScope): Set<SubscriberEntry> {
    let entries = subscribersByScope.get(scope);
    if (!entries) {
      entries = new Set();
      subscribersByScope.set(scope, entries);
    }
    return entries;
  }

  function recordOriginSeq(
    originBootId: string,
    originSeq: number,
    emittedAtMs: number,
  ): "accept" | "duplicate" | "stale_sequence" {
    let state = originStates.get(originBootId);
    if (!state) {
      state = { maxSeq: originSeq, seenSeqs: new Set([originSeq]) };
      originStates.set(originBootId, state);
      while (originStates.size > maxTrackedOrigins) {
        const oldestOrigin = originStates.keys().next().value;
        if (oldestOrigin === undefined) break;
        originStates.delete(oldestOrigin);
      }
      return "accept";
    }

    // Refresh LRU position lazily on access (zero background timers).
    originStates.delete(originBootId);
    originStates.set(originBootId, state);

    if (originSeq > state.maxSeq) {
      state.maxSeq = originSeq;
      state.seenSeqs.add(originSeq);
      const minRetained = state.maxSeq - seqWindowSize + 1;
      for (const seen of state.seenSeqs) {
        if (seen < minRetained) state.seenSeqs.delete(seen);
      }
      return "accept";
    }

    const minRetained = state.maxSeq - seqWindowSize + 1;
    if (originSeq < minRetained) {
      // Cache invalidation is idempotent and fail-closed: only reject out-of-window
      // sequences when the envelope is genuinely old; apply fresh out-of-order bursts
      // without expanding seenSeqs beyond seqWindowSize.
      const ageMs = now() - emittedAtMs;
      return ageMs > maxStaleEnvelopeAgeMs ? "stale_sequence" : "accept";
    }
    if (state.seenSeqs.has(originSeq)) {
      return "duplicate";
    }
    state.seenSeqs.add(originSeq);
    return "accept";
  }

  function notifySubscribers(
    event: CacheInvalidationEvent,
    meta: { source: "local" | "remote"; originBootId?: string; originSeq?: number },
  ): void {
    const entries = subscribersByScope.get(event.scope);
    if (!entries || entries.size === 0) return;
    for (const entry of entries) {
      if (meta.source === "local" && !entry.includeLocal) continue;
      try {
        entry.handler(event, meta);
      } catch (error) {
        logger.warn(
          { err: error, scope: event.scope, source: meta.source },
          "cache invalidation subscriber failed",
        );
      }
    }
  }

  return {
    attachPeerTransport(transport: CacheInvalidationPeerTransport): () => void {
      if (!isNonEmptyBoundedString(transport.localBootId)) {
        throw new Error("cache_invalidation_invalid_local_boot_id");
      }
      peerTransport = transport;
      return () => {
        if (peerTransport === transport) {
          peerTransport = null;
        }
      };
    },

    detachPeerTransport(transport?: CacheInvalidationPeerTransport): void {
      if (!transport || peerTransport === transport) {
        peerTransport = null;
      }
    },

    getAttachedPeerTransport(): CacheInvalidationPeerTransport | null {
      return peerTransport;
    },

    subscribe(
      scope: CacheInvalidationScope,
      handler: CacheInvalidationHandler,
      subOptions?: SubscribeCacheInvalidationOptions,
    ): () => void {
      const entry: SubscriberEntry = {
        handler,
        includeLocal: subOptions?.includeLocal === true,
      };
      const entries = getScopeSubscribers(scope);
      entries.add(entry);
      return () => {
        entries.delete(entry);
      };
    },

    publish(
      event: CacheInvalidationEvent,
      pubOptions?: PublishCacheInvalidationOptions,
    ): PeerCacheInvalidationEnvelope | null {
      const transport = peerTransport;
      const scopeSubscribers = subscribersByScope.get(event.scope);
      let shouldNotifyLocal = false;
      if (!pubOptions?.skipLocalSubscribers && scopeSubscribers && scopeSubscribers.size > 0) {
        for (const entry of scopeSubscribers) {
          if (entry.includeLocal) {
            shouldNotifyLocal = true;
            break;
          }
        }
      }

      // Preserve zero-allocation fast path when no peer transport is attached (N=1)
      // and no local-inclusive subscribers are registered for this scope.
      const shouldBroadcast = inRemoteDispatchDepth === 0 && transport !== null;
      if (!shouldNotifyLocal && !shouldBroadcast) return null;

      const normalized = normalizeEvent(event);

      if (shouldNotifyLocal) {
        notifySubscribers(normalized, { source: "local" });
      }

      if (!shouldBroadcast || !transport) return null;

      localSeq += 1;
      const envelope: PeerCacheInvalidationEnvelope = {
        ...normalized,
        version: 1,
        originBootId: transport.localBootId,
        originSeq: localSeq,
        emittedAtMs: now(),
      };

      const handleBroadcastError = (error: unknown) => {
        if (transport.onBroadcastError) {
          try {
            transport.onBroadcastError(error, envelope);
          } catch {
            // Never let error callbacks escape local cache invalidation callers.
          }
          return;
        }
        logger.warn(
          {
            err: error,
            scope: envelope.scope,
            originBootId: envelope.originBootId,
            originSeq: envelope.originSeq,
          },
          "failed to broadcast cache invalidation to peers",
        );
      };

      try {
        const result = transport.broadcast(envelope);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          Promise.resolve(result).catch(handleBroadcastError);
        }
      } catch (error) {
        handleBroadcastError(error);
      }

      return envelope;
    },

    receivePeerInvalidation(
      rawEnvelope: unknown,
      receiveOptions?: ReceivePeerCacheInvalidationOptions,
    ): ReceiveCacheInvalidationResult {
      const envelope = parsePeerCacheInvalidationEnvelope(rawEnvelope);
      if (!envelope) {
        return { applied: false, reason: "invalid_envelope" };
      }

      const effectiveLocalBootId = receiveOptions?.localBootId ?? peerTransport?.localBootId;
      if (effectiveLocalBootId && envelope.originBootId === effectiveLocalBootId) {
        return { applied: false, reason: "self_origin" };
      }

      const seqStatus = recordOriginSeq(
        envelope.originBootId,
        envelope.originSeq,
        envelope.emittedAtMs,
      );
      if (seqStatus !== "accept") {
        return { applied: false, reason: seqStatus };
      }

      inRemoteDispatchDepth += 1;
      try {
        notifySubscribers(normalizeEvent(envelope), {
          source: "remote",
          originBootId: envelope.originBootId,
          originSeq: envelope.originSeq,
        });
      } finally {
        inRemoteDispatchDepth -= 1;
      }

      return { applied: true, envelope };
    },

    trackedOriginCount(): number {
      return originStates.size;
    },

    resetForTests(): void {
      peerTransport = null;
      localSeq = 0;
      originStates.clear();
    },
  };
}

export const cacheInvalidationBus: CacheInvalidationBus = createCacheInvalidationBus();

export function attachCacheInvalidationPeerTransport(
  transport: CacheInvalidationPeerTransport,
): () => void {
  return cacheInvalidationBus.attachPeerTransport(transport);
}

export function detachCacheInvalidationPeerTransport(
  transport?: CacheInvalidationPeerTransport,
): void {
  cacheInvalidationBus.detachPeerTransport(transport);
}

export function publishCacheInvalidation(
  event: CacheInvalidationEvent,
  options?: PublishCacheInvalidationOptions,
): PeerCacheInvalidationEnvelope | null {
  return cacheInvalidationBus.publish(event, options);
}

export function subscribeCacheInvalidation(
  scope: CacheInvalidationScope,
  handler: CacheInvalidationHandler,
  options?: SubscribeCacheInvalidationOptions,
): () => void {
  return cacheInvalidationBus.subscribe(scope, handler, options);
}

export function receivePeerCacheInvalidation(
  envelope: unknown,
  options?: ReceivePeerCacheInvalidationOptions,
): ReceiveCacheInvalidationResult {
  return cacheInvalidationBus.receivePeerInvalidation(envelope, options);
}

type DrizzleMutationHooksTarget = {
  insert?: (table: unknown, ...rest: unknown[]) => unknown;
  update?: (table: unknown, ...rest: unknown[]) => unknown;
  delete?: (table: unknown, ...rest: unknown[]) => unknown;
  transaction?: (callback: (tx: unknown) => unknown, ...rest: unknown[]) => unknown;
};

function extractUniformCompanyId(valuesArg: unknown): string | undefined {
  if (!valuesArg || typeof valuesArg !== "object") return undefined;
  if (Array.isArray(valuesArg)) {
    if (valuesArg.length === 0) return undefined;
    let shared: string | undefined;
    for (const item of valuesArg) {
      if (!item || typeof item !== "object") return undefined;
      const candidate = (item as Record<string, unknown>).companyId;
      if (typeof candidate !== "string" || candidate.length === 0) return undefined;
      if (shared === undefined) shared = candidate;
      else if (shared !== candidate) return undefined;
    }
    return shared;
  }
  const candidate = (valuesArg as Record<string, unknown>).companyId;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function hookDrizzleThenableOnce(builder: unknown, onSettled: () => void): void {
  if (!builder || typeof builder !== "object") return;
  const target = builder as { then?: (...args: unknown[]) => unknown };
  if (typeof target.then !== "function") return;
  const origThen = target.then;
  let settled = false;
  const settleOnce = () => {
    if (settled) return;
    settled = true;
    onSettled();
  };
  Object.defineProperty(target, "then", {
    configurable: true,
    writable: true,
    value(this: unknown, onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return origThen.call(
        this,
        (value: unknown) => {
          settleOnce();
          return onFulfilled ? onFulfilled(value) : value;
        },
        (err: unknown) => {
          settleOnce();
          if (onRejected) return onRejected(err);
          throw err;
        },
      );
    },
  });
}

/**
 * Installs composable Drizzle mutation hooks (`insert`, `update`, `delete`,
 * `transaction`) on a `Db` handle so writes to watched tables invoke
 * `onSettled` only after the query or transaction settles.
 */
const DRIZZLE_TABLE_NAME_SYMBOL = Symbol.for("drizzle:Name");

function getDrizzleTableName(table: unknown): string {
  if (table && typeof table === "object") {
    const name = (table as Record<symbol, unknown>)[DRIZZLE_TABLE_NAME_SYMBOL];
    if (typeof name === "string" && name.length > 0) return name;
  }
  return "unknown";
}

export function installDrizzleTableSettlementHooks(
  db: object,
  options: {
    watchedTables: ReadonlySet<unknown>;
    hookedDbs: WeakSet<object>;
    shouldIgnoreMutation?: (input: {
      method: "insert" | "update" | "delete";
      table: unknown;
      payload?: unknown;
    }) => boolean;
    onSettled: (hint: { companyId?: string; reason?: string }) => void;
  },
): void {
  if (!db || typeof db !== "object" || !Object.isExtensible(db)) return;
  if (typeof (db as { rollback?: unknown }).rollback === "function") return;
  if (options.hookedDbs.has(db)) return;
  options.hookedDbs.add(db);

  const target = db as DrizzleMutationHooksTarget;
  const { watchedTables, shouldIgnoreMutation, onSettled } = options;

  for (const method of ["insert", "update", "delete"] as const) {
    const orig = target[method];
    if (typeof orig !== "function") continue;
    const bound = orig.bind(db);
    try {
      Object.defineProperty(target, method, {
        configurable: true,
        writable: true,
        value(table: unknown, ...rest: unknown[]) {
          const builder = bound(table, ...rest);
          if (!watchedTables.has(table) || !builder || typeof builder !== "object") {
            return builder;
          }
          const reason = `${method}:${getDrizzleTableName(table)}`;
          if (method === "delete") {
            if (shouldIgnoreMutation?.({ method, table })) return builder;
            hookDrizzleThenableOnce(builder, () => onSettled({ reason }));
            return builder;
          }
          const chainMethod = method === "insert" ? "values" : "set";
          const builderTarget = builder as Record<
            string,
            ((...args: unknown[]) => unknown) | undefined
          >;
          const origChain = builderTarget[chainMethod];
          if (typeof origChain === "function") {
            Object.defineProperty(builderTarget, chainMethod, {
              configurable: true,
              writable: true,
              value(this: unknown, ...args: unknown[]) {
                const payload = args[0];
                const next = origChain.apply(this, args);
                if (shouldIgnoreMutation?.({ method, table, payload })) {
                  return next;
                }
                const companyId =
                  method === "insert" ? extractUniformCompanyId(payload) : undefined;
                hookDrizzleThenableOnce(next, () =>
                  onSettled({ ...(companyId ? { companyId } : {}), reason }),
                );
                return next;
              },
            });
          } else if (!shouldIgnoreMutation?.({ method, table })) {
            hookDrizzleThenableOnce(builder, () => onSettled({ reason }));
          }
          return builder;
        },
      });
    } catch {
      return;
    }
  }

  const origTransaction = target.transaction;
  if (typeof origTransaction === "function") {
    const boundTransaction = origTransaction.bind(db);
    try {
      Object.defineProperty(target, "transaction", {
        configurable: true,
        writable: true,
        value(callback: (tx: unknown) => unknown, ...rest: unknown[]) {
          let touched = false;
          let firstReason: string | undefined;
          let txCompanyId: string | null | undefined;
          const recordTxTouch = (
            method: "insert" | "update" | "delete",
            table: unknown,
            payload?: unknown,
          ) => {
            touched = true;
            if (!firstReason) firstReason = `tx:${method}:${getDrizzleTableName(table)}`;
            const mutationCompanyId =
              method === "insert" ? extractUniformCompanyId(payload) : undefined;
            if (!mutationCompanyId) {
              txCompanyId = null;
            } else if (txCompanyId === undefined) {
              txCompanyId = mutationCompanyId;
            } else if (txCompanyId !== mutationCompanyId) {
              txCompanyId = null;
            }
          };
          const wrapTx = (tx: unknown): unknown => {
            if (!tx || typeof tx !== "object" || !Object.isExtensible(tx)) return tx;
            const txTarget = tx as DrizzleMutationHooksTarget;
            for (const method of ["insert", "update", "delete"] as const) {
              const origTxMethod = txTarget[method];
              if (typeof origTxMethod !== "function") continue;
              const boundTxMethod = origTxMethod.bind(tx);
              try {
                Object.defineProperty(txTarget, method, {
                  configurable: true,
                  writable: true,
                  value(table: unknown, ...args: unknown[]) {
                    const builder = boundTxMethod(table, ...args);
                    if (!watchedTables.has(table)) return builder;
                    if (!shouldIgnoreMutation || method === "delete") {
                      if (!shouldIgnoreMutation?.({ method, table })) {
                        recordTxTouch(method, table);
                      }
                      return builder;
                    }
                    const chainMethod = method === "insert" ? "values" : "set";
                    if (builder && typeof builder === "object") {
                      const builderTarget = builder as Record<
                        string,
                        ((...chainArgs: unknown[]) => unknown) | undefined
                      >;
                      const origChain = builderTarget[chainMethod];
                      if (typeof origChain === "function") {
                        Object.defineProperty(builderTarget, chainMethod, {
                          configurable: true,
                          writable: true,
                          value(this: unknown, ...chainArgs: unknown[]) {
                            if (!shouldIgnoreMutation({ method, table, payload: chainArgs[0] })) {
                              recordTxTouch(method, table, chainArgs[0]);
                            }
                            return origChain.apply(this, chainArgs);
                          },
                        });
                        return builder;
                      }
                    }
                    if (!shouldIgnoreMutation({ method, table })) {
                      recordTxTouch(method, table);
                    }
                    return builder;
                  },
                });
              } catch {
                break;
              }
            }
            const origNestedTx = txTarget.transaction;
            if (typeof origNestedTx === "function") {
              const boundNestedTx = origNestedTx.bind(tx);
              try {
                Object.defineProperty(txTarget, "transaction", {
                  configurable: true,
                  writable: true,
                  value(nestedCallback: (nestedTx: unknown) => unknown, ...nestedRest: unknown[]) {
                    return boundNestedTx(
                      (nestedTx) => nestedCallback(wrapTx(nestedTx)),
                      ...nestedRest,
                    );
                  },
                });
              } catch {
                return tx;
              }
            }
            return tx;
          };

          const flush = () => {
            if (touched) {
              onSettled({
                ...(typeof txCompanyId === "string" ? { companyId: txCompanyId } : {}),
                ...(firstReason ? { reason: firstReason } : {}),
              });
            }
          };
          const result = boundTransaction((tx) => callback(wrapTx(tx)), ...rest);
          return Promise.resolve(result).then(
            (resolved) => {
              flush();
              return resolved;
            },
            (error) => {
              flush();
              throw error;
            },
          );
        },
      });
    } catch {
      return;
    }
  }
}

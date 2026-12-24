import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import { ISSUE_SCOPES, isUuidLike, type CompactIssue } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { isCloudSupportSession } from "../services/cloud-support-session.js";
import type { InboxMinePhaseDurations } from "../services/inbox-mine-timing.js";
import type { IssueListPhaseDurations } from "../services/issue-list-timing.js";
import { parseScopeFilter } from "../services/issue-visibility.js";
import { subscribeAllCompanyLiveEvents, subscribeCompanyLiveEvents } from "../services/live-events.js";

export function compactIssueListEtagFromJson(serializedJson: string): string {
  const hash = createHash("sha256")
    .update(serializedJson)
    .digest("base64url");
  return `"compact-issues:${hash}"`;
}

export function serializeCompactIssueList(issues: CompactIssue[]): {
  etag: string;
  serializedBody: string;
  bodyBytes: number;
} {
  const serializedBody = JSON.stringify(issues);
  return {
    etag: compactIssueListEtagFromJson(serializedBody),
    serializedBody,
    bodyBytes: Buffer.byteLength(serializedBody, "utf8"),
  };
}

export function requestMatchesEtag(
  ifNoneMatchHeader: string | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatchHeader) return false;
  return ifNoneMatchHeader
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || value === etag || value === `W/${etag}`);
}

const ISSUE_LIST_SERVER_CACHE_TTL_MS = 2_000;
const ISSUE_LIST_SERVER_CACHE_STALE_MS = 5_000;
export const ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES = 256;
const ISSUE_LIST_STORM_WINDOW_MS = 500;
const ISSUE_LIST_STORM_THRESHOLD = 4;
const ISSUE_LIST_MAX_ACTOR_CLIENT_INFLIGHT = 8;

/** Page position of a capped issue-list response, exposed as response headers. */
export type IssueListPagination = {
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
  nextAfterId: string | null;
};

export const ISSUE_LIST_HAS_MORE_HEADER = "X-Paperclip-Has-More";
export const ISSUE_LIST_LIMIT_HEADER = "X-Paperclip-Limit";
export const ISSUE_LIST_NEXT_OFFSET_HEADER = "X-Paperclip-Next-Offset";
export const ISSUE_LIST_NEXT_AFTER_ID_HEADER = "X-Paperclip-Next-After-Id";

export type IssueListPreparedResponse =
  | { kind: "inbox"; body: unknown; serverTimingPhases?: InboxMinePhaseDurations }
  | {
      kind: "compact";
      body: CompactIssue[];
      etag: string;
      serializedBody?: string;
      bodyBytes?: number;
      cacheControl: string;
      pagination?: IssueListPagination;
      serverTimingPhases?: IssueListPhaseDurations;
    }
  | {
      kind: "full";
      body: unknown[];
      pagination?: IssueListPagination;
      serverTimingPhases?: IssueListPhaseDurations;
    };

export function setIssueListPaginationHeaders(res: Response, pagination: IssueListPagination | undefined) {
  if (!pagination) return;
  res.setHeader(ISSUE_LIST_HAS_MORE_HEADER, String(pagination.hasMore));
  res.setHeader(ISSUE_LIST_LIMIT_HEADER, String(pagination.limit));
  if (pagination.nextOffset !== null) res.setHeader(ISSUE_LIST_NEXT_OFFSET_HEADER, String(pagination.nextOffset));
  if (pagination.nextAfterId !== null) res.setHeader(ISSUE_LIST_NEXT_AFTER_ID_HEADER, pagination.nextAfterId);
}

export type IssueListCacheStatus = "miss" | "hit" | "coalesced" | "stale" | "retry";

export type IssueListStormEvent = {
  event: "request_storm_detected";
  route: string;
  companyId: string;
  actorType: string;
  actorIdentityHash: string;
  clientHash: string;
  cacheKeyHash: string;
  queryKeys: string[];
  identicalInFlightCount: number;
  windowMs: number;
  referer: string | null;
  visibilityHint: string | null;
};

export type IssueListDiagnostics = {
  onComputeStart?: (context: {
    companyId: string;
    cacheKeyHash: string;
  }) => void | Promise<void>;
  onStormDetected?: (event: IssueListStormEvent) => void;
};

type IssueListCacheEntry = {
  companyId: string;
  response: IssueListPreparedResponse;
  expiresAt: number;
  staleUntil: number;
};

type IssueListInflightEntry = {
  companyId: string;
  promise: Promise<IssueListPreparedResponse>;
  startedAt: number;
  waiterCount: number;
  stormLogged: boolean;
  invalidated: boolean;
};

const issueListResponseCache = new Map<string, IssueListCacheEntry>();
const issueListInflight = new Map<string, IssueListInflightEntry>();
const issueListActorClientInflight = new Map<string, number>();

export function __getIssueListResponseCacheSizeForTests() {
  return issueListResponseCache.size;
}

export function __clearIssueListResponseCacheForTests() {
  issueListResponseCache.clear();
}

export function invalidateCompanyIssueListResponses(companyId: string) {
  for (const [key, entry] of issueListResponseCache) {
    if (entry.companyId === companyId) issueListResponseCache.delete(key);
  }
  for (const [key, entry] of issueListInflight) {
    if (entry.companyId !== companyId) continue;
    entry.invalidated = true;
    issueListInflight.delete(key);
  }
}

let issueListInvalidationSubscribed = false;

export function subscribeIssueListInvalidation() {
  if (issueListInvalidationSubscribed) return;
  issueListInvalidationSubscribed = true;
  subscribeAllCompanyLiveEvents((event) => {
    if (event.type === "activity.logged" && event.payload.entityType === "issue") {
      invalidateCompanyIssueListResponses(event.companyId);
    }
  });
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, 16);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

function normalizeIssueListCacheValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value
      .map(normalizeIssueListCacheValue)
      .sort((a, b) => stableJson(a).localeCompare(stableJson(b)));
  }
  if (typeof value === "object") {
    const normalized: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const next = normalizeIssueListCacheValue(nestedValue);
      if (next !== undefined) normalized[key] = next;
    }
    return normalized;
  }
  return value;
}

function issueListActorIdentity(req: Request, companyId: string) {
  // A support session acts as the owner but sees less, so they never share a read.
  const origin = isCloudSupportSession(req.actor) ? ["support-session"] : [];
  if (req.actor.type === "agent") {
    const onBehalfMembership = req.actor.onBehalfOfUserId
      ? (req.actor.onBehalfOfMemberships?.find(
          (membership) => membership.companyId === companyId,
        ) ?? null)
      : null;
    const key = [
      "agent",
      companyId,
      req.actor.agentId ?? "unknown-agent",
      req.actor.keyId ?? req.actor.source ?? "agent-auth",
      req.actor.onBehalfOfUserId ?? "no-responsible-user",
      onBehalfMembership?.status ?? "no-responsible-user-status",
      onBehalfMembership?.membershipRole ?? "no-responsible-user-role",
      ...origin,
    ].join(":");
    return { actorType: "agent", key, hash: shortHash(key) };
  }

  if (req.actor.type === "board") {
    const sessionPart =
      req.actor.source === "session"
        ? `cookie:${shortHash(String(req.headers.cookie ?? "no-cookie"))}`
        : (req.actor.keyId ?? req.actor.source ?? "board");
    const key = [
      "board",
      companyId,
      req.actor.source ?? "board",
      req.actor.userId ?? "unknown-user",
      sessionPart,
      ...origin,
    ].join(":");
    return { actorType: "board", key, hash: shortHash(key) };
  }

  const key = ["none", companyId, req.actor.source ?? "none"].join(":");
  return { actorType: "none", key, hash: shortHash(key) };
}

function issueListClientIdentity(req: Request) {
  const forwardedFor = Array.isArray(req.headers["x-forwarded-for"])
    ? req.headers["x-forwarded-for"][0]
    : req.headers["x-forwarded-for"];
  const client = [
    String(forwardedFor ?? req.ip ?? "unknown-ip")
      .split(",")[0]
      ?.trim() ?? "unknown-ip",
    req.header("user-agent") ?? "unknown-agent",
  ].join(":");
  return { key: client, hash: shortHash(client) };
}

function safeRefererPath(req: Request): string | null {
  const referer = req.header("referer");
  if (!referer) return null;
  try {
    return new URL(referer).pathname;
  } catch {
    return referer.split("?")[0]?.slice(0, 160) ?? null;
  }
}

export function issueListRequestKey(input: {
  req: Request;
  companyId: string;
  normalizedQuery: Record<string, unknown>;
  route?: string;
}) {
  const route = input.route ?? "GET /api/companies/:companyId/issues";
  const actor = issueListActorIdentity(input.req, input.companyId);
  const client = issueListClientIdentity(input.req);
  const normalizedQuery = normalizeIssueListCacheValue(
    input.normalizedQuery,
  ) as Record<string, unknown>;
  const queryKeys = Object.keys(normalizedQuery).sort();
  const key = stableJson({
    actor: actor.key,
    companyId: input.companyId,
    query: normalizedQuery,
    route,
  });
  return {
    actor,
    client,
    key,
    keyHash: shortHash(key),
    queryKeys,
    route,
  };
}

function pruneIssueListResponseCache(now: number) {
  for (const [key, entry] of issueListResponseCache) {
    if (entry.staleUntil <= now) issueListResponseCache.delete(key);
  }
}

function touchIssueListResponseCacheEntry(
  key: string,
  entry: IssueListCacheEntry,
) {
  issueListResponseCache.delete(key);
  issueListResponseCache.set(key, entry);
}

function trimIssueListResponseCache() {
  while (issueListResponseCache.size > ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES) {
    const oldestKey = issueListResponseCache.keys().next().value as
      string | undefined;
    if (oldestKey === undefined) return;
    issueListResponseCache.delete(oldestKey);
  }
}

function setIssueListResponseCacheEntry(
  key: string,
  entry: IssueListCacheEntry,
) {
  touchIssueListResponseCacheEntry(key, entry);
  trimIssueListResponseCache();
}

function decrementIssueListActorClientInflight(actorClientKey: string) {
  const next = (issueListActorClientInflight.get(actorClientKey) ?? 1) - 1;
  if (next <= 0) issueListActorClientInflight.delete(actorClientKey);
  else issueListActorClientInflight.set(actorClientKey, next);
}

const ISSUE_LIST_UUID_QUERY_PARAMS = [
  "participantAgentId",
  "projectId",
  "workspaceId",
  "executionWorkspaceId",
  "parentId",
  "parentIssueId",
  "descendantOf",
  "createdFromIssueId",
  "labelId",
] as const;

type IssueListUuidQueryParam = (typeof ISSUE_LIST_UUID_QUERY_PARAMS)[number];

export function parseIssueListUuidQueryParams(
  query: Record<string, unknown>,
):
  | { ok: true; values: Partial<Record<IssueListUuidQueryParam, string>> }
  | { ok: false; error: string } {
  const values: Partial<Record<IssueListUuidQueryParam, string>> = {};
  for (const name of ISSUE_LIST_UUID_QUERY_PARAMS) {
    const raw = query[name];
    if (raw === undefined) continue;
    if (typeof raw !== "string") {
      return { ok: false, error: `${name} must be a UUID` };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (!isUuidLike(trimmed)) {
      return { ok: false, error: `${name} must be a UUID` };
    }
    values[name] = trimmed;
  }
  return { ok: true, values };
}

export function parseIssueListScopeQueryParam(
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const entries = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : null;
  if (!entries || entries.some((entry) => typeof entry !== "string")) {
    return { ok: false, error: `scope must be one of ${ISSUE_SCOPES.join(", ")}` };
  }
  try {
    const scopes = parseScopeFilter(entries);
    return { ok: true, value: scopes.length > 0 ? scopes.join(",") : undefined };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : `scope must be one of ${ISSUE_SCOPES.join(", ")}`,
    };
  }
}

export function assertActorMayWriteIssueScope(
  req: Request,
  requestedScope: unknown,
  existingScope?: string | null,
) {
  if (
    req.actor.type === "agent" &&
    requestedScope === "board" &&
    existingScope !== "board"
  ) {
    throw forbidden(
      existingScope === undefined
        ? "Only board users can create issues with scope 'board'"
        : "Only board users can promote issues to scope 'board'",
    );
  }
}

export async function coordinateIssueListGet(input: {
  req: Request;
  companyId: string;
  requestKey: ReturnType<typeof issueListRequestKey>;
  allowTtlCache: boolean;
  retireOnCompanyChange?: boolean;
  diagnostics?: IssueListDiagnostics;
  compute: () => Promise<IssueListPreparedResponse>;
}): Promise<{
  response: IssueListPreparedResponse | null;
  cacheStatus: IssueListCacheStatus;
  identicalInFlightCount: number;
  retryAfterSeconds?: number;
}> {
  const now = Date.now();
  pruneIssueListResponseCache(now);

  const cached = input.allowTtlCache
    ? issueListResponseCache.get(input.requestKey.key)
    : undefined;
  if (cached && cached.expiresAt > now) {
    touchIssueListResponseCacheEntry(input.requestKey.key, cached);
    return {
      response: cached.response,
      cacheStatus: "hit",
      identicalInFlightCount: 0,
    };
  }

  const existing = issueListInflight.get(input.requestKey.key);
  if (existing) {
    existing.waiterCount += 1;
    const identicalInFlightCount = existing.waiterCount + 1;
    if (
      !existing.stormLogged &&
      identicalInFlightCount >= ISSUE_LIST_STORM_THRESHOLD &&
      now - existing.startedAt <= ISSUE_LIST_STORM_WINDOW_MS
    ) {
      existing.stormLogged = true;
      const event: IssueListStormEvent = {
        event: "request_storm_detected",
        route: input.requestKey.route,
        companyId: input.companyId,
        actorType: input.requestKey.actor.actorType,
        actorIdentityHash: input.requestKey.actor.hash,
        clientHash: input.requestKey.client.hash,
        cacheKeyHash: input.requestKey.keyHash,
        queryKeys: input.requestKey.queryKeys,
        identicalInFlightCount,
        windowMs: now - existing.startedAt,
        referer: safeRefererPath(input.req),
        visibilityHint: input.req.header("x-paperclip-tab-visible") ?? null,
      };
      logger.warn(event, "request_storm_detected");
      input.diagnostics?.onStormDetected?.(event);
    }
    const response = await existing.promise;
    return { response, cacheStatus: "coalesced", identicalInFlightCount };
  }

  const actorClientKey = `${input.requestKey.actor.key}:${input.requestKey.client.key}`;
  const actorClientInflight =
    issueListActorClientInflight.get(actorClientKey) ?? 0;
  if (actorClientInflight >= ISSUE_LIST_MAX_ACTOR_CLIENT_INFLIGHT) {
    if (cached && cached.staleUntil > now) {
      touchIssueListResponseCacheEntry(input.requestKey.key, cached);
      return {
        response: cached.response,
        cacheStatus: "stale",
        identicalInFlightCount: 0,
      };
    }
    return {
      response: null,
      cacheStatus: "retry",
      identicalInFlightCount: 0,
      retryAfterSeconds: 1,
    };
  }

  issueListActorClientInflight.set(actorClientKey, actorClientInflight + 1);
  const promise = (async () => {
    await input.diagnostics?.onComputeStart?.({
      companyId: input.companyId,
      cacheKeyHash: input.requestKey.keyHash,
    });
    return input.compute();
  })();
  const inflightEntry: IssueListInflightEntry = {
    companyId: input.companyId,
    promise,
    startedAt: now,
    waiterCount: 0,
    stormLogged: false,
    invalidated: false,
  };
  issueListInflight.set(input.requestKey.key, inflightEntry);
  // Mine reads its primary rows before its optional context has necessarily
  // settled. A mutation must make subsequent GETs read again, while this work
  // and its existing readers keep their original admission until completion.
  const unsubscribe = input.retireOnCompanyChange
    ? subscribeCompanyLiveEvents(input.companyId, (event) => {
      if (event.type !== "activity.logged" && event.type !== "heartbeat.run.queued" && event.type !== "heartbeat.run.status") return;
      if (issueListInflight.get(input.requestKey.key) === inflightEntry) {
        issueListInflight.delete(input.requestKey.key);
      }
    })
    : undefined;

  try {
    const response = await promise;
    if (input.allowTtlCache && !inflightEntry.invalidated) {
      setIssueListResponseCacheEntry(input.requestKey.key, {
        companyId: input.companyId,
        response,
        expiresAt: Date.now() + ISSUE_LIST_SERVER_CACHE_TTL_MS,
        staleUntil: Date.now() + ISSUE_LIST_SERVER_CACHE_STALE_MS,
      });
    }
    return { response, cacheStatus: "miss", identicalInFlightCount: 1 };
  } finally {
    unsubscribe?.();
    if (issueListInflight.get(input.requestKey.key) === inflightEntry) {
      issueListInflight.delete(input.requestKey.key);
    }
    decrementIssueListActorClientInflight(actorClientKey);
  }
}

export function estimatedJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function logIssueListRequest(input: {
  req: Request;
  res: Response;
  companyId: string;
  requestKey: ReturnType<typeof issueListRequestKey>;
  startedAt: number;
  cacheStatus: IssueListCacheStatus;
  bodyBytes: number;
  etagOutcome: "none" | "fresh" | "not_modified";
  identicalInFlightCount: number;
}) {
  input.res.once("finish", () => {
    const contentEncoding = input.res.getHeader("content-encoding");
    const contentLength = Number(input.res.getHeader("content-length"));
    logger.debug(
      {
        event: "safe_get_request_observed",
        route: input.requestKey.route,
        companyId: input.companyId,
        actorType: input.requestKey.actor.actorType,
        actorIdentityHash: input.requestKey.actor.hash,
        clientHash: input.requestKey.client.hash,
        cacheKeyHash: input.requestKey.keyHash,
        queryKeys: input.requestKey.queryKeys,
        requestCount: input.identicalInFlightCount,
        durationMs: Date.now() - input.startedAt,
        statusCode: input.res.statusCode,
        responseBytes: input.bodyBytes,
        compressedBytes:
          contentEncoding && Number.isFinite(contentLength)
            ? contentLength
            : null,
        contentEncoding: contentEncoding ? String(contentEncoding) : null,
        cacheStatus: input.cacheStatus,
        etagOutcome: input.etagOutcome,
        referer: safeRefererPath(input.req),
        visibilityHint: input.req.header("x-paperclip-tab-visible") ?? null,
      },
      "safe authenticated GET observed",
    );
  });
}

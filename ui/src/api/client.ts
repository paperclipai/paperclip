import { markApiFetchNetworkFailure } from "@/lib/api-fetch-network-failure";
import { intentionalAbortReason } from "@/lib/intentional-abort";
import { getPageVisibility, getVisibilityHeaderValue } from "@/lib/page-visibility";
import { tenantSessionRecovery } from "@/lib/tenant-session-recovery";
import { ApiError, apiErrorFromResponse } from "./api-error";
import { errorCopy, isTransientError } from "./errors";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
export { ApiError, apiErrorFromResponse, type ApiErrorOptions } from "./api-error";
import { readApiJson } from "./response";

const BASE = "/api";

// --- Dev/QA outage simulator ----------------------------------------------------
//
// Reproduces a deploy blip without a deploy. Dev and QA builds only:
//
//   localStorage.paperclipSimulateOutage = "503:tenant_app_unavailable"     // until removed
//   localStorage.paperclipSimulateOutage = "503:tenant_app_unavailable@20"  // for 20 seconds
//   localStorage.paperclipSimulateOutage = "502"       // non-JSON proxy page
//   localStorage.paperclipSimulateOutage = "network"   // fetch rejects (connection drop)
//
// Every same-origin API request made through `apiFetch` (the client, health,
// session) fails with the chosen shape. Remove the key to end the outage.

export const OUTAGE_SIMULATOR_STORAGE_KEY = DEVICE_STORAGE_KEYS.outageSimulator;

export type SimulatedOutage =
  | { kind: "network"; durationMs: number | null }
  | { kind: "status"; status: number; code: string | null; durationMs: number | null };

export function parseSimulatedOutage(raw: string | null | undefined): SimulatedOutage | null {
  const match = /^\s*(network|(\d{3})(?::([A-Za-z0-9_.-]+))?)(?:@(\d+(?:\.\d+)?))?\s*$/.exec(raw ?? "");
  if (!match) return null;
  const durationMs = match[4] ? Math.round(Number(match[4]) * 1000) : null;
  if (match[1] === "network") return { kind: "network", durationMs };
  const status = Number(match[2]);
  if (status < 400 || status > 599) return null;
  return { kind: "status", status, code: match[3] ?? null, durationMs };
}

function outageSimulatorEnabled(): boolean {
  return import.meta.env.DEV || import.meta.env.MODE === "qa";
}

let simulatedOutageWindow: { raw: string; endsAt: number | null } | null = null;

/** The outage to simulate for the next request, or null. Never throws. */
export function activeSimulatedOutage(now = Date.now()): SimulatedOutage | null {
  if (!outageSimulatorEnabled() || typeof window === "undefined") return null;
  let raw: string | null = null;
  try {
    raw = window.localStorage?.getItem(OUTAGE_SIMULATOR_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
  const outage = parseSimulatedOutage(raw);
  if (!raw || !outage) {
    simulatedOutageWindow = null;
    return null;
  }
  if (simulatedOutageWindow?.raw !== raw) {
    simulatedOutageWindow = { raw, endsAt: outage.durationMs === null ? null : now + outage.durationMs };
  }
  if (simulatedOutageWindow.endsAt !== null && now >= simulatedOutageWindow.endsAt) {
    simulatedOutageWindow = null;
    try {
      window.localStorage.removeItem(OUTAGE_SIMULATOR_STORAGE_KEY);
    } catch {
      // Storage can be unavailable; the outage still ends for this tab.
    }
    return null;
  }
  return outage;
}

function simulatedOutageResponse(outage: Extract<SimulatedOutage, { kind: "status" }>): Response {
  if (!outage.code) {
    // What a proxy serves while the app is down: an HTML page, not JSON.
    return new Response("<!doctype html><title>Unavailable</title>", {
      status: outage.status,
      headers: { "Content-Type": "text/html" },
    });
  }
  return new Response(JSON.stringify({ error: outage.code }), {
    status: outage.status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * `fetch` for same-origin API calls. Identical to `fetch` except that the
 * dev/QA outage simulator can intercept it.
 */
export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const outage = activeSimulatedOutage();
  if (outage) {
    if (init?.signal?.aborted) throw abortError();
    if (outage.kind === "network") throw new TypeError("Failed to fetch");
    return simulatedOutageResponse(outage);
  }
  try {
    return await fetch(input, init);
  } catch (err) {
    if (isTransientError(err)) markApiFetchNetworkFailure(err);
    throw err;
  }
}

export interface RequestOptions {
  /** Do not join an older in-flight read when validating a write. */
  fresh?: boolean;
  /** Per-caller GET deadline, including the response body. A retry starts a fresh fetch. */
  timeoutMs?: number;
  /** Abort signal wired through to `fetch` and coalescing (per-caller). */
  signal?: AbortSignal;
  /** Extra request headers (e.g. the async-import opt-in). Mutations only. */
  headers?: Record<string, string>;
  /** The `fetch` cache mode. Use `"no-store"` for a response that must never
   *  come from the browser's HTTP cache. */
  cache?: RequestCache;
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

/**
 * Non-authoritative observability hints (PAP-12556 / Phase 1). The server treats
 * these as scheduling/telemetry only and never as security signals.
 */
function applyObservabilityHeaders(headers: Headers) {
  if (headers.has("X-Paperclip-Tab-Visible")) return; // caller override wins
  const visibility = getPageVisibility();
  headers.set("X-Paperclip-Tab-Visible", getVisibilityHeaderValue(visibility));
  if (typeof window !== "undefined" && window.location) {
    headers.set("X-Paperclip-Route", window.location.pathname);
  }
}

export async function requestResponse(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers ?? undefined);
  const body = init?.body;
  if (!(body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  applyObservabilityHeaders(headers);

  const res = await apiFetch(`${BASE}${path}`, {
    credentials: "include",
    ...init,
    headers,
  });
  if (!res.ok) {
    const errorBody = await readApiJson(res);
    const recovery = tenantSessionRecovery.recoverIfNeeded(res.status, errorBody);
    if (recovery) return recovery;
    throw apiErrorFromResponse(res, errorBody);
  }
  return res;
}

async function request<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  const send = async (signal?: AbortSignal | null): Promise<T> => {
    const res = await requestResponse(path, signal === undefined ? init : { ...init, signal });
    if (res.status === 204) return undefined as T;
    return readApiJson<T>(res);
  };
  if (timeoutMs === undefined) return send();
  const callerSignal = init?.signal ?? undefined;
  if (callerSignal?.aborted) throw abortError();
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      callerSignal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort(callerSignal?.reason);
      reject(abortError());
    };
    callerSignal?.addEventListener("abort", onAbort);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort(intentionalAbortReason());
      reject(new ApiError(errorCopy("TIMEOUT").body, 408, { error: "TIMEOUT" }));
    }, timeoutMs);
    send(controller.signal).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

// --- In-tab request coalescing for identical safe GETs -----------------------
//
// Multiple callers issuing the same GET while one is in flight share a single
// underlying fetch. Each caller keeps its own abort semantics: aborting one
// caller only cancels the shared fetch when *every* caller has aborted.
// Mutations are never coalesced.

interface InflightGet {
  promise: Promise<unknown>;
  controller: AbortController;
  refs: Set<symbol>;
}

const inflightGets = new Map<string | symbol, InflightGet>();

function coalescedGet<T>(path: string, options?: RequestOptions): Promise<T> {
  const signal = options?.signal;
  if (signal?.aborted) return Promise.reject(abortError());

  const key = options?.fresh ? Symbol(path) : path;
  let entry = inflightGets.get(key);
  if (!entry) {
    const controller = new AbortController();
    const promise = request<T>(path, {
      method: "GET",
      signal: controller.signal,
      ...(options?.cache ? { cache: options.cache } : {}),
    });
    const created: InflightGet = { promise, controller, refs: new Set() };
    // Clear the shared entry once settled so later calls issue a fresh request.
    promise.then(
      () => {
        if (inflightGets.get(key) === created) inflightGets.delete(key);
      },
      () => {
        if (inflightGets.get(key) === created) inflightGets.delete(key);
      },
    );
    inflightGets.set(key, created);
    entry = created;
  }

  const activeEntry = entry;
  const ref = Symbol("caller");
  activeEntry.refs.add(ref);

  const releaseRef = () => {
    if (!activeEntry.refs.delete(ref)) return;
    // Last caller gone before the fetch settled → abort the shared request.
    if (activeEntry.refs.size === 0) {
      if (inflightGets.get(key) === activeEntry) inflightGets.delete(key);
      activeEntry.controller.abort(intentionalAbortReason());
    }
  };

  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    };
    const onAbort = () => {
      cleanup();
      releaseRef();
      reject(abortError());
    };
    if (signal) signal.addEventListener("abort", onAbort);
    if (options?.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cleanup();
        // Other callers keep their request, but retries must not rejoin it.
        if (inflightGets.get(key) === activeEntry) inflightGets.delete(key);
        releaseRef();
        reject(new ApiError(errorCopy("TIMEOUT").body, 408, { error: "TIMEOUT" }));
      }, options.timeoutMs);
    }

    activeEntry.promise.then(
      (value) => {
        cleanup();
        activeEntry.refs.delete(ref);
        resolve(value as T);
      },
      (err) => {
        cleanup();
        activeEntry.refs.delete(ref);
        reject(err);
      },
    );
  });
}

/**
 * Stop later callers from joining the in-flight GET for `path`.
 *
 * Coalescing keys on the path alone, so a GET issued under one account's session
 * can be joined by a caller that runs after the account changed — and handed the
 * previous account's response. Detaching leaves that request to settle for the
 * callers that asked for it, and makes the next call issue a fresh one. It does
 * not abort, because those callers still want what they asked for.
 */
export function detachInflightGet(path: string): void {
  inflightGets.delete(path);
}

/** End the sharing scope when identity changes; existing callers still settle. */
export function detachInflightGets(): void {
  inflightGets.clear();
}

const REQUEST_OPTION_KEYS = new Set(["fresh", "timeoutMs", "signal", "headers", "cache"]);

function isRequestOptions(value: unknown): value is RequestOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return ("signal" in value || "timeoutMs" in value) && Object.keys(value).every((key) => REQUEST_OPTION_KEYS.has(key));
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => coalescedGet<T>(path, options),
  post: <T>(path: string, body: unknown, options?: RequestOptions) =>
    request<T>(
      path,
      {
        method: "POST",
        body: JSON.stringify(body),
        signal: options?.signal,
        ...(options?.headers ? { headers: options.headers } : {}),
      },
      options?.timeoutMs,
    ),
  postForm: <T>(path: string, body: FormData, options?: RequestOptions) =>
    request<T>(
      path,
      {
        method: "POST",
        body,
        signal: options?.signal,
        ...(options?.headers ? { headers: options.headers } : {}),
      },
      options?.timeoutMs,
    ),
  put: <T>(path: string, body: unknown, options?: RequestOptions) =>
    request<T>(path, { method: "PUT", body: JSON.stringify(body), signal: options?.signal }, options?.timeoutMs),
  putRaw: <T>(path: string, body: Blob, options?: RequestOptions) =>
    request<T>(
      path,
      {
        method: "PUT",
        body,
        signal: options?.signal,
        headers: { "Content-Type": "application/octet-stream", ...(options?.headers ?? {}) },
      },
      options?.timeoutMs,
    ),
  patch: <T>(path: string, body: unknown, options?: RequestOptions) =>
    request<T>(path, { method: "PATCH", body: JSON.stringify(body), signal: options?.signal }, options?.timeoutMs),
  delete: <T>(path: string, bodyOrOptions?: unknown, options?: RequestOptions) => {
    const requestOptions = isRequestOptions(bodyOrOptions) ? bodyOrOptions : options;
    const body = bodyOrOptions === undefined || isRequestOptions(bodyOrOptions) ? undefined : JSON.stringify(bodyOrOptions);
    return request<T>(
      path,
      { method: "DELETE", ...(body === undefined ? {} : { body }), signal: requestOptions?.signal },
      requestOptions?.timeoutMs,
    );
  },
  deleteWithBody: <T>(path: string, body: unknown, options?: RequestOptions) =>
    request<T>(path, { method: "DELETE", body: JSON.stringify(body), signal: options?.signal }, options?.timeoutMs),
};

import path from "node:path";
import type { OpenHandsEvent } from "./events.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type RequestOptions = { signal?: AbortSignal };

export type StaticSecret = { kind: "StaticSecret"; value: string; description?: string };

export type ConversationInfoLike = Record<string, unknown> & { id?: unknown; execution_status?: unknown };

export type EventPage = { items: OpenHandsEvent[]; next_page_id?: string | null };

export type EventSearchOptions = {
  page_id?: string;
  limit?: number;
  sort_order?: "TIMESTAMP" | "TIMESTAMP_DESC";
  timestamp__gte?: string;
};

export type OpenHandsConversationApi = {
  createConversation(payload: Record<string, unknown>, options?: RequestOptions): Promise<ConversationInfoLike>;
  getConversation(conversationId: string, options?: RequestOptions): Promise<ConversationInfoLike>;
  searchEvents(conversationId: string, search: EventSearchOptions, options?: RequestOptions): Promise<EventPage>;
  sendEvent(conversationId: string, event: object, body?: { run?: boolean }, options?: RequestOptions): Promise<void>;
  runConversation(conversationId: string, options?: RequestOptions): Promise<unknown>;
  pauseConversation(conversationId: string, options?: RequestOptions): Promise<unknown>;
  interruptConversation(conversationId: string, options?: RequestOptions): Promise<unknown>;
  uploadFile(filePath: string, data: Uint8Array<ArrayBuffer>, options?: RequestOptions): Promise<unknown>;
  updateSecrets(
    conversationId: string,
    request: { secrets: Record<string, StaticSecret> },
    options?: RequestOptions,
  ): Promise<unknown>;
};

export type OpenHandsServerApi = {
  getHealth(options?: RequestOptions): Promise<unknown>;
  getServerInfo(options?: RequestOptions): Promise<Record<string, unknown>>;
};

export type OpenHandsApiOptions = {
  host: string;
  apiKey?: string;
  fetch?: FetchLike;
  requestTimeoutMs?: number;
};

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class OpenHandsHttpError extends Error {
  readonly status: number;
  readonly detail: string | null;
  readonly retryAfterMs: number | null;

  constructor(status: number, statusText: string, detail: string | null, retryAfterMs: number | null = null) {
    super(`HTTP request failed (${status} ${statusText})${detail ? `: ${detail}` : ""}`);
    this.name = "OpenHandsHttpError";
    this.status = status;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isOpenHandsHttpError(err: unknown): err is OpenHandsHttpError {
  return err instanceof OpenHandsHttpError;
}

function readDetail(body: string): string | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && "detail" in parsed) {
      const detail = (parsed as { detail: unknown }).detail;
      if (typeof detail === "string") return detail;
      return JSON.stringify(detail);
    }
  } catch {
    return trimmed.slice(0, 500);
  }
  return trimmed.slice(0, 500);
}

function readRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function createRequester(options: OpenHandsApiOptions) {
  const base = options.host.replace(/\/+$/, "");
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  return async function request<T>(
    method: "GET" | "POST",
    pathName: string,
    input: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      raw?: { body: Uint8Array<ArrayBuffer>; contentType: string };
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const url = new URL(`${base}${pathName}`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.apiKey) headers["X-Session-API-Key"] = options.apiKey;
    if (input.raw) headers["Content-Type"] = input.raw.contentType;
    else if (input.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await doFetch(url.toString(), {
      method,
      headers,
      ...(input.raw ? { body: input.raw.body } : input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
      signal: requestSignal(timeoutMs, input.signal),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new OpenHandsHttpError(
        response.status,
        response.statusText,
        readDetail(text),
        readRetryAfterMs(response.headers.get("retry-after")),
      );
    }
    if (!text.trim()) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  };
}

async function multipartFile(fileName: string, data: Uint8Array<ArrayBuffer>): Promise<{ body: Uint8Array<ArrayBuffer>; contentType: string }> {
  const form = new FormData();
  form.append("file", new Blob([data]), fileName);
  const encoded = new Request("http://multipart.invalid/", { method: "POST", body: form });
  return {
    body: new Uint8Array(await encoded.arrayBuffer()),
    contentType: encoded.headers.get("content-type") ?? "multipart/form-data",
  };
}

function conversationPath(conversationId: string, suffix = ""): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}${suffix}`;
}

export function createOpenHandsApi(options: OpenHandsApiOptions): OpenHandsConversationApi {
  const request = createRequester(options);
  return {
    createConversation: (payload, opts) =>
      request("POST", "/api/conversations", { body: payload, signal: opts?.signal }),
    getConversation: (conversationId, opts) =>
      request("GET", conversationPath(conversationId), { signal: opts?.signal }),
    searchEvents: (conversationId, search, opts) =>
      request("GET", conversationPath(conversationId, "/events/search"), { query: search, signal: opts?.signal }),
    sendEvent: async (conversationId, event, body, opts) => {
      await request("POST", conversationPath(conversationId, "/events"), {
        body: { ...event, ...(body?.run === undefined ? {} : { run: body.run }) },
        signal: opts?.signal,
      });
    },
    runConversation: (conversationId, opts) =>
      request("POST", conversationPath(conversationId, "/run"), { body: {}, signal: opts?.signal }),
    pauseConversation: (conversationId, opts) =>
      request("POST", conversationPath(conversationId, "/pause"), { body: {}, signal: opts?.signal }),
    interruptConversation: (conversationId, opts) =>
      request("POST", conversationPath(conversationId, "/interrupt"), { body: {}, signal: opts?.signal }),
    uploadFile: async (filePath, data, opts) => {
      const raw = await multipartFile(path.posix.basename(filePath), data);
      return request("POST", "/api/file/upload", { query: { path: filePath }, raw, signal: opts?.signal });
    },
    updateSecrets: (conversationId, secrets, opts) =>
      request("POST", conversationPath(conversationId, "/secrets"), { body: secrets, signal: opts?.signal }),
  };
}

export function createOpenHandsServerApi(options: OpenHandsApiOptions): OpenHandsServerApi {
  const request = createRequester(options);
  return {
    getHealth: (opts) => request("GET", "/health", { signal: opts?.signal }),
    getServerInfo: (opts) => request("GET", "/server_info", { signal: opts?.signal }),
  };
}

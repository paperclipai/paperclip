import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { Readable } from "node:stream";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { RemoteHttpConnectionPool } from "./remote-http-connection-pool.js";
import { classifyRemoteConnectionError, markRemoteConnectionFailure, recordRemoteConnectionAttempts } from "./remote-connection-failure.js";

import {
  isAlwaysDeniedLinkLocalIp,
  isPrivateOrReservedIp,
  normalizeIpAddress,
  resolveApprovedRemoteHttpAddresses,
  type RemoteHttpEndpointErrorFactory,
  type RemoteHttpEndpointGuardOptions,
} from "./remote-http-endpoint-guard.js";

/** Statuses whose HTTP semantics forbid a response body. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/**
 * Stands in for undici's `headersTimeout`/`bodyTimeout`, which the platform
 * `fetch` applied for free. Without it a remote server that accepts the
 * connection and then stays silent would hold the request open indefinitely —
 * the OAuth callers pass no `AbortSignal`, so nothing else would ever cut it
 * loose (PAP-17110).
 *
 * Deliberately far tighter than undici's 300 s: everything that reaches this
 * transport is metadata discovery, a token exchange, a DCR call or an MCP
 * JSON-RPC round trip, none of which has any business taking minutes. Callers
 * that own a longer budget — `tools/call`, which an operator can raise to 60 s —
 * pass `responseTimeoutMs` so this default never truncates it.
 */
export const DEFAULT_REMOTE_HTTP_RESPONSE_TIMEOUT_MS = 30_000;
const DNS_RESOLUTION_ERROR_CODES = new Set(["ENODATA", "ENOTFOUND", "EAI_AGAIN"]);

/** How a verified socket is opened. Overridable so tests can simulate a rebind. */
export type RemoteHttpSocketFactory = (target: {
  address: string;
  port: number;
  hostname: string;
  useTls: boolean;
}) => Socket;

export type GuardedRemoteHttpFetchOptions = RemoteHttpEndpointGuardOptions & {
  /** Builds the rejection thrown when the guard or the peer check fails. */
  error: RemoteHttpEndpointErrorFactory;
  /**
   * Test seam: opens the raw TCP socket. Production leaves this unset so the
   * socket is dialled at the approved address. A factory that connects
   * somewhere else stands in for a rebind below the DNS layer, and must still
   * be caught by the peer-address check.
   */
  socketFactory?: RemoteHttpSocketFactory;
  connectTimeoutMs?: number;
  /** Deadline for response headers, and idle deadline between body chunks. */
  responseTimeoutMs?: number;
  connectionPool?: RemoteHttpConnectionPool;
  /**
   * Platform `fetch`, used only for IP literals, which cannot be rebound.
   */
  unpinnedFetch?: typeof fetch;
};

/**
 * Fetch a remote endpoint without reopening the DNS-rebinding window the guard
 * just closed (PAP-17098).
 *
 * `assertPublicRemoteHttpEndpoint` used to hand its verdict to a bare global
 * `fetch`, which resolved the hostname a second time. An attacker who controls
 * the name server for the hostname could answer with a public address for the
 * guard's lookup and a loopback, RFC 1918 or link-local address for the
 * connection, reaching internal services and cloud metadata from the Paperclip
 * server. This function instead:
 *
 * 1. resolves and validates the hostname exactly once, keeping the approved
 *    address set;
 * 2. dials one of those approved addresses directly, so the socket layer never
 *    performs its own lookup;
 * 3. preserves the original hostname for the `Host` header, for TLS SNI and for
 *    certificate identity checking, so pinning is invisible to the peer;
 * 4. re-checks the address the socket actually connected to before a single
 *    request byte is written, which also covers a rebind below DNS; and
 * 5. never follows redirects — it behaves as `redirect: "manual"` so the caller
 *    re-runs the whole guard against every `Location` it decides to follow.
 *
 * URLs that already carry an IP literal need no pinning and keep platform
 * `fetch` semantics: no name resolution happens on
 *   either side of the guard, so there is no second answer to disagree with the
 *   first. `URL` has already normalised the literal (`0x7f.1`, `::ffff:7f00:1`)
 *   by the time the guard classifies it.
 */
export async function guardedRemoteHttpFetch(
  url: string | URL,
  init: RequestInit,
  options: GuardedRemoteHttpFetchOptions,
): Promise<Response> {
  const endpoint = url instanceof URL ? url : new URL(url);
  const literalHost = isIP(endpoint.hostname.replace(/^\[|\]$/g, "")) !== 0;
  if (options.connectionPool && !literalHost) return pooledRequest(endpoint, init, options, options.connectionPool);
  const approved = await resolveApprovedRemoteHttpAddresses(endpoint, options, options.error);
  const platformFetch = options.unpinnedFetch ?? fetch;
  if (literalHost) {
    try {
      return await platformFetch(endpoint.toString(), { ...init, redirect: "manual" });
    } catch (error) {
      if (isDnsResolutionError(error)) {
        const failure = options.error(
          "Remote MCP connection hostname could not be resolved",
          "remote_http_dns_failed",
        );
        if (classifyRemoteConnectionError(error) === "dns_failure") markRemoteConnectionFailure(failure, "dns_failure");
        throw failure;
      }
      throw error;
    }
  }
  return pinnedRequest(endpoint, approved, init, options);
}

async function pooledRequest(
  endpoint: URL,
  init: RequestInit,
  options: GuardedRemoteHttpFetchOptions,
  pool: RemoteHttpConnectionPool,
): Promise<Response> {
  init.signal?.throwIfAborted?.();
  return sendRequest({
    endpoint,
    hostname: endpoint.hostname.replace(/^\[|\]$/g, ""),
    port: endpoint.port ? Number(endpoint.port) : endpoint.protocol === "https:" ? 443 : 80,
    useTls: endpoint.protocol === "https:",
    connection: { pool, dial: () => openGuardedRemoteSocket(endpoint, null, options) },
    init,
    signal: init.signal ?? null,
    responseTimeoutMs: options.responseTimeoutMs ?? DEFAULT_REMOTE_HTTP_RESPONSE_TIMEOUT_MS,
    error: options.error,
  });
}

export async function openGuardedRemoteSocket(
  endpoint: URL,
  signal: AbortSignal | null,
  options: GuardedRemoteHttpFetchOptions,
): Promise<Socket> {
  const approved = await resolveApprovedRemoteHttpAddresses(endpoint, options, options.error);
  const useTls = endpoint.protocol === "https:";
  return dialApprovedAddress({
    approved,
    approvedSet: new Set(approved.map(normalizeIpAddress)),
    port: endpoint.port ? Number(endpoint.port) : useTls ? 443 : 80,
    hostname: endpoint.hostname.replace(/^\[|\]$/g, ""),
    useTls,
    signal,
    options,
  });
}

/** Node's platform fetch wraps DNS failures in TypeError.cause. */
function isDnsResolutionError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === "string" && DNS_RESOLUTION_ERROR_CODES.has(record.code)) return true;
    current = record.cause;
  }
  return false;
}

async function pinnedRequest(
  endpoint: URL,
  approved: string[],
  init: RequestInit,
  options: GuardedRemoteHttpFetchOptions,
): Promise<Response> {
  const useTls = endpoint.protocol === "https:";
  const hostname = endpoint.hostname.replace(/^\[|\]$/g, "");
  const port = endpoint.port ? Number(endpoint.port) : useTls ? 443 : 80;
  const approvedSet = new Set(approved.map(normalizeIpAddress));
  const signal = init.signal ?? null;

  signal?.throwIfAborted?.();

  const socket = await dialApprovedAddress({ approved, approvedSet, port, hostname, useTls, signal, options });

  try {
    return await sendRequest({
      endpoint,
      hostname,
      port,
      useTls,
      connection: { socket },
      init,
      signal,
      responseTimeoutMs: options.responseTimeoutMs ?? DEFAULT_REMOTE_HTTP_RESPONSE_TIMEOUT_MS,
      error: options.error,
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** An approved address that could not be reached, so the next one may be tried. */
class UnreachableAddressError extends Error {
  constructor(readonly reason: unknown) {
    super("Remote MCP approved address was unreachable");
  }
}

/**
 * Try the approved addresses in resolution order.
 *
 * `fetch` walks every A/AAAA record before giving up, so pinning to `approved[0]`
 * alone would break a multi-homed host whose first record happens to be dead. A
 * peer that fails the address check is a different matter — that is the rebinding
 * defence firing, not a reachability problem — so it fails closed immediately
 * rather than moving down the list.
 */
async function dialApprovedAddress(input: {
  approved: string[];
  approvedSet: Set<string>;
  port: number;
  hostname: string;
  useTls: boolean;
  signal: AbortSignal | null;
  options: GuardedRemoteHttpFetchOptions;
}): Promise<Socket | TLSSocket> {
  let lastReason: unknown;
  const failedAttempts: unknown[] = [];
  for (const address of input.approved) {
    input.signal?.throwIfAborted?.();
    try {
      return await openVerifiedSocket({ ...input, address });
    } catch (error) {
      if (!(error instanceof UnreachableAddressError)) {
        throw recordRemoteConnectionAttempts(error, [...failedAttempts, error]);
      }
      lastReason = error.reason;
      failedAttempts.push(error.reason);
    }
  }
  throw recordRemoteConnectionAttempts(lastReason
    ?? input.options.error("Remote MCP endpoint could not be reached", "remote_http_connect_failed"), failedAttempts);
}

/**
 * Connect to `address`, confirm the peer really is that approved address, and
 * only then complete the TLS handshake. Verifying before the handshake keeps
 * even a ClientHello off an internal service.
 */

function configuredRemoteHttpProxy(hostname: string, useTls: boolean, port: number): URL | undefined {
  const normalizedHost = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const noProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? "";

  const bypass = noProxy.split(",").some((item) => {
    let rule = item.trim().toLowerCase();
    if (!rule) return false;
    if (rule === "*") return true;

    let rulePort: number | undefined;
    if (rule.startsWith("[")) {
      const end = rule.indexOf("]");
      if (end < 0) return false;
      const suffix = rule.slice(end + 1);
      rule = rule.slice(1, end);
      if (suffix) {
        if (!/^:\d+$/.test(suffix)) return false;
        rulePort = Number(suffix.slice(1));
      }
    } else if (rule.includes(":") && rule.indexOf(":") === rule.lastIndexOf(":")) {
      const separator = rule.lastIndexOf(":");
      const candidatePort = rule.slice(separator + 1);
      if (!/^\d+$/.test(candidatePort)) return false;
      rulePort = Number(candidatePort);
      rule = rule.slice(0, separator);
    }

    if (rulePort !== undefined && rulePort !== port) return false;
    rule = rule.replace(/^\./, "");
    return normalizedHost === rule || normalizedHost.endsWith(`.${rule}`);
  });

  if (bypass) return undefined;

  const value = useTls
    ? process.env.HTTPS_PROXY || process.env.https_proxy
      || process.env.HTTP_PROXY || process.env.http_proxy
    : process.env.HTTP_PROXY || process.env.http_proxy
      || process.env.HTTPS_PROXY || process.env.https_proxy;

  if (!value) return undefined;

  const proxyUrl = new URL(value);
  if (proxyUrl.protocol !== "http:") {
    throw new Error("Pinned remote HTTP transport currently requires an http:// proxy URL");
  }
  return proxyUrl;
}

async function establishHttpProxyTunnel(
  socket: Socket,
  address: string,
  port: number,
  proxyUrl: URL,
  timeoutMs: number,
  signal: AbortSignal | null,
): Promise<void> {
  const targetHost = isIP(address) === 6 ? `[${address}]` : address;
  const authority = `${targetHost}:${port}`;

  let proxyAuth = "";
  if (proxyUrl.username || proxyUrl.password) {
    const credentials =
      `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
    proxyAuth = "Proxy-Authorization: Basic " +
      Buffer.from(credentials).toString("base64") + "\r\n";
  }

  const request =
    `CONNECT ${authority} HTTP/1.1\r\n` +
    `Host: ${authority}\r\n` +
    "Proxy-Connection: Keep-Alive\r\n" +
    proxyAuth +
    "\r\n";

  await new Promise<void>((resolve, reject) => {
    let response = Buffer.alloc(0);
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      // This helper owns the CONNECT handshake, so close the proxy socket
      // immediately when the handshake fails or is cancelled.
      socket.destroy();
      reject(error);
    };

    const onData = (chunk: Buffer) => {
      response = Buffer.concat([response, chunk]);
      if (response.length > 16384) {
        fail(new Error("HTTP proxy CONNECT response exceeded 16 KiB"));
        return;
      }

      const headerEnd = response.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;

      const header = response.subarray(0, headerEnd).toString("latin1");
      const statusLine = header.split("\r\n", 1)[0] ?? "";

      if (!/^HTTP\/1\.[01]\s+200(?:\s|$)/i.test(statusLine)) {
        fail(new Error(`HTTP proxy CONNECT rejected: ${statusLine}`));
        return;
      }

      const remainder = response.subarray(headerEnd + 4);
      settled = true;
      cleanup();

      if (remainder.length > 0) socket.unshift(remainder);
      resolve();
    };

    const onError = (error: Error) => fail(error);
    const onClose = () => fail(new Error("HTTP proxy closed before CONNECT completed"));
    const onAbort = () => fail(
      signal?.reason instanceof Error ? signal.reason : new Error("HTTP proxy CONNECT aborted"),
    );

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(
      () => fail(new Error(`HTTP proxy CONNECT timed out for ${authority}`)),
      timeoutMs,
    );
    timer.unref?.();

    if (signal?.aborted) {
      onAbort();
      return;
    }

    socket.write(request);
  });
}


async function openVerifiedSocket(input: {
  address: string;
  approvedSet: Set<string>;
  port: number;
  hostname: string;
  useTls: boolean;
  signal: AbortSignal | null;
  options: GuardedRemoteHttpFetchOptions;
}): Promise<Socket | TLSSocket> {
  const { address, approvedSet, port, hostname, useTls, signal, options } = input;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  const proxyUrl = options.socketFactory
    ? undefined
    : configuredRemoteHttpProxy(hostname, useTls, port);
  const proxyHost = proxyUrl?.hostname.replace(/^\[|\]$/g, "");

  if (proxyUrl && (!proxyHost || isIP(proxyHost) === 0)) {
    throw new Error(
      "Configure the HTTP proxy with an IP address when Paperclip uses a custom DNS resolver",
    );
  }

  const factory = options.socketFactory
    ?? ((target) => netConnect({
      host: proxyUrl ? proxyHost! : target.address,
      port: proxyUrl ? Number(proxyUrl.port || "80") : target.port,
    }));

  const raw = factory({ address, port, hostname, useTls });

  try {
    await once(raw, "connect", {
      signal,
      timeoutMs: connectTimeoutMs,
      what: proxyUrl ? "connect to HTTP proxy" : "connect to",
    });

    if (proxyUrl) {
      await establishHttpProxyTunnel(
        raw, address, port, proxyUrl, connectTimeoutMs, signal,
      );
    }
  } catch (error) {
    raw.destroy();
    if (signal?.aborted) throw error;
    throw new UnreachableAddressError(error);
  }

  const peer = raw.remoteAddress ? normalizeIpAddress(raw.remoteAddress) : null;

  // In proxy mode, CONNECT targets the already-approved IP literal.
  // The socket peer is therefore the configured proxy, not the remote server.
  const peerDenied = peer && !proxyUrl && (
    isAlwaysDeniedLinkLocalIp(peer)
    || (!options.allowPrivateNetwork && isPrivateOrReservedIp(peer))
  );

  const peerMatches = peer && (
    proxyUrl
      ? peer === normalizeIpAddress(proxyHost!)
      : approvedSet.has(peer)
  );

  if (!peer || peerDenied || !peerMatches) {
    raw.destroy();
    throw options.error(
      "Remote MCP connection resolved to an address that was not approved",
      "remote_http_private_endpoint",
    );
  }

  if (!useTls) return raw;


  const secure = tlsConnect({
    socket: raw,
    // The certificate is checked against the hostname the operator configured,
    // not the pinned address, and SNI carries that hostname too.
    servername: isIP(hostname) === 0 ? hostname : undefined,
    host: hostname,
  });
  try {
    await once(secure, "secureConnect", { signal, timeoutMs: connectTimeoutMs, what: "negotiate TLS with" });
  } catch (error) {
    secure.destroy();
    raw.destroy();
    if (signal?.aborted) throw error;
    throw new UnreachableAddressError(error);
  }
  return secure;
}

async function sendRequest(input: {
  endpoint: URL;
  hostname: string;
  port: number;
  useTls: boolean;
  connection: { socket: Socket } | { pool: RemoteHttpConnectionPool; dial: () => Promise<Socket> };
  init: RequestInit;
  signal: AbortSignal | null;
  responseTimeoutMs: number;
  error: RemoteHttpEndpointErrorFactory;
}): Promise<Response> {
  const { endpoint, hostname, port, useTls, connection, init, signal, responseTimeoutMs, error } = input;
  const headers = new Headers(init.headers);
  const body = readRequestBody(init.body);
  const method = (init.method ?? "GET").toUpperCase();

  // Raw node:http requests do not add the default User-Agent that `fetch` and
  // curl send. Some provider CDNs reject an absent User-Agent before the MCP or
  // OAuth service sees the request (Coda returns 403 instead of its 401 OAuth
  // challenge), so give every guarded request a stable, non-identifying client
  // token while preserving an explicit caller value.
  if (!headers.has("user-agent")) headers.set("user-agent", "Paperclip/1.0");
  if (body !== undefined && !headers.has("content-length") && !headers.has("transfer-encoding")) {
    headers.set("content-length", String(body.byteLength));
  }
  if (init.body instanceof URLSearchParams && !headers.has("content-type")) {
    headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
  }
  // `URL.host` already drops the port when it is the protocol default, so the
  // peer sees the same `Host` a plain `fetch` would have sent.
  headers.set("host", endpoint.host);

  const pooled = "pool" in connection;
  const requestFn = useTls && !pooled ? httpsRequest : httpRequest;
  const message = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = requestFn({
      method,
      // `createConnection` returns the socket that was already verified, so no
      // hostname reaches the socket layer and no second lookup can happen. It is
      // only honoured while `agent` stays unset, so do not pass one.
      ...(pooled
        ? { agent: connection.pool, pooled: { origin: endpoint.origin, dial: connection.dial } }
        : { createConnection: () => connection.socket }),
      host: hostname,
      port,
      path: `${endpoint.pathname}${endpoint.search}`,
      headers: Object.fromEntries(headers.entries()),
      setHost: false,
      ...(signal ? { signal } : {}),
    }, resolve);
    req.on("error", reject);
    // Headers deadline. `req.setTimeout` is socket-idle based, which a server
    // that dribbles bytes could reset forever, so hold a hard timer instead.
    const headersTimer = setTimeout(() => {
      // Destroying the request tears the socket down too, so a silent peer costs
      // neither a pending handler nor a leaked descriptor.
      req.destroy(markRemoteConnectionFailure(error("Remote MCP endpoint did not respond in time", "remote_http_response_timeout"), "connection_timeout"));
    }, responseTimeoutMs);
    headersTimer.unref?.();
    req.on("response", () => clearTimeout(headersTimer));
    req.on("error", () => clearTimeout(headersTimer));
    if (body !== undefined) req.write(body);
    req.end();
  });

  // Body idle deadline, mirroring undici's `bodyTimeout`: a stalled stream is
  // destroyed so `response.text()` rejects instead of hanging the caller.
  message.setTimeout(responseTimeoutMs, () => {
    message.destroy(markRemoteConnectionFailure(error("Remote MCP endpoint stalled mid-response", "remote_http_response_timeout"), "connection_timeout"));
  });
  // A finished response must not leave an armed socket timer behind, or a later
  // reader of the same socket inherits a deadline it never asked for.
  const disarm = () => message.setTimeout(0);
  if (!pooled) {
    message.once("end", disarm);
    message.once("close", disarm);
  }

  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(message.headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) responseHeaders.append(key, entry);
    } else if (value !== undefined) {
      responseHeaders.append(key, value);
    }
  }

  const status = message.statusCode ?? 502;
  const nullBody = NULL_BODY_STATUSES.has(status) || method === "HEAD";
  if (nullBody) message.resume();

  return new Response(
    nullBody ? null : (Readable.toWeb(decodedBody(message, responseHeaders)) as unknown as ReadableStream<Uint8Array>),
    { status, statusText: message.statusMessage ?? "", headers: responseHeaders },
  );
}

/**
 * Match `fetch`'s content decoding. `node:http` hands back the raw bytes, so a
 * server that compresses without being asked would otherwise turn into a JSON
 * parse failure that looks like a broken MCP server.
 */
function decodedBody(message: IncomingMessage, headers: Headers): Readable {
  const encoding = (message.headers["content-encoding"] ?? "").trim().toLowerCase();
  const decoder = encoding === "gzip" || encoding === "x-gzip"
    ? createGunzip()
    : encoding === "deflate"
      ? createInflate()
      : encoding === "br"
        ? createBrotliDecompress()
        : null;
  if (!decoder) return message;
  headers.delete("content-encoding");
  headers.delete("content-length");
  message.on("error", (error) => decoder.destroy(error));
  return message.pipe(decoder);
}

function readRequestBody(body: RequestInit["body"]): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("Guarded remote HTTP requests only support string, URLSearchParams and buffer bodies");
}

function once(
  emitter: Socket,
  event: string,
  input: { signal: AbortSignal | null; timeoutMs: number; what: string },
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      settle(markRemoteConnectionFailure(new Error(`Timed out trying to ${input.what} the remote MCP endpoint`), "connection_timeout"));
    }, input.timeoutMs);
    timer.unref?.();

    const onAbort = () => settle(input.signal?.reason ?? new Error("Remote MCP request was aborted"));

    function settle(error?: Error) {
      clearTimeout(timer);
      emitter.off(event, onSuccess);
      emitter.off("error", onError);
      input.signal?.removeEventListener?.("abort", onAbort);
      if (error) reject(error);
      else resolve();
    }
    function onSuccess() {
      settle();
    }
    function onError(error: Error) {
      settle(error);
    }

    emitter.once(event, onSuccess);
    emitter.once("error", onError);
    input.signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

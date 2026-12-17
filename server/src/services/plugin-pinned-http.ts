import type { IncomingMessage, RequestOptions as HttpRequestOptions } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/**
 * A plugin fetch target whose hostname was already resolved and validated
 * (SSRF checks). Requests connect straight to these addresses so DNS is never
 * resolved a second time, while Host and TLS SNI keep the original hostname.
 */
export interface ValidatedFetchTarget {
  parsedUrl: URL;
  /** Safe resolved addresses, in the order DNS returned them. Never empty. */
  resolvedAddresses: string[];
  hostHeader: string;
  tlsServername?: string;
  useTls: boolean;
}

export interface PinnedHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * How long one address gets to accept the TCP connection before the next
 * resolved address is tried. Only applies when another address remains.
 */
export const PINNED_CONNECT_TIMEOUT_MS = 5_000;

const MAX_RESPONSE_BODY_BYTES = 200 * 1024 * 1024; // 200 MB

/** Error raised before the socket connected: nothing was sent, so another address is safe to try. */
export class PinnedConnectError extends Error {
  readonly address: string;
  readonly original: unknown;

  constructor(address: string, original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "PinnedConnectError";
    this.address = address;
    this.original = original;
  }
}

function buildPinnedRequestOptions(
  target: ValidatedFetchTarget,
  address: string,
  init?: RequestInit,
): { options: HttpRequestOptions & { servername?: string }; body: string | undefined } {
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  const body = init?.body === undefined || init?.body === null
    ? undefined
    : typeof init.body === "string"
      ? init.body
      : String(init.body);

  headers.set("Host", target.hostHeader);
  if (body !== undefined && !headers.has("content-length") && !headers.has("transfer-encoding")) {
    headers.set("content-length", String(Buffer.byteLength(body)));
  }

  const pathname = `${target.parsedUrl.pathname}${target.parsedUrl.search}`;
  const auth = target.parsedUrl.username || target.parsedUrl.password
    ? `${decodeURIComponent(target.parsedUrl.username)}:${decodeURIComponent(target.parsedUrl.password)}`
    : undefined;

  return {
    options: {
      protocol: target.parsedUrl.protocol,
      host: address,
      port: target.parsedUrl.port
        ? Number(target.parsedUrl.port)
        : target.useTls
          ? 443
          : 80,
      path: pathname,
      method,
      headers: Object.fromEntries(headers.entries()),
      auth,
      servername: target.tlsServername,
    },
    body,
  };
}

/**
 * Sends one request to a single pinned address. Failures that happen before the
 * socket connects are raised as {@link PinnedConnectError}.
 */
export async function executePinnedHttpRequest(
  target: ValidatedFetchTarget,
  address: string,
  init: RequestInit | undefined,
  signal: AbortSignal,
  connectTimeoutMs?: number,
): Promise<PinnedHttpResponse> {
  const { options, body } = buildPinnedRequestOptions(target, address, init);

  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const requestFn = target.useTls ? httpsRequest : httpRequest;
    const req = requestFn({ ...options, signal }, resolve);
    let connected = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;

    req.on("socket", (socket) => {
      const markConnected = () => {
        connected = true;
        if (connectTimer) clearTimeout(connectTimer);
      };
      if (!socket.connecting) {
        markConnected();
        return;
      }
      socket.once("connect", markConnected);
      if (connectTimeoutMs !== undefined) {
        connectTimer = setTimeout(() => {
          req.destroy(new Error(`connect to ${address} timed out after ${connectTimeoutMs}ms`));
        }, connectTimeoutMs);
      }
    });

    req.on("error", (error) => {
      if (connectTimer) clearTimeout(connectTimer);
      reject(!connected && !signal.aborted ? new PinnedConnectError(address, error) : error);
    });

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  await new Promise<void>((resolve, reject) => {
    response.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_RESPONSE_BODY_BYTES) {
        chunks.length = 0;
        response.destroy(new Error(`Response body exceeded ${MAX_RESPONSE_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(buf);
    });
    response.on("end", resolve);
    response.on("error", reject);
  });

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) {
      headers[key] = value.join(", ");
    } else if (value !== undefined) {
      headers[key] = value;
    }
  }

  return {
    status: response.statusCode ?? 500,
    statusText: response.statusMessage ?? "",
    headers,
    body: Buffer.concat(chunks).toString("utf8"),
  };
}

/**
 * Tries the resolved addresses in order. An address that cannot be connected to
 * (refused, unreachable, or slower than the connect timeout) is skipped; any
 * failure after the connection is established is returned as is, because the
 * request may already have reached the server.
 */
export async function executePinnedHttpRequestWithFailover(
  target: ValidatedFetchTarget,
  init: RequestInit | undefined,
  signal: AbortSignal,
  options: {
    connectTimeoutMs?: number;
    attempt?: typeof executePinnedHttpRequest;
  } = {},
): Promise<PinnedHttpResponse> {
  const attempt = options.attempt ?? executePinnedHttpRequest;
  const connectTimeoutMs = options.connectTimeoutMs ?? PINNED_CONNECT_TIMEOUT_MS;
  const addresses = target.resolvedAddresses;
  for (let index = 0; ; index += 1) {
    const address = addresses[index]!;
    const isLast = index === addresses.length - 1;
    try {
      return await attempt(target, address, init, signal, isLast ? undefined : connectTimeoutMs);
    } catch (error) {
      if (!(error instanceof PinnedConnectError)) throw error;
      if (isLast || signal.aborted) throw error.original instanceof Error ? error.original : error;
    }
  }
}

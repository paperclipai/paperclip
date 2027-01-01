import { HttpError, unprocessable } from "../errors.js";
import * as remoteHttpFetch from "./remote-http-fetch.js";

const MAX_GH_REDIRECTS = 3;
export const DEFAULT_GH_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_GH_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function isGitHubDotCom(hostname: string) {
  const h = hostname.toLowerCase();
  return h === "github.com" || h === "www.github.com";
}

export function gitHubApiBase(hostname: string) {
  return isGitHubDotCom(hostname) ? "https://api.github.com" : `https://${hostname}/api/v3`;
}

export function gitHubGraphqlUrl(hostname: string) {
  return isGitHubDotCom(hostname) ? "https://api.github.com/graphql" : `https://${hostname}/api/graphql`;
}

export function resolveRawGitHubUrl(hostname: string, owner: string, repo: string, ref: string, filePath: string) {
  const p = filePath.replace(/^\/+/, "");
  return isGitHubDotCom(hostname)
    ? `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${p}`
    : `https://${hostname}/raw/${owner}/${repo}/${ref}/${p}`;
}

function parseSafeHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw unprocessable("Invalid remote GitHub URL");
  }
  if (parsed.protocol !== "https:") {
    throw unprocessable("Remote GitHub URLs must use HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw unprocessable("Remote GitHub URLs must not contain embedded credentials");
  }
  return parsed;
}

function stripCrossOriginAuthHeaders(headers: HeadersInit | undefined): Headers | undefined {
  if (!headers) return undefined;
  const sanitized = new Headers(headers);
  sanitized.delete("authorization");
  sanitized.delete("proxy-authorization");
  sanitized.delete("cookie");
  return sanitized;
}

export async function ghFetch(url: string, init?: RequestInit): Promise<Response> {
  let currentUrl = parseSafeHttpsUrl(url);
  const timeoutSignal = AbortSignal.timeout(DEFAULT_GH_FETCH_TIMEOUT_MS);
  const requestSignal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  let requestInit: RequestInit = { ...(init ?? {}), signal: requestSignal };
  for (let hop = 0; hop <= MAX_GH_REDIRECTS; hop += 1) {
    let response: Response;
    try {
      response = await remoteHttpFetch.guardedRemoteHttpFetch(currentUrl, requestInit, {
        allowPrivateNetwork: false,
        responseTimeoutMs: DEFAULT_GH_FETCH_TIMEOUT_MS,
        error: (message) => unprocessable(message),
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (init?.signal?.aborted) throw error;
      if (timeoutSignal.aborted) {
        throw unprocessable(`Timed out while fetching remote GitHub resource from ${currentUrl.hostname}`);
      }
      throw unprocessable(
        `Could not connect to ${currentUrl.hostname} — ensure the URL points to a GitHub or GitHub Enterprise instance`,
      );
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    const location = response.headers.get("location");
    if (!location) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    if (hop === MAX_GH_REDIRECTS) {
      throw unprocessable("Too many redirects while fetching remote GitHub resource");
    }
    const nextUrl = parseSafeHttpsUrl(new URL(location, currentUrl).toString());
    if (nextUrl.origin !== currentUrl.origin && requestInit.headers) {
      requestInit = {
        ...requestInit,
        headers: stripCrossOriginAuthHeaders(requestInit.headers),
      };
    }
    currentUrl = nextUrl;
  }
  throw unprocessable("Too many redirects while fetching remote GitHub resource");
}

export async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number = DEFAULT_GH_MAX_RESPONSE_BYTES,
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw unprocessable(`Remote response exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw unprocessable(`Remote response exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw unprocessable(`Remote response exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes: number = DEFAULT_GH_MAX_RESPONSE_BYTES,
): Promise<string> {
  const buf = await readBoundedResponseBuffer(response, maxBytes);
  return new TextDecoder("utf-8").decode(buf);
}

export async function readBoundedResponseJson<T>(
  response: Response,
  maxBytes: number = DEFAULT_GH_MAX_RESPONSE_BYTES,
): Promise<T> {
  const text = await readBoundedResponseText(response, maxBytes);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw unprocessable("Remote GitHub response was not valid JSON");
  }
}

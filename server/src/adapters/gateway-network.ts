import type { Socket } from "node:net";
import type { HermesGatewayNetwork } from "@paperclipai/hermes-paperclip-adapter/gateway/server";
import type { OpenClawGatewayNetwork } from "@paperclipai/adapter-openclaw-gateway/server";
import { isCloudManagedInstance } from "../services/cloud-instance.js";
import { readRemoteConnectionFailure } from "../services/remote-connection-failure.js";
import { guardedHttpAdapterFetch, HttpAdapterEndpointError, openGuardedHttpAdapterSocket } from "./http/remote-fetch.js";

const GATEWAY_RESPONSE_TIMEOUT_MS = 300_000;

export function gatewayAdapterNetwork(): (HermesGatewayNetwork & OpenClawGatewayNetwork) | undefined {
  if (!isCloudManagedInstance()) return undefined;
  return { fetch: gatewayFetch, openSocket: openGatewaySocket };
}

async function gatewayFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await guardedHttpAdapterFetch(url, init, { responseTimeoutMs: GATEWAY_RESPONSE_TIMEOUT_MS });
  } catch (error) {
    if (!(error instanceof Error) || error.name === "AbortError" || init.signal?.aborted || error instanceof TypeError) throw error;
    const reason = readRemoteConnectionFailure(error);
    if (error instanceof HttpAdapterEndpointError && !reason) throw error;
    const code = reason === "dns_failure" ? "ENOTFOUND" : reason === "connection_timeout" ? "ETIMEDOUT" : null;
    throw new TypeError("fetch failed", { cause: code ? Object.assign(new Error(error.message), { code }) : error });
  }
}

function openGatewaySocket(url: string, signal: AbortSignal): Promise<Socket> {
  const endpoint = new URL(url);
  endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
  return openGuardedHttpAdapterSocket(endpoint, signal);
}

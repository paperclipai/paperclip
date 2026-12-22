import type { Socket } from "node:net";
import type { HermesGatewayNetwork } from "@paperclipai/hermes-paperclip-adapter/gateway/server";
import type { OpenClawGatewayNetwork } from "@paperclipai/adapter-openclaw-gateway/server";
import { isCloudManagedInstance } from "../services/cloud-instance.js";
import { readRemoteConnectionFailure } from "../services/remote-connection-failure.js";
import { RemoteHttpConnectionPool } from "../services/remote-http-connection-pool.js";
import { guardedHttpAdapterFetch, HttpAdapterEndpointError, openGuardedHttpAdapterSocket } from "./http/remote-fetch.js";

const GATEWAY_RESPONSE_TIMEOUT_MS = 300_000;
const GATEWAY_IDLE_CONNECTION_MS = 15_000;

export function gatewayAdapterNetwork(): (HermesGatewayNetwork & OpenClawGatewayNetwork) | undefined {
  if (!isCloudManagedInstance()) return undefined;
  const pool = new RemoteHttpConnectionPool(GATEWAY_IDLE_CONNECTION_MS);
  return {
    fetch: (url, init, options) => gatewayFetch(url, init, options?.reuseConnection ? pool : undefined),
    openSocket: openGatewaySocket,
    isAddressRefusal: (error) => error instanceof HttpAdapterEndpointError && error.code === "remote_http_private_endpoint",
    isTimeout: (error) => error instanceof Error && (error as NodeJS.ErrnoException).code === "ETIMEDOUT",
  };
}

async function gatewayFetch(url: string, init: RequestInit, connectionPool?: RemoteHttpConnectionPool): Promise<Response> {
  const convert = (error: unknown) => init.signal?.aborted ? error : gatewayTransportError(error);
  let response: Response;
  try {
    response = await guardedHttpAdapterFetch(url, init, { responseTimeoutMs: GATEWAY_RESPONSE_TIMEOUT_MS, connectionPool });
  } catch (error) {
    throw convert(error);
  }
  if (!response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(convert(error));
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function gatewayTransportError(error: unknown): unknown {
  if (!(error instanceof Error) || error.name === "AbortError" || error instanceof TypeError) return error;
  const failure = gatewayFailure(error);
  if (error instanceof HttpAdapterEndpointError && !failure) return error;
  return new TypeError("fetch failed", { cause: failure ?? error });
}

function gatewayFailure(error: unknown): Error | null {
  const reason = readRemoteConnectionFailure(error);
  if (reason === "dns_failure") return Object.assign(new Error("The gateway host name could not be resolved"), { code: "ENOTFOUND" });
  if (reason === "connection_timeout") return Object.assign(new Error("The gateway did not respond in time"), { code: "ETIMEDOUT" });
  return null;
}

async function openGatewaySocket(url: string, signal: AbortSignal): Promise<Socket> {
  const endpoint = new URL(url);
  endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
  try {
    return await openGuardedHttpAdapterSocket(endpoint, signal);
  } catch (error) {
    throw gatewayFailure(error) ?? error;
  }
}

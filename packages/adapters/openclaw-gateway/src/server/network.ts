import type { Socket } from "node:net";
import type { ClientOptions } from "ws";

/** Supplied by a host that controls which addresses the gateway connection may reach. */
export interface OpenClawGatewayNetwork {
  /** Resolves with a connected socket (with TLS for wss), or rejects when the address is not allowed. */
  openSocket(url: string, signal: AbortSignal): Promise<Socket>;
}

/** The connection for one WebSocket. Without a network, `ws` opens its own. */
export async function gatewayConnection(
  network: OpenClawGatewayNetwork | undefined,
  url: string,
  timeoutMs: number,
): Promise<Pick<ClientOptions, "createConnection">> {
  if (!network) return {};
  const socket = await network.openSocket(url, AbortSignal.timeout(timeoutMs));
  return { createConnection: () => socket };
}

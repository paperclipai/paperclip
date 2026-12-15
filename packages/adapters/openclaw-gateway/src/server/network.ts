import type { Socket } from "node:net";
import type { ClientOptions } from "ws";

export interface OpenClawGatewayNetwork {
  openSocket(url: string, signal: AbortSignal): Promise<Socket>;
}

export async function gatewayConnection(
  network: OpenClawGatewayNetwork | undefined,
  url: string,
  timeoutMs: number,
): Promise<Pick<ClientOptions, "createConnection">> {
  if (!network) return {};
  const socket = await network.openSocket(url, AbortSignal.timeout(timeoutMs));
  return { createConnection: () => socket };
}

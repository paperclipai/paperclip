import type { Socket } from "node:net";
import { WebSocket, type ClientOptions } from "ws";

export interface OpenClawGatewayNetwork {
  openSocket(url: string, signal: AbortSignal): Promise<Socket>;
  isAddressRefusal(error: unknown): boolean;
  isTimeout(error: unknown): boolean;
}

export class GatewayAddressRefusedError extends Error {}
export class GatewayOpenTimeoutError extends Error {}

export async function openGatewaySocket(
  network: OpenClawGatewayNetwork | undefined,
  url: string,
  timeoutMs: number,
): Promise<Socket | null> {
  if (!network) return null;
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return await network.openSocket(url, deadline);
  } catch (error) {
    if (network.isAddressRefusal(error)) {
      throw new GatewayAddressRefusedError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    if (deadline.aborted || network.isTimeout(error)) {
      throw new GatewayOpenTimeoutError("gateway websocket open timeout", { cause: error });
    }
    throw error;
  }
}

export function createGatewayWebSocket(url: string, options: ClientOptions, socket: Socket | null): WebSocket {
  try {
    return new WebSocket(url, socket ? { ...options, createConnection: () => socket } : options);
  } catch (error) {
    socket?.destroy();
    throw error;
  }
}

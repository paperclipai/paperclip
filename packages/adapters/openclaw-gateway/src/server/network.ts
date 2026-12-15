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
  const socket = await network.openSocket(url, AbortSignal.timeout(timeoutMs)).catch((error: unknown) => {
    const { code, name } = error as NodeJS.ErrnoException;
    if (code === "ETIMEDOUT" || name === "TimeoutError") throw new Error("gateway websocket open timeout", { cause: error });
    throw error;
  });
  return { createConnection: () => socket };
}

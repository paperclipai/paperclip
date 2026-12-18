import { Agent, type ClientRequestArgs } from "node:http";
import type { Socket } from "node:net";

export type PooledRemoteConnection = { origin: string; dial: () => Promise<Socket> };

export class RemoteHttpConnectionPool extends Agent {
  constructor(idleTimeoutMs: number) {
    super({ keepAlive: true, timeout: idleTimeoutMs });
  }

  override getName(options?: ClientRequestArgs & { pooled?: PooledRemoteConnection }): string {
    return options?.pooled?.origin ?? super.getName(options);
  }

  override createConnection(
    options: ClientRequestArgs & { pooled?: PooledRemoteConnection },
    callback?: (error: Error | null, socket: Socket) => void,
  ): undefined {
    if (!options.pooled || !callback) throw new Error("A pooled connection needs a checked dial function");
    options.pooled.dial().then(
      (socket) => callback(null, socket),
      (error: Error) => callback(error, undefined as never),
    );
  }
}

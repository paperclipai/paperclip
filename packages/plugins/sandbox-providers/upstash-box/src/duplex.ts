import { randomUUID } from "node:crypto";
import type { Box, ExecSessionHandle } from "@upstash/box";
import { decodeChannelBytes } from "@paperclipai/plugin-sdk";
import type {
  PluginDuplexChannelCloseParams,
  PluginDuplexChannelCloseResult,
  PluginDuplexChannelOpenParams,
  PluginDuplexChannelOpenResult,
  PluginDuplexChannelStopParams,
  PluginDuplexChannelWriteParams,
} from "@paperclipai/plugin-sdk/protocol";

export interface DuplexNotifier {
  data(hostRouteId: string, workerSessionId: string, chunk: Uint8Array): void;
  exit(hostRouteId: string, workerSessionId: string, exitCode: number | null, transportClosed?: boolean): void;
}

interface DuplexEntry {
  hostRouteId: string;
  workerSessionId: string;
  boxId: string;
  session: ExecSessionHandle;
}

/**
 * Persistent duplex channels (the sandbox callback bridge's HTTP/2 transport),
 * each one a non-TTY `exec.session`: stdin is the channel input, stdout is the
 * channel output, byte for byte. Stderr is not part of the channel, so it can't
 * corrupt the stream. Open and Close are keyed by the host route ID; Write and
 * Stop act only on the exact route and worker session pair.
 */
export class DuplexChannelRegistry {
  private readonly byRoute = new Map<string, DuplexEntry>();
  private readonly opening = new Set<string>();
  /** Routes closed while their open was still in flight. */
  private readonly closedWhileOpening = new Set<string>();

  constructor(private readonly notifier: () => DuplexNotifier) {}

  async open(box: Box, params: PluginDuplexChannelOpenParams): Promise<PluginDuplexChannelOpenResult> {
    const argv = [...params.command];
    if (argv.length === 0 || argv.some((part) => typeof part !== "string")) throw new Error("The duplex channel command is not valid.");
    if (this.byRoute.has(params.hostRouteId) || this.opening.has(params.hostRouteId)) {
      throw new Error("A duplex channel is already open for this route.");
    }
    const hostRouteId = params.hostRouteId;
    const workerSessionId = randomUUID();
    const notifier = this.notifier();
    this.opening.add(hostRouteId);
    let session: ExecSessionHandle;
    try {
      // argv runs the program directly, with no shell to interpret its elements.
      session = await box.exec.session({
        argv,
        tty: false,
        onStdout: (bytes) => {
          if (bytes.length > 0) notifier.data(hostRouteId, workerSessionId, bytes);
        },
      });
    } finally {
      this.opening.delete(hostRouteId);
    }
    if (this.closedWhileOpening.delete(hostRouteId)) {
      session.close();
      throw new Error("The duplex channel was closed while it was opening.");
    }
    const entry: DuplexEntry = { hostRouteId, workerSessionId, boxId: box.id, session };
    this.byRoute.set(hostRouteId, entry);
    void session.wait().then((code) => code, () => -1).then((code) => {
      // -1: the transport closed without an exit code.
      if (code === -1) notifier.exit(hostRouteId, workerSessionId, null, true);
      else notifier.exit(hostRouteId, workerSessionId, code);
    });
    return { hostRouteId, workerSessionId };
  }

  async write(params: PluginDuplexChannelWriteParams): Promise<void> {
    const entry = this.exact(params);
    if (!entry) throw new Error("No open duplex channel matches this route.");
    const bytes = decodeChannelBytes(params.data);
    if (bytes === null) throw new Error("The duplex channel input is not valid channel bytes.");
    if (bytes.length > 0) entry.session.write(bytes);
  }

  async stop(params: PluginDuplexChannelStopParams): Promise<void> {
    const entry = this.exact(params);
    if (!entry) return;
    entry.session.kill("TERM");
  }

  /** Forgets the channel and hangs up its session, which ends the process. Idempotent. */
  async close(params: PluginDuplexChannelCloseParams): Promise<PluginDuplexChannelCloseResult> {
    const entry = this.byRoute.get(params.hostRouteId);
    if (entry) {
      this.forget(entry);
      return { hostRouteId: params.hostRouteId, workerSessionId: entry.workerSessionId };
    }
    if (this.opening.has(params.hostRouteId)) this.closedWhileOpening.add(params.hostRouteId);
    return { hostRouteId: params.hostRouteId };
  }

  closeOnBox(boxId: string): void {
    for (const entry of [...this.byRoute.values()]) if (entry.boxId === boxId) this.forget(entry);
  }

  closeAll(): void {
    for (const entry of [...this.byRoute.values()]) this.forget(entry);
  }

  private exact(params: { hostRouteId: string; workerSessionId: string }): DuplexEntry | null {
    const entry = this.byRoute.get(params.hostRouteId);
    return entry && entry.workerSessionId === params.workerSessionId ? entry : null;
  }

  private forget(entry: DuplexEntry): void {
    this.byRoute.delete(entry.hostRouteId);
    try {
      entry.session.close();
    } catch {
      // Already closed.
    }
  }
}

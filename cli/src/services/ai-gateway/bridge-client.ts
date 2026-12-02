import WebSocket from "ws";
import {
  AI_GATEWAY_BRIDGE_CONNECT_PATH,
  aiGatewayBridgeServerFrameSchema,
  type AiGatewayBridgeClientFrame,
  type AiGatewayBridgeHelloFrame,
  type AiGatewayBridgeRequestFrame,
  type AiGatewayBridgeServerFrame,
} from "@paperclipai/shared";

export interface BridgeDisconnect {
  code: number;
  reason: string;
  fatal: boolean;
  message: string;
}

export interface BridgeClientOptions {
  apiBaseUrl: string;
  connectionId: string;
  token: string;
  hello: Omit<AiGatewayBridgeHelloFrame, "type">;
  onRequest: (
    client: AiGatewayBridgeClient,
    frame: AiGatewayBridgeRequestFrame,
  ) => void;
  onCancel: (requestId: string, reason?: string) => void;
  onDisconnect: (disconnect: BridgeDisconnect) => void;
}

function bridgeUrl(input: BridgeClientOptions): string {
  const url = new URL(input.apiBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}${AI_GATEWAY_BRIDGE_CONNECT_PATH}/${input.connectionId}`;
  return url.toString();
}

export class AiGatewayBridgeClient {
  private readonly options: BridgeClientOptions;
  private socket: WebSocket | null = null;
  private intentionalClose = false;
  private ready = false;
  private closedResolve: ((disconnect: BridgeDisconnect) => void) | null = null;
  private readonly closed: Promise<BridgeDisconnect>;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((err: Error) => void) | null = null;
  lastClose: BridgeDisconnect | null = null;

  constructor(options: BridgeClientOptions) {
    this.options = options;
    this.closed = new Promise((resolve) => {
      this.closedResolve = resolve;
    });
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
      // Keep the bridge credential out of the URL so proxies and access logs cannot capture it.
      const socket = new WebSocket(bridgeUrl(this.options), {
        headers: { authorization: `Bearer ${this.options.token}` },
      });
      this.socket = socket;

      socket.on("open", () => {
        this.send({
          type: "hello",
          ...this.options.hello,
        });
      });

      socket.on("message", (data, isBinary) => {
        if (isBinary) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString());
        } catch {
          return;
        }
        const frame = aiGatewayBridgeServerFrameSchema.safeParse(parsed);
        if (!frame.success) return;
        this.handleFrame(frame.data);
      });

      socket.on("unexpected-response", (request, response) => {
        const status = response.statusCode ?? 0;
        const fatal = status === 401 || status === 403 || status === 404;
        const message = fatal
          ? `The server rejected the gateway bridge (HTTP ${status}).`
          : `The server bridge endpoint returned HTTP ${status}.`;
        request.destroy();
        this.failConnect(new Error(message), fatal);
        this.finish({
          code: status,
          reason: message,
          fatal,
          message,
        });
        response.resume();
      });

      socket.on("error", (err) => {
        if (!this.ready) this.failConnect(err, false);
      });

      socket.on("close", (code, reasonBuffer) => {
        const reason = reasonBuffer.toString();
        const fatal = code === 1008 || code === 4000;
        const message = fatal
          ? reason || "The server closed the gateway bridge."
          : "The local gateway bridge disconnected.";
        if (!this.ready) this.failConnect(new Error(message), fatal);
        this.finish({ code, reason, fatal, message });
      });
    });
  }

  waitForClose(): Promise<BridgeDisconnect> {
    return this.closed;
  }

  send(frame: AiGatewayBridgeClientFrame): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (!this.ready && frame.type !== "hello") return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.intentionalClose = true;
    try {
      this.socket?.close(1000, "gateway client shutdown");
    } catch {
      this.socket?.terminate();
    }
  }

  private handleFrame(frame: AiGatewayBridgeServerFrame): void {
    if (frame.type === "ready") {
      this.ready = true;
      this.connectResolve?.();
      this.connectResolve = null;
      this.connectReject = null;
      return;
    }
    if (frame.type === "request") {
      this.options.onRequest(this, frame);
      return;
    }
    if (frame.type === "cancel") {
      this.options.onCancel(frame.requestId, frame.reason);
      return;
    }
    if (frame.type === "ping") {
      this.send({ type: "pong" });
    }
  }

  private failConnect(err: Error, fatal: boolean): void {
    if (this.connectReject) {
      const reject = this.connectReject;
      this.connectReject = null;
      this.connectResolve = null;
      reject(Object.assign(err, { fatal }));
    }
  }


  private finish(disconnect: BridgeDisconnect): void {
    if (this.lastClose) return;
    this.lastClose = disconnect;
    this.ready = false;
    this.socket = null;
    this.options.onDisconnect(disconnect);
    this.closedResolve?.(disconnect);
    this.closedResolve = null;
  }
}

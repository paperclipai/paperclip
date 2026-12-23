import WebSocket from "ws";
import { REMOTE_RUNNER_RECONNECT_GRACE_MS } from "../services/native-runtime/native-runner-recovery-contract.js";
import type { RunnerIngressEndpoint } from "@paperclipai/adapter-utils/runner-connectivity";
import type {
  DurablePrpControlPlane,
  PrpWireConnection,
  TransportCloseReason,
} from "../vendor/paperclip-runner/index.js";

const DEFAULT_STARTUP_DEADLINE_MS = 60_000;
const DEFAULT_RECOVERY_GRACE_MS = REMOTE_RUNNER_RECONNECT_GRACE_MS;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const INITIAL_STARTUP_CONNECT_DELAYS_MS = [40, 80, 150, 250, 500, 1_000] as const;
const RECONNECT_DELAYS_MS = [250, 500, 1_000, 2_000, 5_000] as const;
// A runner can legitimately stay silent for many minutes while its provider
// waits on a long foreground tool call. Protocol pings distinguish that quiet
// but live runner from a half-open connection (for example a preview proxy that
// drops the route without a FIN), which otherwise never emits `close` and leaves
// the run "running" forever. runnerd answers every ping with a pong.
const DEFAULT_LIVENESS_INTERVAL_MS = 20_000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 90_000;

export type RunnerIngressFailureCode =
  | "runner_ingress_unavailable"
  | "runner_ingress_auth_failed"
  | "runner_connection_lease_expired";

export class RunnerIngressConnectionError extends Error {
  constructor(
    readonly code: RunnerIngressFailureCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "RunnerIngressConnectionError";
  }
}

export class WsJsonWireConnection implements PrpWireConnection {
  #onJson: ((value: unknown) => void) | null = null;
  #onClose = new Set<(reason: TransportCloseReason) => void>();
  #onClosing = new Set<() => void>();
  #closing = false;
  #pendingJson: unknown[] = [];
  #closeReason: TransportCloseReason | null = null;
  #lastInboundAt = Date.now();

  constructor(readonly socket: WebSocket) {
    socket.on("pong", () => {
      this.#lastInboundAt = Date.now();
    });
    socket.on("message", (data, isBinary) => {
      this.#lastInboundAt = Date.now();
      if (isBinary) {
        this.close(1003);
        return;
      }
      try {
        const value = JSON.parse(data.toString()) as unknown;
        if (this.#onJson === null) {
          this.#pendingJson.push(value);
        } else {
          this.#onJson(value);
        }
      } catch {
        this.close(1007);
      }
    });
    socket.on("close", (code, reason) => {
      this.#notifyClose({ code, message: reason.toString() });
    });
    socket.on("error", (error) => {
      this.#notifyClose({ message: "websocket_error", error });
    });
  }

  sendJson(value: unknown): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(value));
    }
  }

  close(code = 1000): void {
    this.#notifyClosing();
    if (
      this.socket.readyState === WebSocket.OPEN ||
      this.socket.readyState === WebSocket.CONNECTING
    ) {
      this.socket.close(code);
    }
  }

  /**
   * Ping the runner and terminate the socket when nothing at all (frame or
   * pong) arrives within the timeout. Termination emits `close`, so the PRP
   * authority and the reconnect loop observe an ordinary transport loss and
   * the fixed recovery grace applies. Returns a stop function.
   */
  monitorLiveness(input: { intervalMs: number; timeoutMs: number }): () => void {
    this.#lastInboundAt = Date.now();
    // At least two pings fit inside the timeout, so a healthy peer always has
    // a chance to answer before the deadline, whatever the caller passes.
    const intervalMs = Math.max(1, Math.min(input.intervalMs, Math.floor(input.timeoutMs / 2)));
    let lastTickAt = Date.now();
    const ping = () => {
      try {
        this.socket.ping();
      } catch {
        // A failing ping is itself a transport loss; ws reports it via close.
      }
    };
    if (this.socket.readyState === WebSocket.OPEN) ping();
    const timer = setInterval(() => {
      if (this.#closeReason || this.socket.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      // A blocked server event loop delays our own timers and the runner's
      // queued pongs alike. That silence is not runner evidence; restart the
      // window instead of terminating a live runner.
      if (now - lastTickAt > intervalMs * 2) this.#lastInboundAt = now;
      lastTickAt = now;
      if (now - this.#lastInboundAt >= input.timeoutMs) {
        clearInterval(timer);
        this.socket.terminate();
        return;
      }
      ping();
    }, intervalMs);
    timer.unref?.();
    const stop = () => clearInterval(timer);
    this.onClose(stop);
    return stop;
  }

  onJson(listener: (value: unknown) => void): void {
    this.#onJson = listener;
    for (const value of this.#pendingJson.splice(0)) listener(value);
  }

  onClose(listener: (reason: TransportCloseReason) => void): void {
    if (this.#closeReason) listener(this.#closeReason);
    else this.#onClose.add(listener);
  }

  onClosing(listener: () => void): () => void {
    if (this.#closing || this.#closeReason || this.socket.readyState !== WebSocket.OPEN) {
      listener();
      return () => undefined;
    }
    this.#onClosing.add(listener);
    return () => {
      this.#onClosing.delete(listener);
    };
  }

  #notifyClosing(): void {
    if (this.#closing) return;
    this.#closing = true;
    for (const listener of this.#onClosing) listener();
    this.#onClosing.clear();
  }

  #notifyClose(reason: TransportCloseReason): void {
    this.#notifyClosing();
    if (this.#closeReason) return;
    this.#closeReason = reason;
    for (const listener of this.#onClose) listener(reason);
    this.#onClose.clear();
  }
}

function isSshTunnelConnectionLoss(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  if (code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "EPIPE") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Opening handshake has timed out/i.test(message);
}

function validateEndpoint(endpoint: RunnerIngressEndpoint): void {
  const url = new URL(endpoint.websocketUrl);
  const validAuthenticated =
    endpoint.kind === "authenticated_websocket" && url.protocol === "wss:";
  const validSshLoopback =
    endpoint.kind === "ssh_loopback_websocket" &&
    url.protocol === "ws:" &&
    url.hostname === "127.0.0.1" &&
    endpoint.secretHeaders.length === 0;
  if (
    (!validAuthenticated && !validSshLoopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new RunnerIngressConnectionError(
      "runner_ingress_unavailable",
      "The provider returned an invalid runner ingress endpoint.",
    );
  }
}

function endpointHeaders(endpoint: RunnerIngressEndpoint): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const header of endpoint.secretHeaders) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header.name) || !header.value) {
      throw new RunnerIngressConnectionError(
        "runner_ingress_unavailable",
        "The provider returned an invalid runner ingress credential.",
      );
    }
    headers[header.name] = header.value;
  }
  return headers;
}

async function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

async function awaitWithinDeadline<T>(input: {
  operation: () => Promise<T>;
  deadline: number;
  signal: AbortSignal;
}): Promise<T> {
  if (input.signal.aborted) {
    throw new Error("runner ingress operation was cancelled");
  }
  const remaining = input.deadline - Date.now();
  if (remaining <= 0) {
    throw new Error("runner ingress operation deadline elapsed");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const gate = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("runner ingress operation deadline elapsed")),
      remaining,
    );
    onAbort = () => reject(new Error("runner ingress operation was cancelled"));
    input.signal.addEventListener("abort", onAbort, { once: true });
  });
  const operation = Promise.resolve().then(input.operation);
  try {
    return await Promise.race([operation, gate]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) input.signal.removeEventListener("abort", onAbort);
  }
}

async function closeOwnedWire(wire: WsJsonWireConnection): Promise<void> {
  const closed = wire.socket.readyState === WebSocket.CLOSED
    ? Promise.resolve()
    : new Promise<void>((resolve) => wire.socket.once("close", () => resolve()));
  wire.close(1001);
  wire.socket.terminate();
  await closed;
}

async function openEndpoint(input: {
  endpoint: RunnerIngressEndpoint;
  signal: AbortSignal;
  onWire: (wire: WsJsonWireConnection) => void;
}): Promise<{ wire: WsJsonWireConnection; statusCode: number | null }> {
  validateEndpoint(input.endpoint);
  return await new Promise((resolve, reject) => {
    let statusCode: number | null = null;
    const socket = new WebSocket(input.endpoint.websocketUrl, {
      headers: endpointHeaders(input.endpoint),
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_FRAME_BYTES,
      handshakeTimeout: 15_000,
    });
    const wire = new WsJsonWireConnection(socket);
    const onAbort = () => {
      wire.close(1001);
      reject(
        new RunnerIngressConnectionError(
          "runner_ingress_unavailable",
          "Runner ingress connection was cancelled.",
        ),
      );
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    socket.once("unexpected-response", (_request, response) => {
      statusCode = response.statusCode ?? null;
      response.resume();
      input.signal.removeEventListener("abort", onAbort);
      socket.terminate();
      reject(
        Object.assign(new Error("runner_ingress_upgrade_rejected"), {
          statusCode,
        }),
      );
    });
    socket.once("open", () => {
      input.signal.removeEventListener("abort", onAbort);
      resolve({ wire, statusCode });
    });
    socket.once("error", (error) => {
      input.signal.removeEventListener("abort", onAbort);
      reject(Object.assign(error, { statusCode }));
    });
    input.onWire(wire);
  });
}

function socketClosed(wire: WsJsonWireConnection): Promise<void> {
  return new Promise((resolve) => wire.onClose(() => resolve()));
}

async function waitForPrpReady(input: {
  isAuthenticated: () => boolean;
  whenAuthenticated?: Promise<void>;
  wire: WsJsonWireConnection;
  deadline: number;
  signal: AbortSignal;
}): Promise<boolean> {
  if (input.whenAuthenticated) {
    if (input.signal.aborted || input.wire.socket.readyState !== WebSocket.OPEN) return false;
    if (input.isAuthenticated()) return true;
    const remaining = input.deadline - Date.now();
    if (remaining <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      let stopClosing: (() => void) | undefined;
      const done = (value: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) input.signal.removeEventListener("abort", onAbort);
        stopClosing?.();
        resolve(value);
      };
      timer = setTimeout(() => done(false), remaining);
      onAbort = () => done(false);
      input.signal.addEventListener("abort", onAbort, { once: true });
      stopClosing = input.wire.onClosing(() => done(false));
      void input.whenAuthenticated!.then(() =>
        done(!input.signal.aborted && input.wire.socket.readyState === WebSocket.OPEN && input.isAuthenticated()),
      );
      void socketClosed(input.wire).then(() => done(false));
    });
  }
  while (
    !input.signal.aborted &&
    input.wire.socket.readyState === WebSocket.OPEN &&
    Date.now() < input.deadline
  ) {
    if (input.isAuthenticated()) return true;
    await delay(5, input.signal);
  }
  return false;
}

export interface RunnerPrpOutboundHandle {
  readonly ready: Promise<void>;
  /** Rejects only when active-run recovery has exhausted its fixed budget. */
  readonly failure: Promise<never>;
  /** Stop liveness and reconnect work, preserving an established receive/ACK path. */
  quiesce(): void;
  close(): Promise<void>;
}

/**
 * Keep a Paperclip-originated provider-ingress WebSocket attached to one PRP
 * authority. Authentication is the readiness signal; HTTP success alone is not.
 */
export function connectRunnerPrpIngress(input: {
  authority: DurablePrpControlPlane;
  endpoint: RunnerIngressEndpoint;
  startupDeadlineMs?: number;
  recoveryGraceMs?: number;
  /** How often to ping an authenticated runner connection. */
  livenessIntervalMs?: number;
  /** Silence after which an authenticated connection is treated as lost. */
  livenessTimeoutMs?: number;
  random?: () => number;
  onStateChange?: (
    state: "connecting" | "authenticated" | "reconnecting" | "failed" | "closed",
    failureCode?: RunnerIngressFailureCode,
  ) => void;
}): RunnerPrpOutboundHandle {
  const abort = new AbortController();
  const ownedWires = new Set<WsJsonWireConnection>();
  let endpoint = input.endpoint;
  const startupDeadline =
    Date.now() + (input.startupDeadlineMs ?? DEFAULT_STARTUP_DEADLINE_MS);
  const recoveryGraceMs = input.recoveryGraceMs ?? DEFAULT_RECOVERY_GRACE_MS;
  const random = input.random ?? Math.random;
  let readyResolve!: () => void;
  let readyReject!: (error: unknown) => void;
  let readySettled = false;
  let stopLiveness = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  let failureReject!: (error: unknown) => void;
  const failure = new Promise<never>((_resolve, reject) => {
    failureReject = reject;
  });
  // The owning native session normally races this promise against the provider
  // turn. A turn can finish first, though, and a later preview outage must not
  // become an unhandled process-level rejection. Keep the original promise
  // rejected for explicit observers while registering an internal handler.
  void failure.catch(() => undefined);
  void ready.catch(() => undefined);

  const loop = (async () => {
    let attempt = 0;
    let consecutiveRefreshes = 0;
    let recoveryDeadline = startupDeadline;
    // A runner whose connection lease lapsed exits without another
    // authenticated frame. Keep the authority's reason so the run log and the
    // terminal error name it instead of a generic transport loss.
    let leaseFailureCode: RunnerIngressFailureCode | null = null;
    while (!abort.signal.aborted) {
      try {
        input.onStateChange?.(attempt === 0 ? "connecting" : "reconnecting");
        if (abort.signal.aborted) return;
        const opened = await openEndpoint({
          endpoint,
          signal: abort.signal,
          onWire: (wire) => {
            ownedWires.add(wire);
            wire.socket.once("close", () => ownedWires.delete(wire));
          },
        });
        if (abort.signal.aborted) return;
        const attachment = input.authority.attachWireConnection(opened.wire);
        const authenticated = await waitForPrpReady({
          isAuthenticated: attachment.isAuthenticated,
          whenAuthenticated: attachment.whenAuthenticated,
          wire: opened.wire,
          deadline: recoveryDeadline,
          signal: abort.signal,
        });
        if (!authenticated) {
          opened.wire.close(1008);
          throw new RunnerIngressConnectionError(
            "runner_ingress_auth_failed",
            "Runner ingress did not complete PRP authentication before the deadline.",
          );
        }
        if (abort.signal.aborted) return;
        if (!readySettled) {
          readySettled = true;
          readyResolve();
        }
        input.onStateChange?.("authenticated");
        if (abort.signal.aborted) return;
        attempt = 0;
        consecutiveRefreshes = 0;
        leaseFailureCode = null;
        stopLiveness = opened.wire.monitorLiveness({
          intervalMs: input.livenessIntervalMs ?? DEFAULT_LIVENESS_INTERVAL_MS,
          timeoutMs: input.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS,
        });
        if (abort.signal.aborted) { stopLiveness(); return; }
        try {
          await socketClosed(opened.wire);
        } finally {
          stopLiveness();
        }
        if (abort.signal.aborted) return;
        recoveryDeadline = Date.now() + recoveryGraceMs;
        const leaseFailure = input.authority.connectionLeaseFailure ?? null;
        if (leaseFailure) {
          leaseFailureCode = "runner_connection_lease_expired";
          input.onStateChange?.("reconnecting", leaseFailureCode);
        }
      } catch (error) {
        // close() owns intentional shutdown. openEndpoint rejects its pending
        // handshake when the abort signal fires, but that cancellation is not
        // an active-run transport failure and must not reject the long-lived
        // failure promise (an unobserved rejection here can terminate Node).
        if (abort.signal.aborted) return;
        let failure: unknown = error;
        const statusCode =
          typeof error === "object" && error !== null && "statusCode" in error
            ? Number((error as { statusCode?: unknown }).statusCode)
            : null;
        const authRejected = statusCode === 401 || statusCode === 403;
        const shouldRefresh =
          authRejected ||
          (endpoint.kind === "ssh_loopback_websocket" &&
            (endpoint.needsRefresh?.() === true || isSshTunnelConnectionLoss(error)));
        if (shouldRefresh && Date.now() < recoveryDeadline) {
          try {
            const refreshedEndpoint = await awaitWithinDeadline({
              operation: () => endpoint.refresh(),
              deadline: recoveryDeadline,
              signal: abort.signal,
            });
            // Preview credentials can rotate without changing the sandbox
            // generation. Refresh every rejected credential, but never let a
            // successful refresh reset or step past the fixed recovery budget.
            if (Date.now() < recoveryDeadline) {
              endpoint = refreshedEndpoint;
              consecutiveRefreshes += 1;
              if (authRejected || consecutiveRefreshes === 1) {
                continue;
              }
            }
          } catch (refreshError) {
            if (abort.signal.aborted) return;
            failure = refreshError;
          }
        }
        if (Date.now() >= recoveryDeadline) {
          // A lapsed lease is the root cause even when a later reconnect
          // fails authentication; keep that failure as the cause.
          const terminal =
            leaseFailureCode !== null
              ? new RunnerIngressConnectionError(
                  leaseFailureCode,
                  "The runner's connection lease expired before it was renewed.",
                  { cause: failure },
                )
              : failure instanceof RunnerIngressConnectionError
              ? failure
              : new RunnerIngressConnectionError(
                  statusCode === 401 || statusCode === 403
                    ? "runner_ingress_auth_failed"
                    : "runner_ingress_unavailable",
                  "Runner ingress connection failed.",
                  { cause: failure },
                );
          if (!readySettled) {
            readySettled = true;
            readyReject(terminal);
          }
          input.onStateChange?.("failed", terminal.code);
          failureReject(terminal);
          return;
        }
        const delays = readySettled
          ? RECONNECT_DELAYS_MS
          : INITIAL_STARTUP_CONNECT_DELAYS_MS;
        const base = delays[Math.min(attempt, delays.length - 1)]!;
        attempt += 1;
        await delay(Math.max(1, Math.round(base * (0.75 + random() * 0.5))), abort.signal);
      }
    }
  })();

  return {
    ready,
    failure,
    quiesce() {
      stopLiveness();
      // Established wires removed their handshake abort listener. Keep their ACK path.
      abort.abort();
    },
    async close() {
      abort.abort();
      await Promise.all([...ownedWires].map(closeOwnedWire));
      await loop;
      await endpoint.close();
      input.onStateChange?.("closed");
      if (!readySettled) {
        readySettled = true;
        readyReject(
          new RunnerIngressConnectionError(
            "runner_ingress_unavailable",
            "Runner ingress was closed before it became ready.",
          ),
        );
      }
    },
  };
}

export const __runnerPrpOutboundTesting = { awaitWithinDeadline };

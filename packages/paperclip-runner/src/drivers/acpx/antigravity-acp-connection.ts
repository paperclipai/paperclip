import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { AcpRuntimeEvent } from "acpx/runtime";

const EXIT_OUTPUT_GRACE_MS = 200;

export type Json = Record<string, unknown>;

export const jsonRecord = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

export class AntigravityRpcError extends Error {
  constructor(readonly method: string, readonly error: Json) {
    super(`${method} failed: ${typeof error.message === "string" ? error.message.slice(0, 500) : "provider error"}`);
  }
}

export interface AntigravityAcpConnectionOptions {
  createProcessLostError: () => Error;
  createTimeoutError: (method: string) => Error;
}

/**
 * Newline-delimited JSON-RPC over the pinned Antigravity CLI's stdio.
 * Lines are handled one per macrotask so a response's awaiting caller
 * observes it before the updates that follow it.
 */
export class AntigravityAcpConnection {
  #next = 1;
  #pending = new Map<number, {
    method: string;
    timer?: ReturnType<typeof setTimeout>;
    resolve: (value: Json) => void;
    reject: (error: Error) => void;
  }>();
  #buffer = "";
  #queue: Promise<void> = Promise.resolve();
  #lost: Error | null = null;
  #pendingDeliveries = new Set<(error: Error) => void>();
  #pendingRequests = new Map<string | number, AbortController>();
  readonly #options: AntigravityAcpConnectionOptions;
  readonly exited: Promise<void>;
  onNotification: (method: string, params: Json) => void = () => {};
  onRequest: (
    method: string,
    params: Json,
    context: { requestId: string | number | null; signal: AbortSignal; responseDelivery: Promise<void> },
  ) => Promise<unknown> = async () => { throw new Error("unsupported"); };
  onLost: () => void = () => {};

  constructor(readonly child: ChildProcessWithoutNullStreams, options: AntigravityAcpConnectionOptions) {
    this.#options = options;
    // Exit, not close: helpers the CLI started inherit its output pipe and can
    // hold it open long after the CLI died. Output already written is read for
    // a short moment after exit; the lost CLI cannot answer anything later.
    this.exited = new Promise(resolve => child.once("exit", () => {
      if (child.stdout.readableEnded || child.stdout.destroyed) { resolve(); return; }
      const timer = setTimeout(resolve, EXIT_OUTPUT_GRACE_MS);
      child.stdout.once("close", () => { clearTimeout(timer); resolve(); });
    }));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.#buffer += chunk;
      if (this.#buffer.length > 16 * 1024 * 1024) {
        this.#fail(new Error("Antigravity CLI output exceeded its bound"));
        return;
      }
      for (let index = this.#buffer.indexOf("\n"); index >= 0; index = this.#buffer.indexOf("\n")) {
        const line = this.#buffer.slice(0, index);
        this.#buffer = this.#buffer.slice(index + 1);
        if (line.trim()) {
          this.#queue = this.#queue.then(() => new Promise<void>(resolve => setImmediate(() => {
            // A handler failure must never escape into the event loop and end the sidecar.
            try { this.#line(line); } catch (error) {
              this.#fail(error instanceof Error ? error : new Error("Antigravity CLI message could not be handled"));
            }
            resolve();
          })));
        }
      }
    });
    child.stderr.resume();
    child.stdin.on("error", () => undefined);
    void this.exited.then(() => { void this.#queue.then(() => this.#fail(this.#options.createProcessLostError())); });
  }

  get lost(): Error | null { return this.#lost; }

  /** Settle every message already received from the CLI. */
  async drain(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve));
    await this.#queue;
  }

  #fail(error: Error): void {
    if (this.#lost) return;
    this.#lost = error;
    for (const pending of this.#pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const rejectDelivery of this.#pendingDeliveries) rejectDelivery(error);
    this.#pendingDeliveries.clear();
    for (const controller of this.#pendingRequests.values()) controller.abort(error);
    this.#pendingRequests.clear();
    this.onLost();
  }

  #line(line: string): void {
    let message: Json;
    try { message = jsonRecord(JSON.parse(line)); } catch { return; }
    const { id, method } = message;
    if (typeof method === "string") {
      if (id === undefined) {
        const params = jsonRecord(message.params);
        if (method === "$/cancelRequest") {
          const cancelId = params.id;
          if (typeof cancelId === "string" || typeof cancelId === "number") {
            const controller = this.#pendingRequests.get(cancelId);
            if (controller) {
              this.#pendingRequests.delete(cancelId);
              controller.abort(new Error("Antigravity cancelled the request"));
            }
          }
          return;
        }
        this.onNotification(method, params);
        return;
      }
      const requestId = typeof id === "string" || typeof id === "number" ? id : null;
      const requestController = new AbortController();
      if (requestId !== null) this.#pendingRequests.set(requestId, requestController);
      const clearPendingRequest = () => {
        if (requestId !== null && this.#pendingRequests.get(requestId) === requestController) {
          this.#pendingRequests.delete(requestId);
        }
      };
      let deliverySettled = false;
      let resolveDelivery!: () => void;
      let rejectDelivery!: (error: Error) => void;
      const responseDelivery = new Promise<void>((resolve, reject) => {
        resolveDelivery = () => {
          if (deliverySettled) return;
          deliverySettled = true;
          this.#pendingDeliveries.delete(rejectDelivery);
          resolve();
        };
        rejectDelivery = (error: Error) => {
          if (deliverySettled) return;
          deliverySettled = true;
          this.#pendingDeliveries.delete(rejectDelivery);
          reject(error);
        };
      });
      responseDelivery.catch(() => undefined);
      this.#pendingDeliveries.add(rejectDelivery);
      void this.onRequest(method, jsonRecord(message.params), {
        requestId,
        signal: requestController.signal,
        responseDelivery,
      }).then(
        result => {
          clearPendingRequest();
          this.#writeDelivered({ jsonrpc: "2.0", id, result }, resolveDelivery, rejectDelivery);
        },
        error => {
          clearPendingRequest();
          rejectDelivery(error instanceof Error ? error : new Error("Antigravity request handler failed"));
          this.#write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Not supported by Paperclip" } });
        },
      );
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (message.error !== undefined) pending.reject(new AntigravityRpcError(pending.method, jsonRecord(message.error)));
    else pending.resolve(jsonRecord(message.result));
  }

  #write(message: Json): void {
    if (this.#lost || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #writeDelivered(message: Json, resolveDelivery: () => void, rejectDelivery: (error: Error) => void): void {
    if (this.#lost || this.child.stdin.destroyed || !this.child.stdin.writable) {
      rejectDelivery(this.#lost ?? new Error("Antigravity process input closed before reply was delivered"));
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`, error => {
        if (error) rejectDelivery(error);
        else if (this.#lost) rejectDelivery(this.#lost);
        else resolveDelivery();
      });
    } catch (error) {
      rejectDelivery(error instanceof Error ? error : new Error("Antigravity reply write failed"));
    }
  }

  request(method: string, params: Json, timeoutMs: number | null): Promise<Json> {
    if (this.#lost) return Promise.reject(this.#lost);
    const id = this.#next++;
    return new Promise<Json>((resolve, reject) => {
      let settled = false;
      const entry: {
        method: string;
        timer?: ReturnType<typeof setTimeout>;
        resolve: (value: Json) => void;
        reject: (error: Error) => void;
      } = {
        method,
        resolve: value => {
          if (settled) return;
          settled = true;
          if (entry.timer) clearTimeout(entry.timer);
          resolve(value);
        },
        reject: error => {
          if (settled) return;
          settled = true;
          if (entry.timer) clearTimeout(entry.timer);
          reject(error);
        },
      };
      this.#pending.set(id, entry);
      if (timeoutMs !== null) {
        entry.timer = setTimeout(() => {
          this.#pending.delete(id);
          entry.reject(this.#options.createTimeoutError(method));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Json): void { this.#write({ jsonrpc: "2.0", method, params }); }
}

export class AntigravityAcpEventQueue implements AsyncIterable<AcpRuntimeEvent> {
  #items: AcpRuntimeEvent[] = [];
  #waiter: (() => void) | null = null;
  #ended = false;
  push(event: AcpRuntimeEvent): void { if (this.#ended) return; this.#items.push(event); this.#waiter?.(); }
  end(): void { this.#ended = true; this.#waiter?.(); }
  async *[Symbol.asyncIterator](): AsyncIterator<AcpRuntimeEvent> {
    for (;;) {
      const item = this.#items.shift();
      if (item) { yield item; continue; }
      if (this.#ended) return;
      await new Promise<void>(resolve => { this.#waiter = resolve; });
      this.#waiter = null;
    }
  }
}

export function addAntigravityUsage(total: Json | null, usage: unknown): Json | null {
  const value = jsonRecord(usage);
  if (Object.keys(value).length === 0) return total;
  const next: Json = { ...(total ?? {}) };
  for (const key of ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"]) {
    if (typeof value[key] === "number") next[key] = (typeof next[key] === "number" ? next[key] as number : 0) + (value[key] as number);
  }
  return next;
}

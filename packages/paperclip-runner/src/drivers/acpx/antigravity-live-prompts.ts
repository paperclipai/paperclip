import { addAntigravityUsage, AntigravityRpcError, jsonRecord, type Json } from "./antigravity-acp-connection.js";
import { AcpxTurnSettledError } from "./turn-controls.js";

const DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS = 8_000;
const DEFAULT_BUSY_RETRY_MS = 250;
const MAX_BUSY_RETRIES = 40;

interface SteeredPrompt {
  text: string;
  acknowledged: boolean;
  acknowledge: () => void;
  reject: (error: Error) => void;
}

/**
 * The prompts of one Antigravity turn.
 *
 * Antigravity 1.5.19 steers a running turn through another `session/prompt`.
 * It then answers one of the two requests at once with `end_turn` and keeps
 * working under the other, so a reply ends the turn only when no request is
 * left open. Which request survives is not fixed when prompts arrive together,
 * so they are sent one at a time.
 *
 * While a permission request waits for its answer, Antigravity refuses a new
 * prompt. Such a message is held and sent after the answer, or as the turn's
 * next prompt.
 *
 * A held message, or one that Antigravity is slow to answer, is acknowledged:
 * it can still run, so the caller must not send it again. If such a message is
 * refused after all, the turn fails, and recovery delivers it.
 */
export class AntigravityLivePrompts {
  readonly result: Promise<Json>;
  #resolve!: (reply: Json) => void;
  #reject!: (error: unknown) => void;
  #open = new Set<Promise<unknown>>();
  #queue: SteeredPrompt[] = [];
  #permissionRequests = 0;
  #sending = false;
  #ended = false;
  #cancelled = false;
  #usage: Json | null = null;
  #reply: Json | null = null;
  #failure: { error: unknown } | null = null;
  #lost: { error: unknown } | null = null;

  constructor(private readonly options: {
    send: (text: string) => Promise<Json>;
    onAccepted: () => void;
    acknowledgementTimeoutMs?: number;
    busyRetryMs?: number;
  }) {
    this.result = new Promise((resolve, reject) => { this.#resolve = resolve; this.#reject = reject; });
    this.result.catch(() => undefined);
  }

  start(text: string): void {
    this.#track(this.options.send(text), () => true);
  }

  steer(text: string): Promise<void> {
    if (this.#ended || this.#cancelled) return Promise.reject(new AcpxTurnSettledError());
    return new Promise<void>((resolve, reject) => {
      const prompt: SteeredPrompt = {
        text, acknowledged: false, reject,
        acknowledge: () => { clearTimeout(timer); prompt.acknowledged = true; resolve(); },
      };
      const timer = setTimeout(prompt.acknowledge, this.options.acknowledgementTimeoutMs ?? DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS);
      timer.unref();
      this.#queue.push(prompt);
      if (this.#permissionRequests > 0) prompt.acknowledge();
      void this.#sendQueued();
    });
  }

  permissionRequested(): void {
    this.#permissionRequests += 1;
    for (const prompt of this.#queue) prompt.acknowledge();
  }

  permissionAnswered(): void {
    this.#permissionRequests -= 1;
    void this.#sendQueued();
  }

  cancel(): void {
    this.#cancelled = true;
    this.#dropQueue();
  }

  #dropQueue(): void {
    for (const prompt of this.#queue.splice(0)) prompt.reject(new AcpxTurnSettledError());
  }

  /** `accepted` tells whether a failure of this request is the turn's failure. */
  #track(request: Promise<Json>, accepted: () => boolean): Promise<void> {
    const settled = request.then((reply) => {
      this.#usage = addAntigravityUsage(this.#usage, reply.usage);
      this.#reply = reply;
      this.#failure = null;
      if (reply.stopReason === "cancelled") this.#cancelled = true;
    }, (error: unknown) => {
      if (accepted()) this.#failure = { error };
    }).then(() => {
      this.#open.delete(settled);
      this.#endWhenIdle();
    });
    this.#open.add(settled);
    return settled;
  }

  #endWhenIdle(): void {
    if (this.#ended || this.#open.size > 0 || this.#sending) return;
    if (this.#lost && !this.#cancelled) this.#failure = this.#lost;
    if (this.#queue.length > 0 && !this.#cancelled && !this.#failure) {
      void this.#sendQueued();
      return;
    }
    this.#ended = true;
    this.#dropQueue();
    if (this.#failure) this.#reject(this.#failure.error);
    else this.#resolve({ ...this.#reply, ...(this.#usage ? { usage: this.#usage } : {}) });
  }

  async #sendQueued(): Promise<void> {
    if (this.#sending || this.#ended) return;
    this.#sending = true;
    try {
      let busyRetries = 0;
      // With no request left open, an unanswered permission request is void.
      while (this.#queue.length > 0 && !this.#cancelled && (this.#permissionRequests === 0 || this.#open.size === 0)) {
        const prompt = this.#queue[0]!;
        const outcome = await this.#deliver(prompt.text);
        if (outcome === "busy") {
          prompt.acknowledge();
          // The permission request can be open before Paperclip has seen it.
          if (++busyRetries > MAX_BUSY_RETRIES) break;
          await new Promise((resolve) => setTimeout(resolve, this.options.busyRetryMs ?? DEFAULT_BUSY_RETRY_MS));
          continue;
        }
        if (this.#queue[0] === prompt) this.#queue.shift();
        if (outcome === "accepted") {
          this.options.onAccepted();
          prompt.acknowledge();
        } else if (prompt.acknowledged && !this.#cancelled) {
          this.#lost = { error: outcome };
        } else {
          prompt.reject(outcome);
        }
      }
    } finally {
      this.#sending = false;
      this.#endWhenIdle();
    }
  }

  async #deliver(text: string): Promise<"accepted" | "busy" | Error> {
    const running = [...this.#open];
    let accepted = false;
    let refusal: unknown;
    const request = this.options.send(text);
    const own = this.#track(request, () => accepted);
    request.catch((error: unknown) => { refusal = error; });
    if (running.length === 0) accepted = true;
    await Promise.race([own, ...running, ...(running.length === 0 ? [Promise.resolve()] : [])]);
    if (refusal === undefined) {
      accepted = true;
      return "accepted";
    }
    if (isWaitingForPermission(refusal)) return "busy";
    return refusal instanceof Error ? refusal : new Error("Antigravity refused the message");
  }
}

function isWaitingForPermission(error: unknown): boolean {
  return error instanceof AntigravityRpcError
    && /waiting for a permission or question answer/i.test(String(jsonRecord(error.error).message));
}

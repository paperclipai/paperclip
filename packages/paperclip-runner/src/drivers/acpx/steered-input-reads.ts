/**
 * Decides when a model has read the user messages of one turn.
 *
 * Antigravity and Grok do not report which message reached the model, only the
 * output of each model call and its end. A message that arrives during a call
 * cannot be in that call's input, so it counts as read once the next call shows
 * output. The first message is the turn's own input.
 */
export class SteeredInputReads {
  #waiting: Array<{ needsNextCall: boolean }> = [];
  #unreported = 0;

  start(): void {
    this.#waiting = [{ needsNextCall: false }];
    this.#unreported = 0;
  }

  /** `betweenCalls` is true only when no model call can be running. */
  steered(betweenCalls = false): void {
    this.#waiting.push({ needsNextCall: !betweenCalls });
  }

  get pending(): boolean {
    return this.#waiting.length > 0;
  }

  output(): void {
    const before = this.#waiting.length;
    this.#waiting = this.#waiting.filter((entry) => entry.needsNextCall);
    this.#unreported += before - this.#waiting.length;
  }

  callEnded(): void {
    this.output();
    for (const entry of this.#waiting) entry.needsNextCall = false;
  }

  /** The provider ended the turn normally, so no accepted message is left over. */
  turnCompleted(): void {
    this.#unreported += this.#waiting.length;
    this.#waiting = [];
  }

  /** One event per newly read message, to publish before the output that proves it. */
  take(): SteeredInputReadEvent[] {
    const events = Array.from({ length: this.#unreported }, steeredInputReadEvent);
    this.#unreported = 0;
    return events;
  }
}

export interface SteeredInputReadEvent {
  type: "status";
  tag: "session_info_update";
  text: string;
  userInputRead: true;
}

const steeredInputReadEvent = (): SteeredInputReadEvent =>
  ({ type: "status", tag: "session_info_update", text: "", userInputRead: true });

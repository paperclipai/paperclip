interface SteeredMessage { text: string; messageId: string | null; own: boolean }

/**
 * Messages submitted into a running OpenCode turn.
 *
 * OpenCode adds such a message to the session and hands it to the next model
 * response, whose `parentID` names the newest user message in its input. After
 * a compaction, that is a message OpenCode wrote itself. A message that arrives
 * as the turn ends makes OpenCode continue after an idle report.
 */
export class OpenCodeSteeredMessages {
  #waiting: SteeredMessage[] = [];
  #ownInputRead = false;
  /** The user messages of the session in the order OpenCode reported them. */
  #order = new Map<string, number>();

  reset(): void {
    this.#waiting = [];
    this.#ownInputRead = false;
  }

  get unread(): boolean { return this.#waiting.length > 0; }

  /** `own` marks a prompt of the driver, which is not reported as read. */
  add(text: string, own = false): () => void {
    const message: SteeredMessage = { text, messageId: null, own };
    this.#waiting.push(message);
    return () => { this.#waiting = this.#waiting.filter((entry) => entry !== message); };
  }

  observeUserMessage(messageId: string): void {
    if (!this.#order.has(messageId)) this.#order.set(messageId, this.#order.size);
  }

  /** OpenCode assigns the message id and reports it with the message's text. */
  observeUserText(messageId: string, text: string): void {
    if (this.#waiting.some((entry) => entry.messageId === messageId)) return;
    const message = this.#waiting.find((entry) => entry.messageId === null && entry.text === text);
    if (message) message.messageId = messageId;
  }

  /** The ids of messages first read by this response; `null` is the turn's own input. */
  observeResponse(parentId: string): Array<string | null> {
    const read: Array<string | null> = this.#ownInputRead ? [] : [null];
    this.#ownInputRead = true;
    const newest = this.#order.get(parentId);
    if (newest === undefined) return read;
    this.#waiting = this.#waiting.filter((entry) => {
      const position = entry.messageId === null ? undefined : this.#order.get(entry.messageId);
      if (position === undefined || position > newest) return true;
      if (!entry.own) read.push(entry.messageId);
      return false;
    });
    return read;
  }
}

interface SteeredMessage { text: string; messageId: string | null }

/**
 * Messages submitted into a running OpenCode turn.
 *
 * OpenCode adds such a message to the session and hands it to the next model
 * response, whose `parentID` names the newest user message in its input. One
 * that arrives as the turn ends makes OpenCode continue after an idle report.
 */
export class OpenCodeSteeredMessages {
  #waiting: SteeredMessage[] = [];
  #ownInputRead = false;

  reset(): void {
    this.#waiting = [];
    this.#ownInputRead = false;
  }

  drop(): void { this.#waiting = []; }

  get unread(): boolean { return this.#waiting.length > 0; }

  add(text: string): () => void {
    const message: SteeredMessage = { text, messageId: null };
    this.#waiting.push(message);
    return () => { this.#waiting = this.#waiting.filter((entry) => entry !== message); };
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
    const newest = parentId ? this.#waiting.findIndex((entry) => entry.messageId === parentId) : -1;
    if (newest >= 0) read.push(...this.#waiting.splice(0, newest + 1).map((entry) => entry.messageId));
    return read;
  }
}

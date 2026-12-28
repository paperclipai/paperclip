interface AnswerPart { messageId: string | null; text: string }

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** Whether `later` already says what `earlier` said. */
function restates(later: string, earlier: string): boolean {
  const said = words(later), wanted = [...words(earlier)];
  return wanted.filter((word) => said.has(word)).length >= wanted.length * 0.8;
}

/**
 * The answers of one OpenCode turn that took in further messages.
 *
 * OpenCode ends its response to one message with finish `stop` and then answers
 * the next message in a new response of the same turn. A response may also end
 * with the call that reports the turn's result, and some models write the
 * answer only into that report. The chat keeps only the final text of a turn,
 * so that text has to hold each of these answers.
 */
export class OpenCodeSteeredAnswers {
  #step = 0;
  #worked = new Set<string>();
  #responses = new Map<string, { step: number; complete: boolean }>();

  reset(): void {
    this.#step = 0;
    this.#responses.clear();
    this.#worked.clear();
  }

  observeResponse(messageId: string, readFurtherMessage: boolean, finish: string): void {
    if (readFurtherMessage) this.#step += 1;
    const response = this.#responses.get(messageId) ?? { step: this.#step, complete: false };
    if (finish) response.complete = finish === "stop" || (/^tool[-_]calls$/.test(finish) && !this.#worked.has(messageId));
    this.#responses.set(messageId, response);
  }

  /** A tool call other than the turn's result makes the text before it a note. */
  observeWork(messageId: string): void {
    this.#worked.add(messageId);
    const response = this.#responses.get(messageId);
    if (response) response.complete = false;
  }

  /** The parts that answer the newest message among these parts. */
  newest<Part extends AnswerPart>(parts: Part[]): Part[] {
    const newest = Math.max(0, ...parts.map((part) => this.#stepOf(part)));
    return parts.filter((part) => this.#stepOf(part) === newest);
  }

  /** Puts complete answers to earlier messages before the final text, unless it repeats them. An accepted report stands in for a missing one. */
  withEarlier(parts: readonly AnswerPart[], selected: AnswerPart, finalText: string, report: AnswerPart | null = null): string {
    const last = this.#stepOf(selected);
    const answers = new Map<number, { messageId: string; text: string }>();
    for (const part of parts) {
      const response = part.messageId === null ? undefined : this.#responses.get(part.messageId);
      if (!response?.complete || response.step >= last || !part.text.trim()) continue;
      const known = answers.get(response.step);
      const text = part.text.trim();
      answers.set(response.step, { messageId: part.messageId!, text: known?.messageId === part.messageId ? `${known!.text}\n\n${text}` : text });
    }
    const reported = report?.messageId ? this.#responses.get(report.messageId) : undefined;
    if (reported && reported.step < last && !answers.has(reported.step) && report!.text.trim()) {
      answers.set(reported.step, { messageId: report!.messageId!, text: report!.text.trim() });
    }
    const kept = [...answers].sort(([a], [b]) => a - b).map(([, answer]) => answer.text)
      .filter((text, index, all) => ![...all.slice(index + 1), finalText].some((later) => restates(later, text)));
    return kept.length ? [...kept, finalText.trim()].join("\n\n") : finalText;
  }

  #stepOf(part: AnswerPart): number {
    return (part.messageId === null ? undefined : this.#responses.get(part.messageId)?.step) ?? 0;
  }
}

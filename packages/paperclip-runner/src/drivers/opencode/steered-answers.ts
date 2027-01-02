import { withEarlierAnswers } from "../earlier-answers.js";

interface AnswerPart { messageId: string | null; text: string }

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

  observeWork(messageId: string): void {
    this.#worked.add(messageId);
    const response = this.#responses.get(messageId);
    if (response) response.complete = false;
  }

  newest<Part extends AnswerPart>(parts: Part[]): Part[] {
    const newest = Math.max(0, ...parts.map((part) => this.#stepOf(part)));
    return parts.filter((part) => this.#stepOf(part) === newest);
  }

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
    return withEarlierAnswers([...answers].sort(([a], [b]) => a - b).map(([, answer]) => answer.text), finalText);
  }

  #stepOf(part: AnswerPart): number {
    return (part.messageId === null ? undefined : this.#responses.get(part.messageId)?.step) ?? 0;
  }
}

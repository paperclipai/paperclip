import { withEarlierAnswers } from "../earlier-answers.js";

const PROGRESS_LINE_MAX_CHARS = 120;
const ENDED = new Set(["completed", "failed", "cancelled"]);

export class EarlierTurnAnswers {
  #answers: string[] = [];
  #running = new Set<string>();
  #worked = false;

  reset(): void {
    this.#answers = [];
    this.#running.clear();
    this.#worked = false;
  }

  observeTool(tool: { toolCallId?: string; status?: string; title?: string; text?: string }): void {
    if (/^(\S*[^\p{L}\p{N}])?react_to_message$/u.test(tool.title?.trim() ?? "")) return;
    this.#worked = true;
    if (!tool.toolCallId) return;
    if (ENDED.has(tool.status ?? "")) this.#running.delete(tool.toolCallId);
    else this.#running.add(tool.toolCallId);
  }

  beforeNextMessage(text: string): void {
    const answer = text.trim();
    if (!answer || this.#running.size > 0 || (this.#worked && answer.length < PROGRESS_LINE_MAX_CHARS)) return;
    this.#answers.push(answer);
  }

  finalText(text: string): string {
    return withEarlierAnswers(this.#answers, text);
  }
}

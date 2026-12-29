import { withEarlierAnswers } from "../earlier-answers.js";

const MAX_RETAINED_CHARACTERS = 128 * 1024;
const ENDED = new Set(["completed", "failed", "cancelled"]);
const namesReaction = (title: string | undefined) => /^(\S*[^\p{L}\p{N}])?react_to_message$/u.test(title?.trim() ?? "");

export class EarlierTurnAnswers {
  #answers: string[] = [];
  #sinceLastTool = "";
  #beforeLastTool: { toolCallId: string; text: string } | null = null;
  #running = new Set<string>();
  #seen = new Set<string>();
  #reactions = new Set<string>();

  reset(): void {
    this.#answers = [];
    this.dropText();
    this.#running.clear();
    this.#seen.clear();
    this.#reactions.clear();
  }

  dropText(): void {
    this.#sinceLastTool = "";
    this.#beforeLastTool = null;
  }

  observeText(text: string, startsNewMessage: boolean): void {
    const separator = startsNewMessage && this.#sinceLastTool ? "\n\n" : "";
    if (this.#sinceLastTool.length + text.length <= MAX_RETAINED_CHARACTERS) this.#sinceLastTool += `${separator}${text}`;
  }

  observeTool(tool: { toolCallId?: string; status?: string; title?: string; text?: string }): void {
    const id = tool.toolCallId;
    if (namesReaction(tool.title)) {
      if (!id) return;
      this.#reactions.add(id);
      this.#running.delete(id);
      if (this.#beforeLastTool?.toolCallId === id) {
        this.#sinceLastTool = `${this.#beforeLastTool.text}${this.#sinceLastTool}`;
        this.#beforeLastTool = null;
      }
    }
    if (id && this.#reactions.has(id)) return;
    const text = this.#sinceLastTool;
    this.#sinceLastTool = "";
    if (!id) return;
    if (!this.#seen.has(id)) this.#beforeLastTool = { toolCallId: id, text };
    this.#seen.add(id);
    if (ENDED.has(tool.status ?? "")) this.#running.delete(id);
    else this.#running.add(id);
  }

  beforeNextMessage(): void {
    const answer = this.#sinceLastTool.trim();
    this.dropText();
    const retained = this.#answers.reduce((total, kept) => total + kept.length, answer.length);
    if (answer && this.#running.size === 0 && retained <= MAX_RETAINED_CHARACTERS) this.#answers.push(answer);
  }

  finalText(text: string): string {
    return withEarlierAnswers(this.#answers, text);
  }
}

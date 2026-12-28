const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Whether `later` already says what `earlier` said. A few words count only as the same phrase. */
function restates(later: string, earlier: string): boolean {
  const said = new Set(words(later)), wanted = [...new Set(words(earlier))];
  if (wanted.length < 4) return ` ${words(later).join(" ")} `.includes(` ${words(earlier).join(" ")} `);
  return wanted.filter((word) => said.has(word)).length >= wanted.length * 0.8;
}

/** What of `answer` no later text repeats, without a lead-in or a closing question of a repeated part. */
function notRepeated(answer: string, laterTexts: readonly string[]): string {
  const paragraphs = answer.split(/\n\s*\n/).map((text) => text.trim()).filter(Boolean);
  const repeated = paragraphs.map((text) => laterTexts.some((later) => restates(later, text)));
  return paragraphs.filter((text, index) => !repeated[index]
    && !(text.endsWith(":") && repeated[index + 1])
    && !(/^[^.!?]*\?$/.test(text) && index === paragraphs.length - 1 && repeated[index - 1])).join("\n\n");
}

/** Puts the answers to earlier messages of a turn before its final text, without what a later one repeats. */
export function withEarlierAnswers(answers: readonly string[], finalText: string): string {
  const kept = answers.map((text, index) => notRepeated(text, [...answers.slice(index + 1), finalText])).filter(Boolean);
  return kept.length ? [...kept, finalText.trim()].filter(Boolean).join("\n\n") : finalText;
}

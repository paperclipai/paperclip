const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** Whether `later` already says what `earlier` said. */
function restates(later: string, earlier: string): boolean {
  const said = words(later), wanted = [...words(earlier)];
  return wanted.filter((word) => said.has(word)).length >= wanted.length * 0.8;
}

/** Puts the answers to earlier messages of a turn before its final text, unless a later one repeats them. */
export function withEarlierAnswers(answers: readonly string[], finalText: string): string {
  const kept = answers.filter((text, index) => ![...answers.slice(index + 1), finalText].some((later) => restates(later, text)));
  return kept.length ? [...kept, finalText.trim()].filter(Boolean).join("\n\n") : finalText;
}

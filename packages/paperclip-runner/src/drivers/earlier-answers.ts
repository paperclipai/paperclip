const sentences = (text: string) => text.split("\n")
  .flatMap((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/u, "").split(/(?<=[.!?:])\s+/u))
  .map((sentence) => sentence.toLowerCase().replace(/[*_`#]/gu, "").replace(/\s+/gu, " ").trim().replace(/[.!:]+$/u, ""))
  .filter(Boolean);

function restates(later: string, earlier: string): boolean {
  const said = sentences(later), wanted = sentences(earlier);
  return said.some((_, start) => wanted.every((sentence, index) => said[start + index] === sentence));
}

function notRepeated(answer: string, laterTexts: readonly string[]): string {
  const paragraphs = answer.split(/\n\s*\n/).map((text) => text.trim()).filter(Boolean);
  const repeated = paragraphs.map((text) => laterTexts.some((later) => restates(later, text)));
  return paragraphs.filter((text, index) => !repeated[index]
    && !(text.endsWith(":") && repeated[index + 1])
    && !(/^[^.!?]*\?$/.test(text) && index === paragraphs.length - 1 && repeated[index - 1])).join("\n\n");
}

export function withEarlierAnswers(answers: readonly string[], finalText: string): string {
  const kept = answers.map((text, index) => notRepeated(text, [...answers.slice(index + 1), finalText])).filter(Boolean);
  return kept.length ? [...kept, finalText.trim()].filter(Boolean).join("\n\n") : finalText;
}

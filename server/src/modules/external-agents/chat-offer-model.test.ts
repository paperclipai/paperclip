import { describe, expect, it } from "vitest";
import { replaceAdmittedPromptNote } from "./chat-offer-model.js";

describe("replaceAdmittedPromptNote", () => {
  const before = "Guide\nAuthorization: Bearer $SAMPLE_KEY\n";
  const maskedBefore = "Guide\nAuthorization: Bearer [REDACTED]\n";
  const note = "Long note\nuse a KEY set in that terminal";
  const maskedNote = "Long note\nuse a KEY [REDACTED] in that terminal";
  const after = "\nQuestion";
  const maskKnownNoteExamples = (text: string) => text.replace("KEY set in", "KEY [REDACTED] in");
  const replace = (admittedPrompt: string, options: { maskKnownNoteExamples?: (text: string) => string } = { maskKnownNoteExamples }) =>
    replaceAdmittedPromptNote({ admittedPrompt, prompt: before + note + after, noteStart: before.length,
      noteEnd: before.length + note.length, note: "Short note, KEY set in", ...options });

  it("applies the known mask to the replacement only when the admitted note has it", () => {
    for (const handoff of ["", "Prior session\n\n"]) {
      expect(replace(handoff + maskedBefore + maskedNote + after)).toBe(`${handoff}${maskedBefore}Short note, KEY [REDACTED] in${after}`);
      expect(replace(handoff + maskedBefore + note + after)).toBe(`${handoff}${maskedBefore}Short note, KEY set in${after}`);
    }
  });

  it("rejects an unknown mask in the note, or a known one without its mask function", () => {
    expect(replace(maskedBefore + "Long [REDACTED]\nuse a KEY [REDACTED] in that terminal" + after)).toBeUndefined();
    expect(replace(maskedBefore + "Long [REDACTED]\nuse a KEY set in that terminal" + after)).toBeUndefined();
    expect(replace(maskedBefore + maskedNote + after, {})).toBeUndefined();
  });
});

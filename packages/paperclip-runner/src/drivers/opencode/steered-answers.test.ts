import { expect, it } from "vitest";
import { OpenCodeSteeredAnswers } from "./steered-answers.js";

const part = (messageId: string, text: string) => ({ messageId, text });

function turn() {
  const answers = new OpenCodeSteeredAnswers();
  answers.observeResponse("comparison", true, "");
  answers.observeResponse("capital", true, "stop");
  return answers;
}

it("uses the accepted report as the answer to an earlier message that has no text of its own", () => {
  const capital = part("capital", "Canberra.");
  expect(turn().withEarlier([capital], capital, capital.text, part("comparison", "Rail is cheaper, flights are faster.")))
    .toBe("Rail is cheaper, flights are faster.\n\nCanberra.");
});

it("prefers the written answer over the report", () => {
  const parts = [part("written", "The full comparison."), part("capital", "Canberra.")];
  const steps = new OpenCodeSteeredAnswers();
  steps.observeResponse("comparison", true, "tool-calls");
  steps.observeResponse("written", false, "stop");
  steps.observeResponse("capital", true, "stop");
  expect(steps.withEarlier(parts, parts[1]!, "Canberra.", part("comparison", "Compared both options for the person.")))
    .toBe("The full comparison.\n\nCanberra.");
});

it("leaves out a report that belongs to the last answer or repeats it", () => {
  const capital = part("capital", "Canberra is the capital.");
  expect(turn().withEarlier([capital], capital, capital.text, part("capital", "Answered the question."))).toBe(capital.text);
  expect(turn().withEarlier([capital], capital, capital.text, part("comparison", "Canberra is the capital."))).toBe(capital.text);
});

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { withEarlierAnswers } from "./earlier-answers.js";

it("matches the runner's copy, which the server cannot load at startup", () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  expect(source("./earlier-answers.ts")).toBe(source("../../../packages/paperclip-runner/src/drivers/earlier-answers.ts"));
});

it.each([
  ["The plan for the studio costs 1250 euros.", "The plan for the studio costs 2500 euros."],
  ["Friday works for me, not Monday.", "Monday works for me, not Friday."],
  ["Yes.", "Yes, Friday works."],
])("keeps an earlier answer whose facts differ: %s", (earlier, last) => {
  expect(withEarlierAnswers([earlier], last)).toBe(`${earlier}\n\n${last}`);
});

it("leaves out an earlier answer that the last text repeats", () => {
  expect(withEarlierAnswers(["- Work that runs itself\n- Less chasing"], "Both:\n\n1. **Work that runs itself**\n2. Less chasing\n\nDone."))
    .toBe("Both:\n\n1. **Work that runs itself**\n2. Less chasing\n\nDone.");
});

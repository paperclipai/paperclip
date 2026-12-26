import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { questionSetToAskUserQuestionsPayload } from "@paperclipai/shared";
import { parseQuestionInteractionAnswers, pendingReviewQuestionPayload } from "./question-interaction-answers.js";

it.each(["mcp-elicit:call", "mcp-elicitation:call", "mcp-task-input:task"])("keeps the app's enum closed for %s", key => {
  const payload = questionSetToAskUserQuestionsPayload({
    schema: "paperclip.question_set.v1",
    questions: [{ id: "color", prompt: "Choose a color", required: true, answerMode: "single_select",
      options: [{ id: "blue", label: "Blue" }, { id: "red", label: "Red" }] }],
  });
  expect(pendingReviewQuestionPayload(payload, key)).toEqual(payload);
});

it("isolates pathological patterns throughout canonical answer validation", () => {
  const moduleUrl = new URL("./question-interaction-answers.ts", import.meta.url).href;
  const script = `
    const { parseQuestionInteractionAnswers } = await import(${JSON.stringify(moduleUrl)});
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 10);
    try {
      await parseQuestionInteractionAnswers({
        schema: "paperclip.question_set.v1",
        questions: [{ id: "value", prompt: "Value?", required: true, answerMode: "text", textValidation: { pattern: "^(a+)+$" } }],
      }, [{ questionId: "value", optionIds: [], otherText: "a".repeat(99999) + "!" }], []);
      process.exitCode = 1;
    } catch (error) {
      process.stdout.write(JSON.stringify({ message: error.message, ticks }));
    } finally { clearInterval(timer); }
  `;
  // A future synchronous regression must fail this child deadline, not hang Vitest.
  const child = spawnSync(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", timeout: 10_000,
  });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  const result = JSON.parse(child.stdout);
  expect(result.message).toContain("time limit");
  expect(result.ticks).toBeGreaterThan(1);
}, 15_000);

describe("a note with a single choice", () => {
  const set = (customAnswer: boolean) => ({
    schema: "paperclip.question_set.v1" as const,
    questions: [{ id: "row6", prompt: "How should row 6 be drawn?", required: true, answerMode: "single_select" as const,
      options: [{ id: "footage", label: "I'll give footage" }, { id: "after", label: "After only" }],
      ...(customAnswer ? { customAnswer: { enabled: true as const } } : {}) }],
  });
  const note = [{ questionId: "row6", optionIds: ["footage"], otherText: "IMG_2218.mov [drive:abc]" }];

  it("keeps the note beside the choice on a Paperclip card", async () => {
    const parsed = await parseQuestionInteractionAnswers(set(true), note, questionSetToAskUserQuestionsPayload(set(true)).questions, { noteWithChoice: true });
    expect(parsed.answers.row6).toEqual({ selectedOptionIds: ["footage"], customText: "IMG_2218.mov [drive:abc]" });
  });

  it("keeps a runtime's question to one value", async () => {
    await expect(parseQuestionInteractionAnswers(set(true), note, questionSetToAskUserQuestionsPayload(set(true)).questions))
      .rejects.toThrow("cannot select an option and a custom answer");
  });

  it("refuses a note where the card takes no written answer", async () => {
    await expect(parseQuestionInteractionAnswers(set(false), note, questionSetToAskUserQuestionsPayload(set(false)).questions, { noteWithChoice: true }))
      .rejects.toThrow("custom answers are not enabled");
  });

  it.each([
    [{ minLength: 3 }, "ab", "at least 3"],
    [{ maxLength: 4 }, "abcde", "at most 4"],
    [{ inputType: "integer" as const }, "1.5", "valid integer"],
    [{ inputType: "number" as const, maximum: 10 }, "11", "at most 10"],
  ])("holds the note to the question's text limits %j", async (textValidation, otherText, message) => {
    const limited = { ...set(true), questions: [{ ...set(true).questions[0], textValidation }] };
    await expect(parseQuestionInteractionAnswers(limited, [{ questionId: "row6", optionIds: ["footage"], otherText }],
      questionSetToAskUserQuestionsPayload(limited).questions, { noteWithChoice: true })).rejects.toThrow(message);
  });

  it("still allows the note alone as the custom answer", async () => {
    const parsed = await parseQuestionInteractionAnswers(set(true), [{ questionId: "row6", optionIds: [], otherText: "a note" }],
      questionSetToAskUserQuestionsPayload(set(true)).questions, { noteWithChoice: true });
    expect(parsed.answers.row6).toEqual({ selectedOptionIds: [], customText: "a note" });
  });
});

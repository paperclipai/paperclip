// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskUserQuestionsInteraction } from "@paperclipai/shared";
import { interactionResolutionErrorMessage } from "@/lib/interaction-resolution-error";
import { InteractionQuestionForm } from "./InteractionQuestionForm";
import { QuestionForm } from "./QuestionForm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));

const questionSet = {
  schema: "paperclip.question_set.v1" as const,
  submitLabel: "Use this name",
  questions: [{ id: "product_name", prompt: "What is your product called?", required: true, answerMode: "text" as const,
    textValidation: { minLength: 1, pattern: "\\S", inputType: "text" as const } }],
};
const interaction = { id: "card", kind: "ask_user_questions", status: "pending",
  payload: { version: 1, questions: [], questionSet } } as unknown as AskUserQuestionsInteraction;

async function answerAndSubmit(form: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(form));
  const input = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Quillmere");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const button = [...host.querySelectorAll("button")].find(node => node.textContent === "Use this name")!;
  await act(async () => button.click());
  const text = host.textContent;
  await act(async () => root.unmount());
  host.remove();
  return text;
}

describe("a question with a pattern that the browser cannot evaluate", () => {
  afterEach(() => localStorage.clear());

  it("sends a saved card's answer to the server, which checks the pattern", async () => {
    const submit = vi.fn();
    await answerAndSubmit(<InteractionQuestionForm interaction={interaction} onSubmitInteractionAnswers={submit} errorMessage={String} />);
    expect(submit).toHaveBeenCalledExactlyOnceWith(interaction, [{ questionId: "product_name", optionIds: [], otherText: "Quillmere" }]);
  });

  it("shows a plain message when the server rejects the format", async () => {
    const submit = vi.fn().mockRejectedValue(new Error("Question product_name does not match the required format"));
    const text = await answerAndSubmit(<InteractionQuestionForm interaction={interaction} onSubmitInteractionAnswers={submit}
      errorMessage={interactionResolutionErrorMessage} />);
    expect(text).toContain("Use the requested format.");
    expect(text).not.toContain("product_name");
  });

  it("still holds the answer where no server check exists", async () => {
    const submit = vi.fn();
    const text = await answerAndSubmit(<QuestionForm id="runtime" questionSet={questionSet} onSubmit={submit} />);
    expect(submit).not.toHaveBeenCalled();
    expect(text).toContain("This question has an unsupported validation pattern.");
  });
});

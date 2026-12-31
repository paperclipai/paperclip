// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PaperclipQuestionSet } from "@paperclipai/adapter-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import {
  pendingRequestItemVerdictsInteraction,
  pendingRequestConfirmationInteraction,
} from "@/fixtures/issueThreadInteractionFixtures";
import type { IssueThreadInteraction } from "@/lib/issue-thread-interactions";
import { resetReviseDraftsForTests } from "@/lib/revise-draft-store";
import { QuestionForm } from "./QuestionForm";
import { TaskChatCompactInteractionCard } from "./TaskChatCompactInteractionCard";
import { TaskChatComposer } from "./TaskChatComposer";

vi.mock("@/components/LazyMarkdownEditor", () => ({
  LazyMarkdownEditor: forwardRef(function Editor(
    { value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder?: string },
    ref,
  ) {
    const input = useRef<HTMLTextAreaElement>(null);
    useImperativeHandle(ref, () => ({ focus: () => input.current?.focus(), clear: () => onChange(""), insertMarkdown: () => {} }));
    return <textarea ref={input} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />;
  }),
}));

const questionSet: PaperclipQuestionSet = {
  schema: "paperclip.question_set.v1",
  submitLabel: "Send answers",
  questions: [
    {
      id: "scope", prompt: "What should it **cover**?", required: true, answerMode: "single_select",
      options: [{ id: "all", label: "Everything" }],
      customAnswer: { enabled: true, label: "Something else" },
    },
    { id: "why", prompt: "Why now?", required: true, answerMode: "text" },
    { id: "who", prompt: "Who is it for?", required: true, answerMode: "text" },
    {
      id: "parts", prompt: "Which parts?", required: true, answerMode: "multi_select",
      options: [{ id: "ui", label: "Screens" }],
      customAnswer: { enabled: true, label: "Another part" },
    },
  ],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetReviseDraftsForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function show(content: React.ReactNode, mobile = false) {
  await act(async () => root.render(
    <ThemeProvider>
      <TaskChatComposer
        onAdd={vi.fn()}
        workMode="standard"
        mobile={mobile}
        takeover={{ id: "card", label: "A decision", pendingCount: 1, inlineSkip: true, content, onDismiss: vi.fn(), onSkip: vi.fn() }}
      />
    </ThemeProvider>,
  ));
}
const showQuestions = (props: Partial<React.ComponentProps<typeof QuestionForm>> = {}, mobile = false) =>
  show(<QuestionForm id="questions" questionSet={questionSet} onSubmit={vi.fn()} {...props} />, mobile);

const field = () => container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover-field"]');
const card = () => container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover"]')!;
const fieldInput = () => field()!.querySelector("textarea")!;
const messageBox = () => container.querySelector<HTMLElement>('[data-testid="task-chat-composer-message-spot"] > .paperclip-task-chat-composer')!;
const messageInput = () => messageBox().querySelector("textarea")!;
const option = (name: string) => [...card().querySelectorAll<HTMLElement>('[role="radio"], [role="checkbox"]')]
  .find((node) => node.textContent?.includes(name))!;
const button = (name: string, scope: ParentNode = container) => [...scope.querySelectorAll("button")]
  .find((node) => (node.getAttribute("aria-label") ?? node.textContent)?.trim() === name)!;
const click = (node: HTMLElement) => act(async () => node.click());
const type = (node: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(node, value);
  node.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("a card's text field in the message box's place", () => {
  it("swaps the message box for the write-in field and keeps both drafts", async () => {
    await showQuestions();
    await type(messageInput(), "Half a message");
    expect(field()).toBeNull();

    // Focus must be there before the tap ends, or iOS opens no keyboard.
    act(() => option("Something else").click());
    expect(field()!.contains(document.activeElement)).toBe(true);
    expect(card().contains(field())).toBe(false);
    expect(messageBox().classList.contains("hidden")).toBe(true);
    expect(button("Next", card())).toBeUndefined();

    await type(fieldInput(), "Only the inbox");
    act(() => button("Back to message").click());
    expect(field()).toBeNull();
    expect(messageBox().classList.contains("hidden")).toBe(false);
    expect(document.activeElement).toBe(messageInput());
    expect(messageInput().value).toBe("Half a message");
    expect(option("Something else").getAttribute("aria-checked")).toBe("false");

    await click(option("Something else"));
    expect(fieldInput().value).toBe("Only the inbox");
  });

  it("closes the field when another single choice is picked", async () => {
    await showQuestions();
    await click(option("Something else"));
    await click(option("Everything"));
    expect(field()).toBeNull();
    expect(option("Everything").getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the field through written answers and closes it for a choice", async () => {
    const onSubmit = vi.fn();
    await showQuestions({ onSubmit });
    await click(option("Something else"));
    await type(fieldInput(), "Only the inbox");
    await click(button("Next", field()!));
    expect(card().textContent).toContain("Why now?");
    expect(fieldInput().value).toBe("");
    expect(document.activeElement).toBe(fieldInput());
    await type(fieldInput(), "People asked");
    await click(button("Next", field()!));
    await type(fieldInput(), "Everyone");
    await click(button("Next", field()!));

    expect(field()).toBeNull();
    expect(card().textContent).toContain("Which parts?");
    await click(option("Screens"));
    await click(option("Another part"));
    await click(button("Back to message"));
    expect(option("Screens").getAttribute("aria-checked")).toBe("true");
    expect(option("Another part").getAttribute("aria-checked")).toBe("false");
    await click(button("Send answers", card()));
    expect(onSubmit).toHaveBeenCalledWith({
      schema: "paperclip.question_response.v1",
      answers: {
        scope: { selectedOptionIds: [], customText: "Only the inbox" },
        why: { text: "People asked" },
        who: { text: "Everyone" },
        parts: { selectedOptionIds: ["ui"] },
      },
    });
  });

  it("skips an optional written answer from the open field", async () => {
    const onSubmit = vi.fn();
    const [, why, who, parts] = questionSet.questions;
    await showQuestions({ onSubmit, questionSet: { ...questionSet, questions: [why!, { ...who!, required: false }, { ...why!, id: "more" }, { ...parts!, required: false }] } });
    await click(button("Write your answer", card()));
    expect(button("Skip", field()!)).toBeUndefined();
    await type(fieldInput(), "People asked");
    await click(button("Next", field()!));
    await type(fieldInput(), "Not sure yet");
    // The next question is a written one, so the field and a phone's keyboard stay.
    await click(button("Skip", field()!));
    expect(card().textContent).toContain("3 of 4");
    expect(document.activeElement).toBe(fieldInput());
    await type(fieldInput(), "They asked twice");
    await click(button("Next", field()!));
    await click(option("Another part"));
    await click(button("Skip", field()!));
    expect(onSubmit).toHaveBeenCalledWith({
      schema: "paperclip.question_response.v1",
      answers: { why: { text: "People asked" }, more: { text: "They asked twice" } },
    });
  });

  it("shows a written answer in the card and opens it on a tap", async () => {
    await showQuestions({ questionSet: { ...questionSet, questions: [questionSet.questions[1]!] } });
    expect(field()).toBeNull();
    await click(button("Write your answer", card()));
    await type(fieldInput(), "People asked");
    await click(button("Back to message"));
    expect(button("People asked", card())).toBeTruthy();
  });

  it("reports a missing answer and a failed send inside the field", async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error("The server is away."));
    await showQuestions({ onSubmit, questionSet: { ...questionSet, questions: [questionSet.questions[1]!] } });
    await click(button("Write your answer", card()));
    await click(button("Send answers", field()!));
    expect(field()!.textContent).toContain("This question is required.");
    await type(fieldInput(), "People asked");
    await click(button("Send answers", field()!));
    expect(field()!.textContent).toContain("The server is away.");
    expect(fieldInput().value).toBe("People asked");
  });

  it("closes on Escape", async () => {
    await showQuestions();
    await click(option("Something else"));
    await act(async () => {
      fieldInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(messageInput());
  });

  it("folds the card to its question while a phone's field has focus", async () => {
    await showQuestions({}, true);
    const body = card().querySelector('[data-testid="task-chat-composer-takeover-body"]')!;
    await click(option("Something else"));
    expect(body.classList.contains("hidden")).toBe(true);
    expect(card().querySelector('[data-testid="task-chat-composer-takeover-folded"]')?.textContent).toBe("What should it cover?");
    // Closing the keyboard shows the whole card again.
    await act(async () => fieldInput().blur());
    expect(body.classList.contains("hidden")).toBe(false);
    expect(field()).not.toBeNull();
  });

  it("moves a rejection note and keeps it after Back to message", async () => {
    const onRejectInteraction = vi.fn();
    const interaction = {
      ...pendingRequestConfirmationInteraction,
      payload: { ...pendingRequestConfirmationInteraction.payload, target: null, rejectRequiresReason: true, rejectLabel: "Request changes" },
    } as IssueThreadInteraction;
    await show(<TaskChatCompactInteractionCard interaction={interaction} presentation="takeover" onAcceptInteraction={vi.fn()} onRejectInteraction={onRejectInteraction} />);
    await click(button("Request changes", card()));
    expect(document.activeElement).toBe(fieldInput());
    expect(button("Request changes", field()!).disabled).toBe(true);
    await type(fieldInput(), "Shorter, please");
    await click(button("Back to message"));
    expect(card().textContent).toContain("Unsent note: Shorter, please");
    await click(button("Request changes", card()));
    await click(button("Request changes", field()!));
    expect(onRejectInteraction).toHaveBeenCalledWith(interaction, "Shorter, please");
  });

  it("takes back an item's verdict and keeps its reason", async () => {
    const { payload } = pendingRequestItemVerdictsInteraction;
    const interaction = {
      ...pendingRequestItemVerdictsInteraction,
      payload: { ...payload, items: payload.items.map(({ id, label }) => ({ id, label })) },
    } as IssueThreadInteraction;
    const showVerdicts = () => show(<TaskChatCompactInteractionCard interaction={interaction} presentation="takeover" draftKey="verdicts" onSubmitInteractionVerdicts={vi.fn()} />);
    await showVerdicts();
    await click(button("reject", card()));
    await type(fieldInput(), "Off brand");
    await click(button("Back to message"));
    expect(button("reject", card()).getAttribute("aria-pressed")).toBe("false");
    expect(card().textContent).toContain("Unsent note: Off brand");
    // Another card or a reload takes the card away; the note comes back with it.
    await show(null);
    await showVerdicts();
    expect(card().textContent).toContain("0 decided");
    expect(card().textContent).toContain("Unsent note: Off brand");
    await click(button("reject", card()));
    expect(fieldInput().value).toBe("Off brand");
    await click(button("Submit rejection reason", field()!));
    expect(field()).toBeNull();
    expect(card().textContent).toContain("1 decided");
  });
});

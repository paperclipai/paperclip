// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { captureProductAnalyticsEvent } from "./analytics/product-analytics";
import { questionDraftKey, retireQuestionDraft, useQuestionDraft, type QuestionView } from "./question-draft";

vi.mock("./analytics/product-analytics", () => ({ captureProductAnalyticsEvent: vi.fn() }));
afterEach(() => { localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks(); });

it("counts edited cross-view arrivals, including a missing draft, without exposing answers or another viewer’s state", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const key = questionDraftKey("company", "Leia", "decision")!;
  function Form({ owner, view }: { owner: string; view: QuestionView }) {
    const { draft, update } = useQuestionDraft(questionDraftKey("company", owner, "decision"), view, 5, () => ({
      page: 0, answers: {}, customActive: {},
    }));
    return <button onClick={() => update(() => ({
      page: 3, answers: { fourth: { customText: "Unsent private text" } }, customActive: { fourth: true },
    }))}>{draft.page + 1} {draft.answers.fourth?.customText}</button>;
  }
  const open = (owner: string, view: QuestionView) => act(() =>
    root.render(<Form key={owner + view} owner={owner} view={view} />));
  try {
    open("Leia", "inbox");
    expect(localStorage.getItem(key)).toBeNull();
    act(() => host.querySelector("button")!.click());
    open("Rowan", "task");
    expect(host.textContent).not.toContain("Unsent");
    open("Leia", "task");
    expect(host.textContent).toContain("4 Unsent private text");
    expect(captureProductAnalyticsEvent).toHaveBeenCalledExactlyOnceWith(
      "question_draft_restored", { from: "inbox", to: "task", match: "true" });
    localStorage.removeItem(key);
    open("Leia", "inbox");
    expect(captureProductAnalyticsEvent).toHaveBeenLastCalledWith(
      "question_draft_restored", { from: "task", to: "inbox", match: "false" });
    act(() => host.querySelector("button")!.click());
    act(() => retireQuestionDraft(key));
    open("Leia", "task");
    expect(host.textContent).not.toContain("Unsent");
    expect(captureProductAnalyticsEvent).toHaveBeenCalledTimes(2);
  } finally { act(() => root.unmount()); }
});

it("counts a stale but valid saved answer as a failed restoration", () => {
  const key = questionDraftKey("company", "Leia", "stale")!;
  const host = document.createElement("div");
  const root = createRoot(host);
  function Form({ view }: { view: QuestionView }) {
    const { draft, update } = useQuestionDraft(key, view, 2, () => ({ page: 0, answers: {}, customActive: {} }));
    return <button onClick={() => update(current => ({ ...current, answers: { q: { text: "Latest private answer" } } }))}>
      {draft.answers.q?.text}
    </button>;
  }
  try {
    act(() => root.render(<Form key="inbox" view="inbox" />));
    act(() => host.querySelector("button")!.click());
    const stale = JSON.parse(localStorage.getItem(key)!);
    stale.answers.q.text = "Previously saved answer";
    localStorage.setItem(key, JSON.stringify(stale));
    act(() => root.render(<Form key="task" view="task" />));
    expect(host.textContent).toContain("Previously saved answer");
    expect(captureProductAnalyticsEvent).toHaveBeenCalledExactlyOnceWith(
      "question_draft_restored", { from: "inbox", to: "task", match: "false" });
  } finally { act(() => root.unmount()); }
});

it("merges another tab’s answers while keeping the open page through the next edit", () => {
  const key = questionDraftKey("company", "Leia", "tabs")!;
  const host = document.createElement("div");
  const root = createRoot(host);
  function Form() {
    const { draft, update } = useQuestionDraft(key, "inbox", 5, () => ({ page: 0, answers: {}, customActive: {} }));
    return <button onClick={() => update(current => ({
      ...current, answers: { ...current.answers, local: { text: "Local edit" } },
    }))}>{draft.page + 1} {draft.answers.remote?.text}</button>;
  }
  try {
    act(() => root.render(<Form />));
    act(() => {
      localStorage.setItem(key, JSON.stringify({ page: 3, answers: { remote: { text: "Remote edit" } }, customActive: {} }));
      window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
    });
    expect(host.textContent).toBe("1 Remote edit");
    act(() => host.querySelector("button")!.click());
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      page: 0, answers: { remote: { text: "Remote edit" }, local: { text: "Local edit" } }, customActive: {},
    });
  } finally { act(() => root.unmount()); }
});

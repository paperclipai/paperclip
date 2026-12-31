import { expect, it } from "vitest";
import { openAnswerEditor } from "./identity-questions-and-approvals.js";
import { fillAnswerInBothTabs } from "./identity-confirmation-workflows.js";

/** A form whose editor mounts a moment after the form itself, as the lazily loaded editor does. */
function lateForm(editorId: string, options: string[] = []) {
  const events: string[] = []; let mounted = false; setTimeout(() => { mounted = true; }, 30);
  const editor = { isVisible: async () => mounted, waitFor: async () => { while (!mounted) await new Promise(resolve => setTimeout(resolve, 5)); events.push("editor"); } };
  const missing = { waitFor: async () => { throw new Error("No such editor"); } };
  // The form shows its answer field at once, so there is no closed field to open.
  const byTestId = (id: string) => {
    const shown = id === editorId ? editor : missing;
    const field = { isVisible: async () => id === editorId && mounted, waitFor: async () => { if (shown === missing) await missing.waitFor(); }, locator: () => ({ first: () => shown }), last: () => field, or: (other: unknown) => other };
    return field;
  };
  const form = { getByTestId: byTestId,
    getByRole: (_role: string, { name }: { name: string }) => ({ click: async () => { if (!options.includes(name)) throw new Error(`No option named ${name}`); events.push(`choose ${name}`); } }) };
  return { form: form as never, events };
}
// Cohort 18 (necessary-question): the form asked for text, but the harness looked before the editor mounted and hunted for an "Other" option.
it("waits for a text question's editor instead of looking for an Other option", async () => {
  const f = lateForm("question-text-answer-composer"); await openAnswerEditor(f.form, { answerMode: "text" }); expect(f.events).toEqual(["editor"]);
});
it("chooses a choice question's own custom answer first", async () => {
  const named = lateForm("question-other-answer-composer", ["Something else"]);
  await openAnswerEditor(named.form, { answerMode: "single_select", customAnswer: { label: "Something else" } }); expect(named.events).toEqual(["choose Something else", "editor"]);
  const plain = lateForm("question-other-answer-composer", ["Other"]); await openAnswerEditor(plain.form, { answerMode: "single_select" }); expect(plain.events).toEqual(["choose Other", "editor"]);
});
it("still fails when the form offers neither the editor nor the option its question declares", async () => {
  await expect(openAnswerEditor(lateForm("question-other-answer-composer").form, { answerMode: "text" })).rejects.toThrow("No such editor");
  await expect(openAnswerEditor(lateForm("question-text-answer-composer").form, { answerMode: "single_select" })).rejects.toThrow("No option named Other");
});

/** Two tabs whose draft travels from the first to the second after a delay; typing first and receiving later joins the texts. */
function sharedTabs(delayMs: number | null, received = (typed: string, draft: string) => typed + draft) {
  const text = ["", ""], fills: number[] = [];
  const tab = (index: number) => ({ evaluate: async () => text[index], fill: async (value: string) => {
    fills.push(index); text[index] = value;
    if (index === 0 && delayMs !== null) setTimeout(() => { text[1] = received(text[1]!, value); }, delayMs);
  } }) as never;
  return { first: tab(0), second: tab(1), text, fills };
}
// Cohort 18 (duplicate-answer): both tabs were typed into at once and the saved answer read "AcornAcorn".
it("lets the shared draft reach the second tab instead of typing over it", async () => {
  const tabs = sharedTabs(60); await fillAnswerInBothTabs(tabs.first, tabs.second, "Acorn", 1_000);
  expect(tabs.text).toEqual(["Acorn", "Acorn"]); expect(tabs.fills).toEqual([0]);
});
it("types in the second tab when no draft arrives", async () => {
  const tabs = sharedTabs(null); await fillAnswerInBothTabs(tabs.first, tabs.second, "Acorn", 1_000, 60);
  expect(tabs.text).toEqual(["Acorn", "Acorn"]); expect(tabs.fills).toEqual([0, 1]);
});
it("refuses to submit when a tab holds anything but the exact answer", async () => {
  const text = ["", "AcornAcorn"], tab = (index: number) => ({ evaluate: async () => text[index], fill: async (value: string) => { if (index === 0) text[0] = value; } }) as never;
  await expect(fillAnswerInBothTabs(tab(0), tab(1), "Acorn", 1_000, 20)).rejects.toThrow("do not both hold the exact answer");
});

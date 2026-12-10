import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { hashKey } from "@tanstack/react-query";
import type { PaperclipQuestionResponse } from "@paperclipai/adapter-utils";
import type { AskUserQuestionsInteraction } from "@paperclipai/shared";
import { captureProductAnalyticsEvent } from "@/lib/analytics/product-analytics";
import { clearDraft, loadStructuredDraft, saveStructuredDraft } from "./composer-draft";

export type QuestionView = "inbox" | "task";
export type QuestionDraft = {
  page: number;
  answers: PaperclipQuestionResponse["answers"];
  customActive: Record<string, boolean>;
};

// Browsers may disable storage or hit their quota. Keep that draft usable
// during same-tab navigation, and release it on settlement or a successful save.
const unsaved = new Map<string, QuestionDraft>();
const changeEvent = "paperclip:question-draft-changed";

export function questionDraftKey(companyId: string | null | undefined, userId: string | null | undefined, decisionId: string) {
  return companyId && userId ? `paperclip:question:${JSON.stringify([companyId, userId, decisionId])}` : undefined;
}

export function interactionQuestionDraftKey(interaction: AskUserQuestionsInteraction, userId?: string | null) {
  const decisionId = interaction.sourceRunId && interaction.payload.runtimeRequestId
    ? `runtime:${interaction.sourceRunId}:${interaction.payload.runtimeRequestId}` : interaction.id;
  return questionDraftKey(interaction.companyId, userId, decisionId);
}

export function retireQuestionDraft(key?: string) {
  if (key) {
    unsaved.delete(key);
    try { sessionStorage.removeItem(key + ":departure"); } catch { /* Storage is optional. */ }
    clearDraft(key);
    window.dispatchEvent(new CustomEvent(changeEvent, { detail: key }));
  }
}

function readDraft(key?: string) {
  const saved = key ? unsaved.get(key) ?? loadStructuredDraft<QuestionDraft | null>(key, null) : null;
  return saved && Number.isInteger(saved.page) && saved.answers && saved.customActive ? saved : null;
}

function formState(saved: QuestionDraft, count: number): QuestionDraft {
  return { page: Math.min(Math.max(saved.page, 0), Math.max(count - 1, 0)), answers: saved.answers, customActive: saved.customActive };
}

/** The caller keys its form by decision and viewer. Writes happen in edit handlers,
 * so navigating away cannot race a debounced save or an old mount effect. */
export function useQuestionDraft(key: string | undefined, view: QuestionView | undefined, count: number, initial: () => QuestionDraft) {
  const [starting] = useState(initial);
  const [draft, setDraft] = useState(() => formState(readDraft(key) ?? starting, count));
  const current = useRef(draft);
  const edited = useRef(false);

  const displayed = useRef(draft);
  useLayoutEffect(() => {
    displayed.current = formState(draft, count);
  }, [draft, count]);

  useLayoutEffect(() => {
    if (!key) return;
    const saved = readDraft(key);
    edited.current = !!saved;
    if (!view) return;

    const departureKey = key + ":departure";
    // hashKey serializes with stable object key order. This exact snapshot of
    // the rendered form stays in this tab and is consumed on the next arrival.
    try {
      const stored = sessionStorage.getItem(departureKey);
      sessionStorage.removeItem(departureKey);
      const previous = stored ? JSON.parse(stored) : null;
      if ((previous?.view === "inbox" || previous?.view === "task") && previous.view !== view) {
        const match = !!saved && previous.state === hashKey([displayed.current]);
        captureProductAnalyticsEvent("question_draft_restored", { from: previous.view, to: view, match: String(match) });
      }
    } catch { /* A browser can disable tab storage. */ }

    function rememberDeparture() {
      if (!edited.current) return;
      try {
        sessionStorage.setItem(departureKey, JSON.stringify({ view, state: hashKey([displayed.current]) }));
      } catch { /* Draft persistence is independent of measuring restoration. */ }
    }
    window.addEventListener("pagehide", rememberDeparture);
    return () => {
      window.removeEventListener("pagehide", rememberDeparture);
      rememberDeparture();
    };
  }, [key, view]);

  useEffect(() => {
    if (!key) return;
    const sync = (event: Event) => {
      if (event.type === "storage" ? (event as StorageEvent).key !== key : (event as CustomEvent).detail !== key) return;
      if (event.type === "storage") unsaved.delete(key);
      const saved = readDraft(key);
      edited.current = !!saved;
      // Existing forms share answers, but paging is local until a form opens.
      const next = formState(saved ? { ...saved, page: current.current.page } : starting, count);
      current.current = next;
      setDraft(next);
    };
    window.addEventListener("storage", sync);
    window.addEventListener(changeEvent, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(changeEvent, sync);
    };
  }, [key, count, starting]);

  function update(change: (latest: QuestionDraft) => QuestionDraft, isAnswerEdit = true) {
    const shared = readDraft(key) ?? current.current;
    const next = formState(change({ ...shared, page: current.current.page }), count);
    current.current = next;
    setDraft(next);
    edited.current ||= isAnswerEdit;
    if (key && edited.current) {
      if (saveStructuredDraft(key, next)) unsaved.delete(key);
      else unsaved.set(key, next);
      window.dispatchEvent(new CustomEvent(changeEvent, { detail: key }));
    }
  }

  return { draft: formState(draft, count), update };
}

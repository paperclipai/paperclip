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
    try { sessionStorage.removeItem(key + ":departure"); } catch {}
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
    try {
      const stored = sessionStorage.getItem(departureKey);
      sessionStorage.removeItem(departureKey);
      const previous = stored ? JSON.parse(stored) : null;
      if ((previous?.view === "inbox" || previous?.view === "task") && previous.view !== view) {
        const match = !!saved && previous.state === hashKey([displayed.current]);
        captureProductAnalyticsEvent("question_draft_restored", { from: previous.view, to: view, match: String(match) });
      }
    } catch {}

    function rememberDeparture() {
      if (!edited.current) return;
      try {
        sessionStorage.setItem(departureKey, JSON.stringify({ view, state: hashKey([displayed.current]) }));
      } catch {}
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

  function latestDraft() {
    const shared = readDraft(key) ?? current.current;
    return { ...shared, page: current.current.page };
  }

  function update(change: (latest: QuestionDraft) => QuestionDraft, isAnswerEdit = true) {
    const next = formState(change(latestDraft()), count);
    current.current = next;
    setDraft(next);
    edited.current ||= isAnswerEdit;
    if (key && edited.current) {
      if (saveStructuredDraft(key, next)) unsaved.delete(key);
      else unsaved.set(key, next);
      window.dispatchEvent(new CustomEvent(changeEvent, { detail: key }));
    }
    return next;
  }

  return { draft: formState(draft, count), latestDraft, update };
}

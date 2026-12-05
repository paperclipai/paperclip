import { createContext, useLayoutEffect, useRef, useState } from "react";
import { ONBOARDING_WELCOME_CHOICE_KEY_PREFIX, type IssueThreadInteraction } from "@paperclipai/shared";

export function isOnboardingWelcomeChoice(interaction: IssueThreadInteraction) {
  return interaction.kind === "ask_user_questions"
    && interaction.idempotencyKey === `${ONBOARDING_WELCOME_CHOICE_KEY_PREFIX}${interaction.issueId}`;
}

export function isOverviewVerificationPlaceholder(check: {
  commandOrCheck?: unknown; reasonCode?: unknown; detail?: unknown;
}) {
  return typeof check.commandOrCheck === "string" && /^verification-\d+$/.test(check.commandOrCheck)
    && check.reasonCode === "other" && typeof check.detail === "string"
    && /^(?:conversational overview[;:.]\s*)?nothing to verify[.!]?$/i.test(check.detail.trim());
}

export const OnboardingWelcomeContext = createContext<{
  runId: string | null;
  animate: boolean;
  completeAnimation: () => void;
  revealingChoices: boolean;
  completeChoices: () => void;
} | null>(null);

export type WelcomeAnimation =
  | { phase: "welcome"; commentId: string; onComplete: () => void }
  | { phase: "choices"; onComplete: () => void };

const seenThisDocument = new Set<string>();
const storageKey = (issueId: string) => `paperclip:onboarding-welcome-seen:${issueId}`;

export function seenOnboardingWelcome(issueId: string) {
  if (seenThisDocument.has(issueId)) return true;
  try { return window.sessionStorage.getItem(storageKey(issueId)) === "1"; }
  catch { return false; }
}

export function rememberOnboardingWelcome(issueId: string) {
  seenThisDocument.add(issueId);
  try { window.sessionStorage.setItem(storageKey(issueId), "1"); }
  catch { /* Still remember it for the current document. */ }
}

export function afterVisibleConversationPaint(start: () => void): () => void {
  let firstFrame = 0;
  let secondFrame = 0;
  let cancelled = false;
  let started = false;
  const schedule = () => {
    if (document.visibilityState === "hidden" || cancelled || started || firstFrame) return;
    firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        firstFrame = 0;
        if (!cancelled && document.visibilityState !== "hidden") { started = true; start(); }
      });
    });
  };
  document.addEventListener("visibilitychange", schedule);
  schedule();
  return () => {
    cancelled = true;
    cancelAnimationFrame(firstFrame);
    cancelAnimationFrame(secondFrame);
    document.removeEventListener("visibilitychange", schedule);
  };
}

export function useVisibleWelcomeEntry<T extends HTMLElement = HTMLDivElement>(enabled: boolean, historyVisible: boolean) {
  const element = useRef<T>(null);
  const [inView, setInView] = useState(false);
  useLayoutEffect(() => {
    if (!enabled || !historyVisible || !element.current) return;
    let intersecting = false;
    const update = () => setInView(intersecting && document.visibilityState === "visible");
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = entry.isIntersecting;
      update();
    });
    observer.observe(element.current);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [enabled, historyVisible]);

  return { element, playing: enabled && historyVisible && inView };
}

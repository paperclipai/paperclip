import { useEffect, useRef, useState } from "react";
import type { RunStartupStage } from "@paperclipai/shared";

/** The startup step a claimed run is on, in the words the board shows. */
export const RUN_STARTUP_STAGE_LABELS: Readonly<Record<RunStartupStage, string>> = {
  getting_ready: "Getting ready",
  starting_environment: "Waking up",
  preparing_workspace: "Preparing workspace",
  restoring_session: "Restoring session",
  connecting_tools: "Connecting tools",
  starting_agent: "Starting agent",
};

export function runStartupStageLabel(
  stage: RunStartupStage | null | undefined,
  sessionResumed = false,
): string | null {
  if (!stage) return null;
  if (sessionResumed && stage === "starting_agent") {
    return "Resuming session";
  }
  return RUN_STARTUP_STAGE_LABELS[stage] ?? null;
}

/**
 * How long a new stage must stay current before its label replaces the shown
 * one. Most startup steps take a few milliseconds; a label for one of them
 * would only stay up, held for reading, after its step had ended. This is the
 * delay loading indicators commonly use before they appear.
 */
export const STARTUP_LABEL_SHOW_DELAY_MS = 300;

/** The shortest time a shown label stays: five-sixths of a second, the usual subtitle minimum. */
export const STARTUP_LABEL_MIN_HOLD_MS = 833;

/** Reading time per character, at 20 characters a second, the usual adult subtitle reading speed. */
export const STARTUP_LABEL_MS_PER_CHARACTER = 50;

/** How long a shown label stays before the next one replaces it, long enough to read it comfortably. */
export function startupLabelHoldMs(label: string | null): number {
  return label === null ? 0 : Math.max(STARTUP_LABEL_MIN_HOLD_MS, label.length * STARTUP_LABEL_MS_PER_CHARACTER);
}

/** How long `label` must still wait before it replaces `shown`; zero or less when it can show now. */
function heldLabelWaitMs(
  label: string | null,
  since: number,
  shown: string | null,
  shownAt: number,
  now: number,
  immediateEnd = false,
): number {
  if (label === null && immediateEnd) return 0;
  const delay = label === null ? 0 : STARTUP_LABEL_SHOW_DELAY_MS - (now - since);
  return Math.max(delay, startupLabelHoldMs(shown) - (now - shownAt));
}

export interface UseHeldLabelOptions {
  /** When true, clearing the label (`null`) transitions immediately without holding the previous subtitle. */
  immediateEnd?: boolean;
}

/**
 * The label to show for a label that changes as startup moves on. A new label
 * shows once it has stayed current for the show delay, so a step too short to
 * name never appears, and once the shown label has been up long enough to
 * read. Labels that came and went in between are skipped. The end of startup
 * (null) needs no delay, because it is not a guess about a step's length, and
 * clears immediately on resumed warm turns so sub-second warm turns never hold
 * a stale startup subtitle over active thinking.
 */
export function useHeldLabel(label: string | null, options?: UseHeldLabelOptions): string | null {
  const immediateEnd = options?.immediateEnd === true;
  // The first label shows at once: a task opened during startup may show a stage that has been current for a while,
  // and the default in its place, `Thinking`, would be wrong.
  const [shown, setShown] = useState(label);
  const shownAtRef = useRef(Date.now());
  // When the current label value first arrived.
  const currentRef = useRef({ label, since: Date.now() });
  if (currentRef.current.label !== label) currentRef.current = { label, since: Date.now() };
  // Once the delay and the hold have passed, show the change in this render, not a later one.
  const ready = label !== shown &&
    heldLabelWaitMs(label, currentRef.current.since, shown, shownAtRef.current, Date.now(), immediateEnd) <= 0;
  useEffect(() => {
    if (label === shown) return;
    const show = () => {
      shownAtRef.current = Date.now();
      setShown(label);
    };
    const remainingMs = heldLabelWaitMs(label, currentRef.current.since, shown, shownAtRef.current, Date.now(), immediateEnd);
    if (remainingMs <= 0) {
      show();
      return;
    }
    const timer = setTimeout(show, remainingMs);
    return () => clearTimeout(timer);
  }, [label, shown, immediateEnd]);
  return ready ? label : shown;
}

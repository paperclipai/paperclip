import { createContext, useContext, useMemo } from "react";
import { MotionConfigContext, useReducedMotion, type Transition } from "motion/react";
import tokenStyles from "../../motion-tokens.css?raw";

/**
 * Playback scale multiplier for chat tasks panel motion (1 = production speed,
 * 2 = 0.5x slow-mo, 4 = 0.25x slow-mo). Production always uses the default 1;
 * Storybook wraps the real component in this provider to inspect curves live.
 */
export const ChatTasksMotionScaleContext = createContext<number>(1);

export function useChatTasksMotionScale(): number {
  const scale = useContext(ChatTasksMotionScaleContext);
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

/**
 * Honors both the system `prefers-reduced-motion: reduce` media query and any
 * enclosing `<MotionConfig reducedMotion="always" | "never" />`.
 */
export function useChatTasksReducedMotion(): boolean {
  const prefersReduced = Boolean(useReducedMotion());
  const motionConfig = useContext(MotionConfigContext);
  if (motionConfig.reducedMotion === "always") return true;
  if (motionConfig.reducedMotion === "never") return false;
  return prefersReduced;
}

const TOKEN_DEFAULTS = new Map(
  [...tokenStyles.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]),
);

function createTokenReader() {
  const computed = typeof document === "undefined" ? null : getComputedStyle(document.documentElement);
  const read = (name: string): string => {
    const live = computed?.getPropertyValue(name).trim();
    return live || TOKEN_DEFAULTS.get(name) || "";
  };
  return {
    number(name: string): number {
      return Number.parseFloat(read(name)) || 0;
    },
    milliseconds(name: string): number {
      const value = read(name);
      return (Number.parseFloat(value) || 0) * (value.endsWith("ms") ? 1 : 1000);
    },
    ease(name: string): [number, number, number, number] | "linear" {
      const match = read(name).match(/^cubic-bezier\(([^)]+)\)$/);
      const points = match?.[1]?.split(",").map(Number);
      return points?.length === 4 && points.every(Number.isFinite)
        ? (points as [number, number, number, number])
        : "linear";
    },
  };
}

export interface ChatTasksMotionTimings {
  layoutSpring: Transition;
  rowEnterSpring: Transition;
  accordionOpenSpring: Transition;
  countSpring: Transition;
  statusSpring: Transition;
  layoutDuration: number;
  rowEnterDuration: number;
  rowEnterFadeDuration: number;
  rowExitDuration: number;
  rowExitFadeDuration: number;
  rowSettleDuration: number;
  accordionOpenDuration: number;
  accordionOpenFadeDuration: number;
  accordionCloseDuration: number;
  accordionCloseFadeDuration: number;
  staggerSeconds: number;
  countDuration: number;
  countPopDuration: number;
  statusDuration: number;
  statusDoneDuration: number;
  washMs: number;
  burstMs: number;
  groupPulseMs: number;
  cleanupBufferMs: number;
  rowTravel: number;
  rowAccordionTravel: number;
  rowExitTravel: number;
  sectionEnterTravel: number;
  countTravel: number;
  rowEnterScale: number;
  rowAccordionScale: number;
  rowExitScale: number;
  rowSettleStartScale: number;
  rowSettlePeakScale: number;
  emptyScale: number;
  countDigitScale: number;
  countPopUpScale: number;
  countPopDownScale: number;
  countPopSettleScale: number;
  statusEnterScale: number;
  statusExitScale: number;
  statusEnterRotate: number;
  statusDoneOvershootScale: number;
  statusDoneSettleScale: number;
  statusDoneStartRotate: number;
  statusDoneOvershootRotate: number;
  easeOutExpo: [number, number, number, number] | "linear";
  easeStandard: [number, number, number, number] | "linear";
}

function visualSpring(durationSeconds: number, bounce: number, reducedMotion: boolean): Transition {
  if (reducedMotion || durationSeconds <= 0) return { duration: 0 };
  return {
    type: "spring",
    visualDuration: durationSeconds,
    bounce,
  };
}

export function readChatTasksMotionTimings(scale: number, reducedMotion: boolean): ChatTasksMotionTimings {
  const reader = createTokenReader();
  const effectiveScale = reducedMotion ? 0 : scale;
  const scaledSeconds = (name: string): number =>
    reducedMotion ? 0 : (reader.milliseconds(name) / 1000) * scale;

  const layoutDuration = scaledSeconds("--chat-tasks-motion-layout");
  const rowEnterDuration = scaledSeconds("--chat-tasks-motion-row-enter");
  const accordionOpenDuration = scaledSeconds("--chat-tasks-motion-accordion-open");
  const countDuration = scaledSeconds("--chat-tasks-motion-count");
  const statusDuration = scaledSeconds("--chat-tasks-motion-status");

  return {
    layoutSpring: visualSpring(layoutDuration, reader.number("--chat-tasks-motion-layout-bounce"), reducedMotion),
    rowEnterSpring: visualSpring(rowEnterDuration, reader.number("--chat-tasks-motion-row-enter-bounce"), reducedMotion),
    accordionOpenSpring: visualSpring(accordionOpenDuration, reader.number("--chat-tasks-motion-accordion-bounce"), reducedMotion),
    countSpring: visualSpring(countDuration, reader.number("--chat-tasks-motion-count-bounce"), reducedMotion),
    statusSpring: visualSpring(statusDuration, reader.number("--chat-tasks-motion-status-bounce"), reducedMotion),
    layoutDuration,
    rowEnterDuration,
    rowEnterFadeDuration: scaledSeconds("--chat-tasks-motion-row-enter-fade"),
    rowExitDuration: scaledSeconds("--chat-tasks-motion-row-exit"),
    rowExitFadeDuration: scaledSeconds("--chat-tasks-motion-row-exit-fade"),
    rowSettleDuration: scaledSeconds("--chat-tasks-motion-row-settle"),
    accordionOpenDuration,
    accordionOpenFadeDuration: scaledSeconds("--chat-tasks-motion-accordion-open-fade"),
    accordionCloseDuration: scaledSeconds("--chat-tasks-motion-accordion-close"),
    accordionCloseFadeDuration: scaledSeconds("--chat-tasks-motion-accordion-close-fade"),
    staggerSeconds: scaledSeconds("--chat-tasks-motion-stagger"),
    countDuration,
    countPopDuration: scaledSeconds("--chat-tasks-motion-count-pop"),
    statusDuration,
    statusDoneDuration: scaledSeconds("--chat-tasks-motion-status-done"),
    washMs: Math.round(reader.milliseconds("--chat-tasks-motion-wash") * effectiveScale),
    burstMs: Math.round(reader.milliseconds("--chat-tasks-motion-burst") * effectiveScale),
    groupPulseMs: Math.round(reader.milliseconds("--chat-tasks-motion-group-pulse") * effectiveScale),
    cleanupBufferMs: Math.round(reader.milliseconds("--chat-tasks-motion-cleanup-buffer") * effectiveScale),
    rowTravel: reducedMotion ? 0 : reader.number("--chat-tasks-motion-row-travel"),
    rowAccordionTravel: reducedMotion ? 0 : reader.number("--chat-tasks-motion-row-accordion-travel"),
    rowExitTravel: reducedMotion ? 0 : reader.number("--chat-tasks-motion-row-exit-travel"),
    sectionEnterTravel: reducedMotion ? 0 : reader.number("--chat-tasks-motion-section-enter-travel"),
    countTravel: reducedMotion ? 0 : reader.number("--chat-tasks-motion-count-travel"),
    rowEnterScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-row-enter-scale"),
    rowAccordionScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-row-accordion-scale"),
    rowExitScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-row-exit-scale"),
    rowSettleStartScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-row-settle-start-scale"),
    rowSettlePeakScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-row-settle-peak-scale"),
    emptyScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-empty-scale"),
    countDigitScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-count-digit-scale"),
    countPopUpScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-count-pop-up-scale"),
    countPopDownScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-count-pop-down-scale"),
    countPopSettleScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-count-pop-settle-scale"),
    statusEnterScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-status-enter-scale"),
    statusExitScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-status-exit-scale"),
    statusEnterRotate: reducedMotion ? 0 : reader.number("--chat-tasks-motion-status-enter-rotate"),
    statusDoneOvershootScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-status-done-overshoot-scale"),
    statusDoneSettleScale: reducedMotion ? 1 : reader.number("--chat-tasks-motion-status-done-settle-scale"),
    statusDoneStartRotate: reducedMotion ? 0 : reader.number("--chat-tasks-motion-status-done-start-rotate"),
    statusDoneOvershootRotate: reducedMotion ? 0 : reader.number("--chat-tasks-motion-status-done-overshoot-rotate"),
    easeOutExpo: reader.ease("--motion-ease-out-expo"),
    easeStandard: reader.ease("--motion-ease-standard"),
  };
}

/**
 * Shared memoized timings provided by the tasks panel so child rows and status
 * icons never repeat `getComputedStyle` reads on every render.
 */
export const ChatTasksMotionTimingsContext = createContext<ChatTasksMotionTimings | null>(null);

export function useChatTasksMotionTimings(): ChatTasksMotionTimings {
  const provided = useContext(ChatTasksMotionTimingsContext);
  const scale = useChatTasksMotionScale();
  const reducedMotion = useChatTasksReducedMotion();
  const fallback = useMemo(
    () => (provided ? null : readChatTasksMotionTimings(scale, reducedMotion)),
    [provided, scale, reducedMotion],
  );
  return provided ?? fallback!;
}

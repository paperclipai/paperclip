import { createContext, useContext } from "react";
import { MotionConfigContext, useReducedMotion, type Transition } from "motion/react";
import { motionEase, motionMilliseconds, motionNumber } from "@/lib/onboarding-motion-tokens";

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

export interface ChatTasksMotionTimings {
  layoutSpring: Transition;
  rowEnterSpring: Transition;
  accordionOpenSpring: Transition;
  countSpring: Transition;
  statusSpring: Transition;
  layoutDuration: number;
  rowEnterDuration: number;
  rowExitDuration: number;
  accordionOpenDuration: number;
  accordionCloseDuration: number;
  staggerSeconds: number;
  countDuration: number;
  statusDuration: number;
  washMs: number;
  burstMs: number;
  groupPulseMs: number;
  rowTravel: number;
  countTravel: number;
  easeOutExpo: [number, number, number, number] | "linear";
  easeStandard: [number, number, number, number] | "linear";
}

function scaledSeconds(tokenName: string, scale: number, reducedMotion: boolean): number {
  if (reducedMotion) return 0;
  return (motionMilliseconds(tokenName) / 1000) * scale;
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
  const effectiveScale = reducedMotion ? 0 : scale;
  const layoutDuration = scaledSeconds("--chat-tasks-motion-layout", scale, reducedMotion);
  const rowEnterDuration = scaledSeconds("--chat-tasks-motion-row-enter", scale, reducedMotion);
  const accordionOpenDuration = scaledSeconds("--chat-tasks-motion-accordion-open", scale, reducedMotion);
  const countDuration = scaledSeconds("--chat-tasks-motion-count", scale, reducedMotion);
  const statusDuration = scaledSeconds("--chat-tasks-motion-status", scale, reducedMotion);

  const layoutBounce = motionNumber("--chat-tasks-motion-layout-bounce") || 0.22;
  const rowEnterBounce = motionNumber("--chat-tasks-motion-row-enter-bounce") || 0.24;
  const accordionBounce = motionNumber("--chat-tasks-motion-accordion-bounce") || 0.14;
  const countBounce = motionNumber("--chat-tasks-motion-count-bounce") || 0.3;

  return {
    layoutSpring: visualSpring(layoutDuration, layoutBounce, reducedMotion),
    rowEnterSpring: visualSpring(rowEnterDuration, rowEnterBounce, reducedMotion),
    accordionOpenSpring: visualSpring(accordionOpenDuration, accordionBounce, reducedMotion),
    countSpring: visualSpring(countDuration, countBounce, reducedMotion),
    statusSpring: visualSpring(statusDuration, 0.34, reducedMotion),
    layoutDuration,
    rowEnterDuration,
    rowExitDuration: scaledSeconds("--chat-tasks-motion-row-exit", scale, reducedMotion),
    accordionOpenDuration,
    accordionCloseDuration: scaledSeconds("--chat-tasks-motion-accordion-close", scale, reducedMotion),
    staggerSeconds: scaledSeconds("--chat-tasks-motion-stagger", scale, reducedMotion),
    countDuration,
    statusDuration,
    washMs: Math.round(motionMilliseconds("--chat-tasks-motion-wash") * effectiveScale),
    burstMs: Math.round(motionMilliseconds("--chat-tasks-motion-burst") * effectiveScale),
    groupPulseMs: Math.round(motionMilliseconds("--chat-tasks-motion-group-pulse") * effectiveScale),
    rowTravel: reducedMotion ? 0 : motionNumber("--chat-tasks-motion-row-travel"),
    countTravel: reducedMotion ? 0 : motionNumber("--chat-tasks-motion-count-travel"),
    easeOutExpo: motionEase("--motion-ease-out-expo"),
    easeStandard: motionEase("--motion-ease-standard"),
  };
}

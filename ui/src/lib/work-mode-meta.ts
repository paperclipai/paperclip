import { brandChipBadge } from "./status-colors";
import { uiStyle } from "./ui-refresh";
import type { IssueWorkMode } from "@paperclipai/shared";
import { ClipboardList, FlaskConical, Hammer, MessageCircleQuestion, type LucideIcon } from "lucide-react";

export type WorkModeTone = "neutral" | "ask" | "planning" | "skill_test";

export interface WorkModeMeta {
  value: IssueWorkMode;
  label: string;
  description: string;
  icon: LucideIcon;
  tone: WorkModeTone;
  classes: {
    chip: string;
    container: string;
    menuItem: string;
    badge: string;
  };
}

const STANDARD_CLASSES = {
  chip: "border-border bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground",
  container: "",
  menuItem: "text-foreground",
  badge: "",
};

const ASK_CLASSES = {
  chip: uiStyle("border-sky-500/60 bg-sky-500/15 text-sky-800 hover:bg-sky-500/25 dark:border-sky-500/50 dark:bg-sky-500/15 dark:text-sky-200 dark:hover:bg-sky-500/25", brandChipBadge.blue),
  container: "border-sky-500/60 bg-sky-50/60 supports-[backdrop-filter]:bg-sky-50/40 dark:border-sky-500/50 dark:bg-sky-500/[0.07] dark:supports-[backdrop-filter]:bg-sky-500/[0.07]",
  menuItem: "text-sky-700 dark:text-sky-300",
  badge: uiStyle("border-sky-500/40 bg-sky-50 text-sky-700 dark:border-sky-500/40 dark:bg-sky-500/10 dark:text-sky-200", brandChipBadge.blue),
};

const PLANNING_CLASSES = {
  chip: uiStyle("border-amber-500/60 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:border-amber-500/50 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25", brandChipBadge.amber),
  container: "border-amber-500/60 bg-amber-50/60 supports-[backdrop-filter]:bg-amber-50/40 dark:border-amber-500/50 dark:bg-amber-500/[0.07] dark:supports-[backdrop-filter]:bg-amber-500/[0.07]",
  menuItem: "text-amber-700 dark:text-amber-300",
  badge: uiStyle("border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300", brandChipBadge.amber),
};

const SKILL_TEST_CLASSES = {
  chip: uiStyle("border-violet-500/60 bg-violet-500/15 text-violet-800 hover:bg-violet-500/25 dark:border-violet-500/50 dark:bg-violet-500/15 dark:text-violet-200 dark:hover:bg-violet-500/25", brandChipBadge.violet),
  container: "border-violet-500/60 bg-violet-50/60 supports-[backdrop-filter]:bg-violet-50/40 dark:border-violet-500/50 dark:bg-violet-500/[0.07] dark:supports-[backdrop-filter]:bg-violet-500/[0.07]",
  menuItem: "text-violet-700 dark:text-violet-300",
  badge: uiStyle("border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300", brandChipBadge.violet),
};

const SKILL_TEST_META: WorkModeMeta = {
  value: "skill_test",
  label: "Skill test",
  description: "Isolated skill test run",
  icon: FlaskConical,
  tone: "skill_test",
  classes: SKILL_TEST_CLASSES,
};

export function isIssueWorkMode(value: unknown): value is IssueWorkMode {
  return value === "standard" || value === "ask" || value === "planning";
}

export function workModeMetaList(): WorkModeMeta[] {
  return [
    {
      value: "standard",
      label: "Auto mode",
      description: "Act directly",
      icon: Hammer,
      tone: "neutral",
      classes: STANDARD_CLASSES,
    },
    {
      value: "planning",
      label: "Plan mode",
      description: "Plan before acting",
      icon: ClipboardList,
      tone: "planning",
      classes: PLANNING_CLASSES,
    },
    {
      value: "ask",
      label: "Ask mode",
      description: "Answer without changes",
      icon: MessageCircleQuestion,
      tone: "ask",
      classes: ASK_CLASSES,
    },
  ];
}

export function workModeMetaFor(mode: IssueWorkMode): WorkModeMeta {
  if (mode === "skill_test") return SKILL_TEST_META;
  const modes = workModeMetaList();
  return modes.find((meta) => meta.value === mode) ?? modes[0]!;
}

export function nextWorkMode(mode: IssueWorkMode): IssueWorkMode {
  const modes = workModeMetaList();
  const index = modes.findIndex((meta) => meta.value === mode);
  return modes[(index + 1) % modes.length]?.value ?? "standard";
}

export function titleForPendingWorkMode(mode: IssueWorkMode): string {
  if (mode === "ask") {
    return "Ask mode for this submission. Click to change. The responsible will answer in this thread; no implementation work.";
  }
  if (mode === "planning") {
    return "Plan mode is on for this submission. Click to change.";
  }
  return "Auto mode for this submission. Click to change.";
}

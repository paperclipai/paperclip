export type LoopCategory =
  | "approval_proxy"
  | "agent_delegation"
  | "media_review"
  | "missing_input"
  | "external_handoff"
  | "decision_fork"
  | "batch_sweep";

export type ExecutiveTier = "unblocker" | "leverage" | "delegation" | "sweep";

export interface SweepSubItem {
  id: string;
  title: string;
  href: string;
  ageLabel: string;
  actionLabel: "Re-arm monitor" | "Close shipped" | "Archive stale";
  defaultChecked: boolean;
}

export interface DecisionOption {
  id: string;
  label: string;
  detail: string;
  recommended?: boolean;
}

export interface OpenLoopItem {
  id: string;
  category: LoopCategory;
  toolName: string;
  tier: ExecutiveTier;
  title: string;
  href: string;
  ownerName: string;
  summary: string;
  stakesNote?: string;
  recommendation: string;
  primaryActionLabel: string;
  secondaryActionLabel?: string;
  guardrailNote?: string;
  externalUrl?: string;
  externalLabel?: string;
  mediaPreview?: {
    durationLabel: string;
    beatsLabel: string;
    caveat: string;
    frames: Array<{ label: string; time: string }>;
  };
  inputOptions?: Array<{ id: string; label: string; hint: string }>;
  allowFileDrop?: boolean;
  decisionOptions?: DecisionOption[];
  sweepItems?: SweepSubItem[];
  quickQuestions: string[];
}

export interface LoopResolution {
  status: "resolved" | "asked" | "snoozed";
  summary: string;
  timestamp: string;
}

export interface LoopDraft {
  selectedInput?: string;
  attachedFile?: string | null;
  selectedFork?: string;
  checkedSweepIds?: Record<string, boolean>;
  editingNotesOpen?: boolean;
  editNotes?: string;
  askOpen?: boolean;
  askDraft?: string;
  askedQuestions?: string[];
  activeFrameIdx?: number;
}

export const CATEGORY_META: Record<
  LoopCategory,
  {
    label: string;
    toolName: string;
    doorType: "One-way door" | "Two-way door" | "Unblock" | "Hygiene";
    cssVar: string;
    shortDescription: string;
  }
> = {
  approval_proxy: {
    label: "Approval gate",
    toolName: "present_approval_proxy",
    doorType: "One-way door",
    cssVar: "--status-task-blocked",
    shortDescription:
      "Proxies a pending security or repair confirmation from another task with explicit scope guardrails.",
  },
  agent_delegation: {
    label: "1-tap delegation",
    toolName: "propose_agent_action",
    doorType: "Two-way door",
    cssVar: "--status-task-in_progress",
    shortDescription:
      "Replaces ambiguous \"reply go\" prose with a bound, executable default action Mayer runs on tap.",
  },
  media_review: {
    label: "Media taste review",
    toolName: "present_media_review",
    doorType: "One-way door",
    cssVar: "--status-task-in_review",
    shortDescription:
      "Embeds video or visual rough cuts with caveats and inline beat-level edit notes.",
  },
  missing_input: {
    label: "Missing input",
    toolName: "request_inline_input",
    doorType: "Unblock",
    cssVar: "--status-task-todo",
    shortDescription:
      "Unblocks a stalled agent directly in chat via quick-pick choices or an inline file dropzone.",
  },
  external_handoff: {
    label: "External operator step",
    toolName: "present_external_handoff",
    doorType: "Unblock",
    cssVar: "--status-task-todo",
    shortDescription:
      "Pairs a deep link to an external admin console with one-tap verification or deferral.",
  },
  decision_fork: {
    label: "Direction fork",
    toolName: "present_decision_fork",
    doorType: "One-way door",
    cssVar: "--status-task-in_review",
    shortDescription:
      "Turns strategic next-wave choices into explicit options with the agent's recommended path highlighted.",
  },
  batch_sweep: {
    label: "Batch hygiene sweep",
    toolName: "present_batch_sweep",
    doorType: "Hygiene",
    cssVar: "--status-task-cancelled",
    shortDescription:
      "Replaces all-or-nothing \"reply sweep\" with a pre-checked selective checklist.",
  },
};

export const TIER_META: Record<
  ExecutiveTier,
  { label: string; dotVar: string }
> = {
  unblocker: { label: "Unblockers & security", dotVar: "--status-task-blocked" },
  leverage: { label: "Only-you decisions", dotVar: "--status-task-in_review" },
  delegation: { label: "Fast delegations", dotVar: "--status-task-in_progress" },
  sweep: { label: "Quick-kill sweep", dotVar: "--status-task-cancelled" },
};

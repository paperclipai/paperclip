import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import type { IssueDisplayStatus } from "@paperclipai/shared";

/**
 * Canonical status & priority color definitions.
 *
 * Every component that renders a status indicator (StatusIcon, StatusBadge,
 * agent status dots, etc.) should import from here so colors stay consistent.
 */

// ---------------------------------------------------------------------------
// Issue status colors
// ---------------------------------------------------------------------------

// PAP-75 brand mapping ("blue = liveness"): todo → amber (queued), in_progress
// → blue (live). See `issueStatusColor` below for the canonical chip palette.
//
// The brand mapping is the default status palette. Chat-specific gating stays
// isolated to the Conference Room route/nav/API and does not control task
// status presentation.

export const progressSegmentClasses: Record<IssueDisplayStatus, string> = uiRefresh ? {
  backlog: "bg-(--status-task-backlog)/40",
  todo: "bg-(--status-task-todo)",
  in_progress: "bg-(--status-task-in_progress)",
  monitoring: "bg-(--status-task-monitoring)",
  in_review: "bg-(--status-task-in_review)",
  done: "bg-(--status-task-done)",
  blocked: "bg-(--status-task-blocked)",
  cancelled: "bg-(--status-task-cancelled)/60",
} : {
  backlog: "bg-muted-foreground/40",
  todo: "bg-blue-500",
  in_progress: "bg-yellow-500",
  monitoring: "bg-(--status-task-monitoring)",
  in_review: "bg-violet-500",
  done: "bg-green-500",
  blocked: "bg-red-500",
  cancelled: "bg-neutral-400",
};

/** StatusIcon circle: text + border classes */
export const issueStatusIcon: Record<string, string> = {
  backlog: "text-muted-foreground border-muted-foreground",
  todo: uiStyle("text-amber-600 border-amber-600 dark:text-amber-400 dark:border-amber-400", "text-(--status-task-icon-todo) border-current"),
  in_progress: uiStyle("text-blue-600 border-blue-600 dark:text-blue-400 dark:border-blue-400", "text-(--status-task-icon-in_progress) border-current"),
  in_review: uiStyle("text-violet-600 border-violet-600 dark:text-violet-400 dark:border-violet-400", "text-(--status-task-icon-in_review) border-current"),
  done: uiStyle("text-green-600 border-green-600 dark:text-green-400 dark:border-green-400", "text-(--status-task-icon-done) border-current"),
  cancelled: uiStyle("text-neutral-500 border-neutral-500", "text-muted-foreground border-muted-foreground"),
  blocked: uiStyle("text-red-600 border-red-600 dark:text-red-400 dark:border-red-400", "text-(--status-task-icon-blocked) border-current"),
};

export const issueStatusIconDefault = "text-muted-foreground border-muted-foreground";

/** Text-only color for issue statuses (dropdowns, labels) */
export const issueStatusText: Record<string, string> = {
  backlog: "text-muted-foreground",
  todo: uiStyle("text-amber-600 dark:text-amber-400", "text-(--status-task-label-todo)"),
  in_progress: uiStyle("text-blue-600 dark:text-blue-400", "text-(--status-task-label-in_progress)"),
  in_review: uiStyle("text-violet-600 dark:text-violet-400", "text-(--status-task-label-in_review)"),
  done: uiStyle("text-green-600 dark:text-green-400", "text-(--status-task-label-done)"),
  cancelled: uiStyle("text-neutral-500", "text-muted-foreground"),
  blocked: uiStyle("text-red-600 dark:text-red-400", "text-(--status-task-label-blocked)"),
};

export const issueStatusTextDefault = "text-muted-foreground";


export type BrandChipColor = "gray" | "blue" | "amber" | "green" | "violet" | "red";

export const brandChipBadge: Record<BrandChipColor, string> = {
  gray: uiStyle("bg-[#F5F3F0] text-[#52585D] border-[#A8AEB2] dark:bg-[#6e696024] dark:text-[#9A958A] dark:border-[#9e958a73]", "chip-tone"),
  blue: uiStyle("bg-[#DBEAFE] text-[#1D4ED8] border-[#2563EB] dark:bg-[#2563eb2e] dark:text-[#2563EB] dark:border-[#2563eb73]", "chip-tone chip-blue"),
  amber: uiStyle("bg-[#FEF3C7] text-[#B45309] border-[#F59E0B] dark:bg-[#f59e0b24] dark:text-[#F59E0B] dark:border-[#f59e0b73]", "chip-tone chip-amber"),
  green: uiStyle("bg-[#DCFCE7] text-[#188A3C] border-[#22C55E] dark:bg-[#22c55e1f] dark:text-[#22C55E] dark:border-[#22c55e73]", "chip-tone chip-green"),
  violet: uiStyle("bg-[#EDE9FE] text-[#5B21B6] border-[#7C3AED] dark:bg-[#7c3aed2e] dark:text-[#7C3AED] dark:border-[#7c3aed73]", "chip-tone chip-violet"),
  red: uiStyle("bg-[#FEE2E2] text-[#991B1B] border-[#DC2626] dark:bg-[#dc26262e] dark:text-[#DC2626] dark:border-[#dc262673]", "chip-tone chip-red"),
};

// ---------------------------------------------------------------------------
// Badge colors — used by StatusBadge for all entity types
// ---------------------------------------------------------------------------

export const statusBadge: Record<string, string> = {
  // Agent statuses
  // Gallery feedback r3: agent chips route through the brand chip families
  // (bordered .task-chip recipes) instead of ad-hoc tints. NOTE: `active` has
  // no canonical agent status — user-ruled mapping to the brand GREEN family;
  // `idle` is the gray family (was a yellow/amber tint); `error` rides the
  // shared run-status red entry below.
  active: `border ${brandChipBadge.green}`,
  running: `border ${brandChipBadge.blue}`, // r1 made this blue; r3 routes through brandChipBadge.blue.
  scheduled_retry: uiStyle("bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300", brandChipBadge.blue),
  paused: `border ${brandChipBadge.amber}`,
  idle: `border ${brandChipBadge.gray}`,
  archived: "bg-muted text-muted-foreground",

  // Goal statuses
  planned: "bg-muted text-muted-foreground",
  achieved: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),
  completed: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),

  // Run statuses
  failed: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  timed_out: uiStyle("bg-orange-100 text-orange-700 dark:bg-orange-900/50 dark:text-orange-300", brandChipBadge.amber),
  succeeded: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),
  ok: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),
  warning: uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  error: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  info: uiStyle("bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300", brandChipBadge.blue),
  terminated: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  pending: uiStyle("bg-yellow-100 text-yellow-700 dark:bg-yellow-900/50 dark:text-yellow-300", brandChipBadge.amber),
  // Skill Studio test-run "queued" aligns with pending (yellow). PAP-12962 D6.
  queued: uiStyle("bg-yellow-100 text-yellow-700 dark:bg-yellow-900/50 dark:text-yellow-300", brandChipBadge.amber),

  // Approval statuses
  pending_approval: uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  revision_requested: uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  approved: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),
  rejected: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),

  // Case statuses (PAP-12968 E3) — `draft` is the neutral pre-work state,
  // rendered as a muted gray alias of `backlog`/`planned`. The other case
  // statuses (in_progress/in_review/approved/done/cancelled) already map above.
  draft: "bg-muted text-muted-foreground",

  // Issue statuses — consistent hues with issueStatusIcon above (PAP-75 brand
  // mapping: todo → amber, in_progress → blue "liveness").
  backlog: "bg-muted text-muted-foreground",
  todo: uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  in_progress: uiStyle("bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300", brandChipBadge.blue),
  in_review: uiStyle("bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300", brandChipBadge.violet),
  blocked: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  done: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),
  cancelled: "bg-muted text-muted-foreground",

  // Tool access — policy decisions, catalog, and runtime health (Tools & Access, PAP-10389)
  allowed: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),
  denied: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  block: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  "require-approval": uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  redacted: uiStyle("bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300", brandChipBadge.violet),
  "rate-limit": uiStyle("bg-orange-100 text-orange-700 dark:bg-orange-900/50 dark:text-orange-300", brandChipBadge.amber),
  deferred: uiStyle("bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300", brandChipBadge.blue),
  hidden: "bg-muted text-muted-foreground",
  quarantined: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  "runtime-error": uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  healthy: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),
  degraded: uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  unchecked: "bg-muted text-muted-foreground",
};

export const statusBadgeDefault = "bg-muted text-muted-foreground";

// ---------------------------------------------------------------------------
// Agent status — brand state system (PAP-75)
// ---------------------------------------------------------------------------

export type AgentBadgeColor = "gray" | "blue" | "amber" | "red";

/** Agent status → brand colour name. `active` aliases idle (never assigned). */
export const agentStatusColor: Record<string, AgentBadgeColor> = {
  idle: "gray",
  active: "gray",
  running: "blue",
  paused: "amber",
  error: "red",
};

export const agentStatusColorDefault: AgentBadgeColor = "gray";


/** Heartbeat-capsule fill (solid) per colour name. gray darkens in dark mode. */
export const agentStatusCapsule: Record<AgentBadgeColor, string> = {
  gray: uiStyle("bg-[#A8AEB2] dark:bg-[#6E6960]", "bg-(--status-agent-idle)"),
  blue: uiStyle("bg-[#2563EB]", "bg-(--status-agent-running)"),
  amber: uiStyle("bg-[#F59E0B]", "bg-(--status-agent-paused)"),
  red: uiStyle("bg-[#DC2626]", "bg-(--status-agent-error)"),
};

/** Per-status capsule motion (running pulses, error blinks). Honors reduced-motion. */
export const agentStatusMotion: Record<string, string> = {
  running: "hb-pulse",
  error: "hb-blink",
};


export const runningLabelText = uiStyle("text-[#1D4ED8] dark:text-[#2563EB]", "text-info");
export const liveBlueBadge = uiStyle("bg-blue-500/10 border-blue-500/30 text-blue-600 dark:text-blue-400", brandChipBadge.blue);

export type BannerTone = "info" | "warning" | "danger";

export const brandBanner: Record<BannerTone, string> = uiRefresh ? {
  info: "bg-info-surface text-info border-info/25",
  warning: "bg-warning-surface text-warning border-warning/25",
  danger: "bg-danger-surface text-destructive border-destructive/25",
} : {
  info: "border-[#2563EB]/40 bg-[#DBEAFE]/50 text-[#1D4ED8] dark:border-[#2563eb59] dark:bg-[#2563eb14] dark:text-[#93C5FD]",
  warning: "border-[#F59E0B]/50 bg-[#FEF3C7]/60 text-[#B45309] dark:border-[#f59e0b59] dark:bg-[#f59e0b12] dark:text-[#F59E0B]",
  // PAP-14031: aligned to the proven `failed`/`error` chip recipe (bg-red-100 /
  // text-red-700 pair) so title + body both clear WCAG AA 4.5:1 in light and
  // dark on either `--background` or `--card`. The prior `text-destructive` on
  // `bg-destructive/10` measured ~3.7–4.3:1 — under AA for normal text. Border
  // keeps the destructive hue for continuity with other danger surfaces.
  danger: "border-destructive/40 bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300",
};

export const issueStatusColor: Record<string, BrandChipColor> = {
  backlog: "gray",
  todo: "amber",
  in_progress: "blue",
  ...(uiRefresh && { monitoring: "blue", in_queue: "blue" } as const),
  in_review: "violet",
  done: "green",
  blocked: "red",
  cancelled: "gray",
};

export const issueStatusColorDefault: BrandChipColor = "gray";

// ---------------------------------------------------------------------------
// Status → base-hue CSS variable
//
// Each status chip / icon sets a local `--sc` to the matching var below, and
// the `.status-chip` / `.status-fill` helpers (index.css) derive the rendered
// fill/text/border from it for both light and dark. Agent and task keep
// independent vars so each can be tuned without touching the other, even where
// their defaults coincide.
// ---------------------------------------------------------------------------

/** Agent status → base-hue CSS var. `active` aliases idle (never assigned). */
export const agentStatusVar: Record<string, string> = {
  idle: "--status-agent-idle",
  active: "--status-agent-idle",
  running: "--status-agent-running",
  paused: "--status-agent-paused",
  error: "--status-agent-error",
};
export const agentStatusVarDefault = "--status-agent-idle";

/** Task/issue status → base-hue CSS var (drives both the chip and the icon). */
export const taskStatusVar: Record<string, string> = {
  idle: "--status-task-backlog",
  backlog: "--status-task-backlog",
  todo: "--status-task-todo",
  in_progress: "--status-task-in_progress",
  monitoring: "--status-task-monitoring",
  in_review: "--status-task-in_review",
  done: "--status-task-done",
  blocked: "--status-task-blocked",
  cancelled: "--status-task-cancelled",
  // Covered-blocked: the blocked shape on the in-progress blue (mirrors the icon var).
  in_queue: "--status-task-in_progress",
};
export const taskStatusVarDefault = "--status-task-backlog";

/**
 * Task/issue status → AA-tuned ICON-hue CSS var (PAP-238). Drives the standalone
 * {@link StatusGlyph} colour. Separate from {@link taskStatusVar} (the chip base
 * hue) because a bare glyph next to text needs a stronger hue to clear WCAG 3:1;
 * see the `--status-task-icon-*` block in `index.css`. `in_queue` is the blocked
 * shape recoloured blue, so it maps to its own var.
 */
export const taskStatusIconVar: Record<string, string> = {
  idle: "--status-task-icon-backlog",
  backlog: "--status-task-icon-backlog",
  todo: "--status-task-icon-todo",
  in_progress: "--status-task-icon-in_progress",
  monitoring: "--status-task-icon-monitoring",
  in_review: "--status-task-icon-in_review",
  done: "--status-task-icon-done",
  blocked: "--status-task-icon-blocked",
  cancelled: "--status-task-icon-cancelled",
  in_queue: "--status-task-icon-in_queue",
};
export const taskStatusIconVarDefault = "--status-task-icon-backlog";

// ---------------------------------------------------------------------------
// Agent status dot — solid background for small indicator dots
// ---------------------------------------------------------------------------

export const agentStatusDot: Record<string, string> = {
  running: uiStyle("bg-blue-400 animate-pulse", "bg-(--status-agent-running) motion-safe:animate-pulse"),
  active: uiStyle("bg-green-400", "bg-success"),
  paused: uiStyle("bg-yellow-400", "bg-(--status-agent-paused)"),
  idle: uiStyle("bg-yellow-400", "bg-(--status-agent-idle)"),
  pending_approval: uiStyle("bg-amber-400", "bg-warning"),
  error: uiStyle("bg-red-400", "bg-(--status-agent-error)"),
  archived: uiStyle("bg-neutral-400", "bg-muted-foreground"),
};

export const agentStatusDotDefault = uiStyle("bg-neutral-400", "bg-muted-foreground");

export const priorityColor: Record<string, string> = {
  critical: uiStyle("text-red-600 dark:text-red-400", "text-destructive"),
  high: uiStyle("text-orange-600 dark:text-orange-400", "text-(--priority-high)"),
  medium: uiStyle("text-yellow-600 dark:text-yellow-400", "text-warning"),
  low: uiStyle("text-blue-600 dark:text-blue-400", "text-muted-foreground"),
};

export const priorityColorDefault = uiStyle("text-yellow-600 dark:text-yellow-400", priorityColor.medium!);

// ---------------------------------------------------------------------------
// External object status — colors & severity ranking
// ---------------------------------------------------------------------------
//
// Categories come from `EXTERNAL_OBJECT_STATUS_CATEGORIES` in @paperclipai/shared.
// The map keys here intentionally mirror the union — keep them in sync.
//
// Tone reuse rationale (see UX spec §1):
//   unknown   → backlog hue (muted, dashed circle)
//   open      → todo / blue
//   running   → status blue (gallery r2; was cyan), animated when motion is allowed
//   succeeded → done / green
//   failed    → red
//   blocked   → red
//   closed    → muted neutral
//   archived  → muted neutral
//   auth_required → amber + dashed
//   unreachable   → red + dashed

export const externalObjectStatusIcon: Record<string, string> = {
  unknown: "text-muted-foreground border-muted-foreground",
  open: uiStyle("text-blue-600 border-blue-600 dark:text-blue-400 dark:border-blue-400", "text-info border-info"),
  waiting: uiStyle("text-amber-600 border-amber-600 dark:text-amber-400 dark:border-amber-400", "text-warning border-warning"),
  running: uiStyle("text-blue-600 border-blue-600 dark:text-blue-400 dark:border-blue-400", "text-info border-info"), // Gallery feedback r2: running = status blue (pulse animation still distinguishes it from static blue `open`).
  succeeded: uiStyle("text-green-600 border-green-600 dark:text-green-400 dark:border-green-400", "text-success border-success"),
  merged: uiStyle("text-violet-600 border-violet-600 dark:text-violet-400 dark:border-violet-400", "text-review border-review"),
  failed: uiStyle("text-red-600 border-red-600 dark:text-red-400 dark:border-red-400", "text-destructive border-destructive"),
  blocked: uiStyle("text-red-600 border-red-600 dark:text-red-400 dark:border-red-400", "text-destructive border-destructive"),
  closed: uiStyle("text-neutral-500 border-neutral-500", "text-muted-foreground border-muted-foreground"),
  archived: uiStyle("text-neutral-500 border-neutral-500", "text-muted-foreground border-muted-foreground"),
  auth_required: uiStyle("text-amber-600 border-amber-600 dark:text-amber-400 dark:border-amber-400", "text-warning border-warning"),
  rate_limited: uiStyle("text-amber-600 border-amber-600 dark:text-amber-400 dark:border-amber-400", "text-warning border-warning"),
  unreachable: uiStyle("text-red-600 border-red-600 dark:text-red-400 dark:border-red-400", "text-destructive border-destructive"),
};

export const externalObjectStatusIconDefault = "text-muted-foreground border-muted-foreground";

export const externalObjectStatusBadge: Record<string, string> = {
  unknown: "bg-muted text-muted-foreground",
  open: uiStyle("bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300", brandChipBadge.blue),
  waiting: uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  running: uiStyle("bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300", brandChipBadge.blue), // Gallery feedback r2: running = status blue (now shares tint with `open`; liveness animation differentiates).
  succeeded: uiStyle("bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300", brandChipBadge.green),
  failed: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  blocked: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
  closed: "bg-muted text-muted-foreground",
  archived: "bg-muted text-muted-foreground",
  auth_required: uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  rate_limited: uiStyle("bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300", brandChipBadge.amber),
  unreachable: uiStyle("bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300", brandChipBadge.red),
};

export const externalObjectStatusBadgeDefault = "bg-muted text-muted-foreground";

/**
 * Liveness overlay applied on top of the base status tone. We deliberately
 * encode it as utility classes (not a tone change) so callers can append the
 * overlay to any pill, icon, or marker without redefining colors.
 *
 * The dashed border + reduced opacity guarantees a non-color differentiator
 * for stale / auth_required / unreachable per WCAG 1.4.1.
 */
export const externalObjectLivenessOverlay: Record<string, string> = {
  unknown: "",
  fresh: "",
  stale: "opacity-70 [border-style:dashed]",
  auth_required: "[border-style:dashed]",
  rate_limited: "[border-style:dashed]",
  unreachable: "[border-style:dashed]",
};

/**
 * Severity ranking used by sidebar/list rollups. Higher number = more
 * attention-worthy. Anything ≤ `muted` should be hidden when summarising.
 */
export const externalObjectStatusToneSeverity: Record<string, number> = {
  muted: 0,
  neutral: 1,
  success: 2,
  info: 3,
  warning: 4,
  danger: 5,
};

export const externalObjectStatusToneSeverityDefault = 0;

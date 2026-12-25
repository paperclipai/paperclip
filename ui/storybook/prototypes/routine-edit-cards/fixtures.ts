import type { RoutineEditDiffCardData, RoutineEditNoticeData } from "./RoutineEditDiffCard";

export const CODIE_BEFORE_INSTRUCTIONS = [
  "# Hourly pull request follow-up",
  "",
  "Check open pull requests on `paperclipai/paperclip` every hour and drive eligible PRs to green.",
  "",
  "## Eligibility",
  "- Handle open PRs created by the team or linked to active Paperclip tasks.",
  "- Skip draft PRs unless the owner explicitly requested CI help.",
  "",
  "## Merge gate",
  "- Required CI checks and reviews must pass on the current head commit.",
  "- Greptile score must meet the merge bar.",
  "- Clear any holds or required human approvals before merging.",
  "",
  "## Reporting",
  "- Post a short status summary with merged, open, and blocked counts.",
].join("\n");

export const CODIE_AFTER_INSTRUCTIONS = [
  "# Hourly pull request follow-up",
  "",
  "Check open pull requests on `paperclipai/paperclip` every hour and drive eligible PRs to green.",
  "",
  "## Eligibility",
  "- Handle ONLY PRs that GitHub lists as authored by `cryppadotta` and that trace to your Paperclip work.",
  "- Apply that author rule across backlog items, handoffs, CI fixes, reviews, merges, and closeout.",
  "- Skip PRs with a different or unverified author.",
  "- Skip draft PRs unless the owner explicitly requested CI help.",
  "",
  "## Merge gate",
  "- Required CI checks and reviews must pass on the current head commit.",
  "- Greptile score must meet the merge bar.",
  "- Clear any holds or required human approvals before merging.",
  "",
  "## Reporting",
  "- Post a short status summary with merged, open, and blocked counts.",
].join("\n");

export const CODIE_INSTRUCTIONS_EDIT: RoutineEditDiffCardData = {
  id: "routine-edit-codie-rev20",
  kind: "updated",
  routineId: "rtn-hourly-pr-followup",
  routineTitle: "Hourly pull request follow-up",
  routineHref: "/PAP/routines/rtn-hourly-pr-followup",
  historyHref: "/PAP/routines/rtn-hourly-pr-followup/history",
  cadenceSummary: "Every hour",
  statusLabel: "Active",
  fromRevisionNumber: 19,
  toRevisionNumber: 20,
  actorName: "Codie",
  timestamp: "6:47 AM",
  fieldChanges: [],
  beforeInstructions: CODIE_BEFORE_INSTRUCTIONS,
  afterInstructions: CODIE_AFTER_INSTRUCTIONS,
  canRestore: true,
};

export const SCHEDULE_AND_METADATA_EDIT: RoutineEditDiffCardData = {
  id: "routine-edit-schedule-rev8",
  kind: "updated",
  routineId: "rtn-weekly-triage",
  routineTitle: "Weekly customer bug triage",
  routineHref: "/PAP/routines/rtn-weekly-triage",
  historyHref: "/PAP/routines/rtn-weekly-triage/history",
  cadenceSummary: "Weekdays at 9:00 AM PT",
  statusLabel: "Active",
  fromRevisionNumber: 7,
  toRevisionNumber: 8,
  actorName: "Codie",
  timestamp: "9:14 AM",
  fieldChanges: [
    {
      key: "schedule",
      label: "Schedule",
      kind: "schedule",
      before: "Every Monday at 9:00 AM PT",
      after: "Weekdays at 9:00 AM PT",
      detail: "0 9 * * 1-5 · America/Los_Angeles",
    },
    {
      key: "status",
      label: "Status",
      kind: "status",
      before: "Paused",
      after: "Active",
    },
    {
      key: "assignee",
      label: "Assignee",
      kind: "assignee",
      before: "Triage Bot",
      after: "Codie",
    },
    {
      key: "secrets",
      label: "Secrets",
      kind: "secrets",
      after: "+1 binding (GITHUB_TRIAGE_TOKEN)",
      mono: true,
    },
  ],
  beforeInstructions: [
    "Review newly filed bug reports from the last 7 days.",
    "Assign P0/P1 issues to the on-call engineer.",
  ].join("\n"),
  afterInstructions: [
    "Review newly filed bug reports from the last 24 hours.",
    "Group duplicates and link related Sentry traces.",
    "Assign P0/P1 issues to the on-call engineer and notify #triage.",
  ].join("\n"),
  canRestore: true,
  restoreWarnings: [
    "Routine secret bindings will revert: 1 binding removed (GITHUB_TRIAGE_TOKEN).",
  ],
};

export const COALESCED_MULTI_EDIT: RoutineEditDiffCardData = {
  id: "routine-edit-coalesced-rev21",
  kind: "updated",
  routineId: "rtn-hourly-pr-followup",
  routineTitle: "Hourly pull request follow-up",
  routineHref: "/PAP/routines/rtn-hourly-pr-followup",
  historyHref: "/PAP/routines/rtn-hourly-pr-followup/history",
  cadenceSummary: "Every 30 minutes",
  statusLabel: "Active",
  fromRevisionNumber: 18,
  toRevisionNumber: 21,
  editCount: 3,
  actorName: "Codie",
  timestamp: "10:05 AM",
  fieldChanges: [
    {
      key: "schedule",
      label: "Schedule",
      kind: "schedule",
      before: "Every hour",
      after: "Every 30 minutes",
      detail: "*/30 * * * *",
    },
    {
      key: "triggers",
      label: "Triggers",
      kind: "triggers",
      after: "+1 event trigger (record.updated on engineering/prs)",
    },
  ],
  beforeInstructions: CODIE_BEFORE_INSTRUCTIONS,
  afterInstructions: CODIE_AFTER_INSTRUCTIONS,
  canRestore: true,
};

export const RESTORED_REVISION_EDIT: RoutineEditDiffCardData = {
  id: "routine-edit-restored-rev22",
  kind: "restored",
  routineId: "rtn-hourly-pr-followup",
  routineTitle: "Hourly pull request follow-up",
  routineHref: "/PAP/routines/rtn-hourly-pr-followup",
  historyHref: "/PAP/routines/rtn-hourly-pr-followup/history",
  cadenceSummary: "Every hour",
  statusLabel: "Active",
  fromRevisionNumber: 20,
  toRevisionNumber: 21,
  restoredFromRevisionNumber: 19,
  actorName: "Codie",
  timestamp: "7:02 AM",
  fieldChanges: [],
  beforeInstructions: CODIE_AFTER_INSTRUCTIONS,
  afterInstructions: CODIE_BEFORE_INSTRUCTIONS,
  canRestore: true,
};

export const SUPERSEDED_EDIT: RoutineEditDiffCardData = {
  ...CODIE_INSTRUCTIONS_EDIT,
  id: "routine-edit-superseded-rev20",
  supersededByRevisionNumber: 23,
  canRestore: false,
};

export const CREATED_ROUTINE_CARD: RoutineEditDiffCardData = {
  id: "routine-created-rev1",
  kind: "created",
  routineId: "rtn-nightly-docs",
  routineTitle: "Nightly docs drift audit",
  routineHref: "/PAP/routines/rtn-nightly-docs",
  historyHref: "/PAP/routines/rtn-nightly-docs/history",
  cadenceSummary: "Daily at 2:00 AM UTC",
  statusLabel: "Active",
  fromRevisionNumber: null,
  toRevisionNumber: 1,
  actorName: "Codie",
  timestamp: "11:30 PM",
  fieldChanges: [
    {
      key: "schedule",
      label: "Schedule",
      kind: "schedule",
      after: "Daily at 2:00 AM UTC",
      detail: "0 2 * * * · UTC",
    },
    {
      key: "assignee",
      label: "Assignee",
      kind: "assignee",
      after: "Codie",
    },
    {
      key: "project",
      label: "Project",
      kind: "project",
      after: "Paperclip Core",
    },
  ],
  beforeInstructions: "",
  afterInstructions: [
    "Compare README.md and doc/DEVELOPING.md against commits merged in the last 24 hours.",
    "Open a minimal PR if any documented command, path, or flag drifted.",
  ].join("\n"),
  canRestore: false,
};

export const RESTRICTED_ROUTINE_NOTICE: RoutineEditNoticeData = {
  kind: "restricted",
  routineTitle: "Payroll reconciliation routine",
  revisionNumber: 6,
  message: "You don't have permission to view this routine's diff.",
};

export const DELETED_ROUTINE_NOTICE: RoutineEditNoticeData = {
  kind: "deleted",
  routineTitle: "Legacy staging smoke check",
  revisionNumber: 4,
  message: "This routine was deleted. Revision details are no longer available.",
};

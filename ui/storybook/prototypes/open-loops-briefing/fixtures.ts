import type { OpenLoopItem } from "./types";

export const REAL_OPEN_LOOPS: OpenLoopItem[] = [
  {
    id: "routine-secret-leak",
    category: "approval_proxy",
    toolName: "present_approval_proxy",
    tier: "unblocker",
    title: "Routine reassignment secret-leak repair",
    href: "/PAP/issues/PAP-15027",
    ownerName: "Codie",
    summary:
      "Review flagged a race condition on your routine-authorization PR where concurrent edits could expose saved environment secrets to another agent. Repair work is paused on your sign-off.",
    guardrailNote:
      "Authorizes locked-record check, regression tests & CI check only · No merge or deploy",
    recommendation: "Accept repair scope so Codie can close the security gap and clear CI.",
    primaryActionLabel: "Authorize repair",
    secondaryActionLabel: "Decline",
    quickQuestions: [
      "What files will Codie touch?",
      "Is this race reachable on production right now?",
    ],
  },
  {
    id: "discord-briefing-routine",
    category: "agent_delegation",
    toolName: "propose_agent_action",
    tier: "unblocker",
    title: "Daily Discord importance briefing routine",
    href: "/PAP/routines/995c92a9-0cdb-4644-a3c0-4e4524fe6434",
    ownerName: "Mayer",
    summary:
      "Community Manager's low-trust write policy blocks it from saving its summary comment and attachment back to Paperclip, causing every daily run to end blocked even when Slack delivery succeeds.",
    recommendation:
      "Let Mayer inspect the routine's Paperclip write step, adjust the policy, and clear stalled runs before the noon run.",
    primaryActionLabel: "Run fix with Mayer",
    secondaryActionLabel: "Pause routine",
    quickQuestions: [
      "What trust policy change is needed?",
      "Show me the last failed run error",
    ],
  },
  {
    id: "readme-intro-video",
    category: "media_review",
    toolName: "present_media_review",
    tier: "leverage",
    title: "README first-timer intro video rough cut",
    href: "/PAP/issues/PAP-14478",
    ownerName: "Winston",
    summary:
      "Two-minute Checkpoint 2 rough cut and beat contact sheet are ready for your taste call. Approving locks the cut and opens the README PR (you'll still upload the final file to GitHub).",
    recommendation: "Watch the cut and approve for PR prep, or leave beat-level edit notes.",
    primaryActionLabel: "Approve cut",
    secondaryActionLabel: "Request edits",
    mediaPreview: {
      durationLabel: "2:04",
      beatsLabel: "24 beats · README width",
      caveat: "Safari, Firefox, mobile playback & external first-timer check not yet run",
      frames: [
        { label: "01 · Hook & org chart", time: "0:00" },
        { label: "02 · Assign task to agent", time: "0:34" },
        { label: "03 · Live run & review", time: "1:08" },
        { label: "04 · Merge & CTA", time: "1:42" },
      ],
    },
    quickQuestions: [
      "What changed since Checkpoint 1?",
      "Can Winston run Safari/mobile checks first?",
    ],
  },
  {
    id: "mobile-sheet-dismissal",
    category: "missing_input",
    toolName: "request_inline_input",
    tier: "unblocker",
    title: "Mobile bottom sheet dismissal animation",
    href: "/PAP/issues/PAP-14788",
    ownerName: "Mayer",
    summary:
      "Paused waiting on the screen recording that failed to attach from your phone. Pick the affected sheet or drop the clip here and Mayer will implement the smooth dismissal fix right away.",
    recommendation: "Select the component or attach the clip to resume implementation.",
    primaryActionLabel: "Send & resume fix",
    allowFileDrop: true,
    inputOptions: [
      {
        id: "mobile-nav-sheet",
        label: "Mobile navigation drawer sheet",
        hint: "Bottom capsule overflow menu on iOS Safari",
      },
      {
        id: "task-action-sheet",
        label: "Task properties / action sheet",
        hint: "Swipe-down sheet inside a task thread",
      },
    ],
    quickQuestions: [
      "Did the mobile video-upload bug fix ship yet?",
    ],
  },
  {
    id: "staging-fleet-flags",
    category: "external_handoff",
    toolName: "present_external_handoff",
    tier: "delegation",
    title: "Enable Teams UI & Decisions prioritization on staging",
    href: "/PAP/issues/PAP-12024",
    ownerName: "Mayer",
    summary:
      "Both features are deployed to staging but hidden by operator-managed fleet settings that agents cannot edit. Flip both toggles in one visit, or pause staging verification until next release.",
    recommendation: "Open Staging Fleet Features to flip both flags, then tap Verify.",
    externalUrl: "https://admin-staging.paperclip.app/admin/fleet/features",
    externalLabel: "Open Staging Fleet Features",
    primaryActionLabel: "I flipped them — verify",
    secondaryActionLabel: "Pause until next release",
    quickQuestions: [
      "Which exact two flag keys do I toggle?",
      "Open a cloud config PR to unhide them instead",
    ],
  },
  {
    id: "security-advisory-wave",
    category: "decision_fork",
    toolName: "present_decision_fork",
    tier: "leverage",
    title: "GitHub security advisory triage — pick next wave",
    href: "/PAP/issues/PAP-14262",
    ownerName: "Antigravity",
    summary:
      "All non-actionable and already-fixed advisories are closed with polite resolution comments. Antigravity is paused waiting on which wave to tackle next.",
    recommendation: "Go straight to patching the remaining real Cloud & self-hosted vulnerabilities.",
    primaryActionLabel: "Confirm direction",
    decisionOptions: [
      {
        id: "patch-real",
        label: "Patch remaining real vulnerability clusters",
        detail: "Hold comments on awaiting-release advisories until patches ship.",
        recommended: true,
      },
      {
        id: "comment-awaiting",
        label: "Comment on awaiting-release advisories first",
        detail: "Update reporters before starting the next patch wave.",
      },
      {
        id: "pause-triage",
        label: "Pause triage & close loop for now",
        detail: "Keep remaining open advisories queued for next week.",
      },
    ],
    quickQuestions: [
      "How many real vulnerability clusters remain?",
      "Are any Cloud-critical?",
    ],
  },
  {
    id: "stale-mine-sweep",
    category: "batch_sweep",
    toolName: "present_batch_sweep",
    tier: "sweep",
    title: "Stale Mine inbox & cleared-monitor sweep",
    href: "/PAP/inbox/mine",
    ownerName: "Mayer",
    summary:
      "Customer-bug trackers lost their deployment monitors when published open, and older review cards have been drifting for 1–3 weeks. Uncheck anything you want to keep open.",
    recommendation: "Sweep checked items to re-arm live monitors and clear shipped/obsolete cards.",
    primaryActionLabel: "Sweep selected",
    sweepItems: [
      {
        id: "bug-monitors",
        title: "5 customer-bug trackers with cleared PR/deploy monitors",
        href: "/PAP/inbox/mine",
        ageLabel: "Cleared",
        actionLabel: "Re-arm monitor",
        defaultChecked: true,
      },
      {
        id: "telemetry-privacy",
        title: "Telemetry privacy review PR merge gate",
        href: "/PAP/issues/PAP-7469",
        ageLabel: "2w idle",
        actionLabel: "Close shipped",
        defaultChecked: true,
      },
      {
        id: "telegram-checkbox",
        title: "Telegram checkbox retry repair",
        href: "/PAP/issues/PAP-8851",
        ageLabel: "2w idle",
        actionLabel: "Archive stale",
        defaultChecked: true,
      },
      {
        id: "saved-instructions-qa",
        title: "Saved-instructions QA investigation",
        href: "/PAP/issues/PAP-7064",
        ageLabel: "3w idle",
        actionLabel: "Archive stale",
        defaultChecked: true,
      },
      {
        id: "elevenlabs-connector",
        title: "ElevenLabs connector browser-login test",
        href: "/PAP/issues/PAP-8684",
        ageLabel: "2w idle",
        actionLabel: "Archive stale",
        defaultChecked: false,
      },
    ],
    quickQuestions: [
      "Verify which of these already shipped to production",
    ],
  },
];

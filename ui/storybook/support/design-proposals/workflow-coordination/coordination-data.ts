import type { IssueStatus, RecordView } from "@paperclipai/shared";
import { storybookAgents, storybookProjects } from "../../../fixtures/paperclipData";

export type RequirementStrength = "required" | "expected" | "optional";
export type RequirementKind = "existence" | "state" | "quantity" | "quality" | "temporal";
export type RequirementOutcome = "unmet" | "met" | "waived" | "not_applicable";
export type ReviewPhase = "not_requested" | "pending_review" | "changes_requested" | "approved" | "stale";

export interface CoordinationAgentRef {
  id: string;
  name: string;
  role: string;
  urlKey: string;
  isPrimary?: boolean;
}

/**
 * Structured human-readable representation of a CEL rule so the UI can highlight
 * Record types, Stages/Statuses, Relations, and Columns visually without ever
 * exposing raw CEL strings.
 */
export type RuleSegment =
  | { kind: "text"; text: string }
  | { kind: "record"; label: string; path?: string }
  | { kind: "stage"; label: string; tone?: "done" | "active" | "review" | "blocked" | "neutral" }
  | { kind: "field"; label: string }
  | { kind: "relation"; label: string }
  | { kind: "emphasis"; text: string };

export interface StructuredHumanRule {
  /** What transition or state is gated, e.g. Blocks [Deliverables] entering [Published]. */
  gateLine: RuleSegment[];
  /** Bullet conditions that must hold. */
  conditionLines: RuleSegment[][];
  /** Optional snapshot invalidation line for reviews. */
  recheckLine?: RuleSegment[];
}

export interface ResponsibilityRoutineItem {
  id: string;
  title: string;
  active: boolean;
  agentId: string;
  projectLabel?: string | null;
  triggerKind: "record_event" | "review_event" | "schedule" | "webhook";
  /** Short 1-line summary for the Responsibility left rail. */
  triggerSummary: string;
  /** Structured visual segments for "When this runs" inside the Routine drawer/page. */
  whenThisRunsSegments: RuleSegment[];
  triggerDatabaseId?: string;
  triggerDatabasePath?: string;
  batchLabel?: string;
  nextOrLastRunSummary: string;
  /** Markdown instructions — `/skill-slug` tokens are automatically extracted into Skills used! */
  instructions: string;
  recentTasks: Array<{
    id: string;
    identifier: string;
    title: string;
    status: IssueStatus;
    ranAgo: string;
  }>;
}

export interface DatabaseRowPreview {
  id: string;
  recordKey: string;
  title: string;
  statusKey: string;
  statusLabel: string;
  statusGroup: "not_started" | "active" | "done" | "cancelled";
  secondaryLabel: string;
  ownerOrDateLabel: string;
  requirementsMet: number;
  requirementsTotal: number;
  /** Links to full interactive CoordinatedRecordFixture when available. */
  fullRecordId?: string;
}

export interface ConfiguredDatabaseView extends RecordView {
  /** Optional status filter applied by this saved view in the preview. */
  filterStatusKeys?: string[];
}

export interface LinkedDatabaseItem {
  id: string;
  name: string;
  singularName: string;
  path: string;
  description: string;
  activeCountLabel: string;
  sharedWith?: string;
  statusLanes: Array<{
    key: string;
    label: string;
    group: "not_started" | "active" | "done" | "cancelled";
  }>;
  /** Configured views already saved on this database, rendered 1:1 via RecordDatabaseViewTabs. */
  savedViews: ConfiguredDatabaseView[];
  autoAttachedRequirementIds: string[];
  rows: DatabaseRowPreview[];
}

export interface ReusableRequirementItem {
  id: string;
  key: string;
  title: string;
  kind: RequirementKind;
  strength: RequirementStrength;
  /** Explicit database scope — shown on its own dedicated row! */
  databaseId: string;
  databaseName: string;
  databasePath: string;
  attachmentModeLabel: string;
  ownerResponsibilityId?: string;
  ownerResponsibilityTitle?: string;
  reviewerLabel?: string;
  /** Plain 1-line summary for compact list rows. */
  humanRuleSummary: string;
  /** Rich structured visual rule tokens for popovers and the Requirement page. */
  structuredRule: StructuredHumanRule;
  /** Full Markdown guidance edited via Paperclip's MarkdownEditor. */
  guidanceMarkdown: string;
  activeRecordCount: number;
  metRecordCount: number;
}

export interface PendingHumanReviewItem {
  id: string;
  recordId: string;
  recordTitle: string;
  databasePath: string;
  requirementId: string;
  requirementTitle: string;
  kind: "signoff" | "waiver" | "stale_reapproval";
  requestedByAgentId: string;
  requestedAgo: string;
  summary: string;
  blastRadiusLabel: string;
  unblocksTaskIds: string[];
  revisionLabel?: string;
}

export interface CoordinationTaskItem {
  id: string;
  identifier: string;
  title: string;
  status: IssueStatus;
  assigneeAgentId: string;
  updatedAgo: string;
  recordTitle?: string;
  waitingReason?: string;
  blockedByReviewId?: string;
}

export interface OptionalEvaluationMetric {
  name: string;
  valueLabel: string;
  targetLabel: string;
  status: "on_track" | "at_risk" | "behind";
  updatedAgo: string;
}

export interface CompanySkillItem {
  id: string;
  slug: string;
  name: string;
  tagline: string;
}

export interface ResponsibilityCoordinationScenario {
  id: "featureLaunches" | "organicDiscovery" | "supportInbox";
  responsibilityId: string;
  areaTitle: string;
  title: string;
  active: boolean;
  accessMode: "company_open" | "restricted";
  sharedSummary: string;
  evaluation?: OptionalEvaluationMetric | null;
  standardsMarkdown: string;
  standardsCommentCount?: number;
  routines: ResponsibilityRoutineItem[];
  databases: LinkedDatabaseItem[];
  requirements: ReusableRequirementItem[];
  /** Explicitly pinned skills beyond those auto-extracted from `/skill` mentions. */
  pinnedSkillSlugs: string[];
  pendingReviews: PendingHumanReviewItem[];
  tasks: CoordinationTaskItem[];
}

export interface RecordChecklistAttachment {
  id: string;
  requirementId: string;
  title: string;
  kind: RequirementKind;
  strength: RequirementStrength;
  outcome: RequirementOutcome;
  reviewPhase?: ReviewPhase;
  databaseName: string;
  databasePath: string;
  humanCondition: string;
  structuredRule: StructuredHumanRule;
  guidanceMarkdown: string;
  progressLabel?: string;
  blocksStatusValue?: string;
  sourceResponsibility?: string;
  reviewerLabel?: string;
  watchesBody?: boolean;
  approvedRevision?: number;
  resolutionReason?: string;
  linkedTaskIdentifier?: string;
  linkedTaskTitle?: string;
  linkedTaskAgentId?: string;
  horizonLabel?: string;
}

export interface CoordinatedRecordFixture {
  id: string;
  databaseId: string;
  databaseName: string;
  databasePath: string;
  recordKey: string;
  title: string;
  status: string;
  statusOptions: Array<{
    key: string;
    label: string;
    group: "not_started" | "active" | "done" | "cancelled";
  }>;
  properties: Array<{
    key: string;
    label: string;
    kind: "text" | "date" | "select" | "relation" | "files" | "url";
    displayValue: string;
    chips?: Array<{ label: string; targetRecordId?: string; meta?: string }>;
  }>;
  bodyRevision: number;
  markdownBody: string;
  checklist: RecordChecklistAttachment[];
  linkedTasks: CoordinationTaskItem[];
}

export interface PrimaryAgentChatMessage {
  id: string;
  sentAt: string;
  targetBadge: string;
  contextHeader: string;
  userRequest: string;
  agentReply: string;
}

export const companySkillCatalog: CompanySkillItem[] = [
  {
    id: "sk-produce-demo-video",
    slug: "produce-demo-video",
    name: "produce-demo-video",
    tagline: "Capture 1080p walkthrough clips and attach MP4 assets to records",
  },
  {
    id: "sk-paperclip-records",
    slug: "paperclip-records",
    name: "paperclip-records",
    tagline: "Query, upsert, link, and attach files to company Record Databases",
  },
  {
    id: "sk-measure-ai-answer-share",
    slug: "measure-ai-answer-share",
    name: "measure-ai-answer-share",
    tagline: "Read weekly ChatGPT and Google AI answer citation share from Gauge",
  },
  {
    id: "sk-check-pr",
    slug: "check-pr",
    name: "check-pr",
    tagline: "Verify merged PR flags, tests, and user-facing behavior before announcing",
  },
  {
    id: "sk-support-refund-verify",
    slug: "verify-billing-usage",
    name: "verify-billing-usage",
    tagline: "Calculate prorated Stripe invoice usage before requesting refund approval",
  },
];

/** Extracts `/skill-slug` references matching known or slash-formatted skills in Markdown prose. */
export function extractReferencedSkillSlugs(markdown: string): string[] {
  const knownSlugs = new Set(companySkillCatalog.map((s) => s.slug));
  const matches = markdown.matchAll(/(?:^|[\s(`])\/([a-z0-9][a-z0-9-]{2,})\b/g);
  const found = new Set<string>();
  for (const match of matches) {
    const slug = match[1];
    if (!slug) continue;
    if (knownSlugs.has(slug) || !slug.includes("/")) {
      // Avoid matching file paths like `/api/checkout` by prioritizing catalog skills or hyphenated skill names
      if (knownSlugs.has(slug) || slug.includes("-")) {
        found.add(slug);
      }
    }
  }
  return Array.from(found);
}

const fallbackAgents: CoordinationAgentRef[] = [
  { id: "agent-primary", name: "Maia", role: "Primary agent · Chief of staff", urlKey: "maia", isPrimary: true },
  { id: "agent-cmo", name: "Marketing Director", role: "Campaign planning & reviews", urlKey: "marketing-director" },
  { id: "agent-writer", name: "Content Writer", role: "Blog posts & launch threads", urlKey: "content-writer" },
  { id: "agent-video", name: "Video Producer", role: "Demo capture & editing", urlKey: "video-producer" },
  { id: "agent-growth", name: "Growth Lead", role: "AEO & search experiments", urlKey: "growth-lead" },
  { id: "agent-seo-qa", name: "Editorial Fact-Checker", role: "Competitor & docs verification", urlKey: "editorial-fact-checker" },
  { id: "agent-support", name: "Support Specialist", role: "Community & billing triage", urlKey: "support-specialist" },
];

export const coordinationAgents: CoordinationAgentRef[] = fallbackAgents.map((item, index) => {
  const match = storybookAgents[index % storybookAgents.length];
  return match
    ? { ...item, urlKey: match.urlKey ?? item.urlKey }
    : item;
});

export interface CoordinationProjectOption {
  id: string;
  name: string;
  color: string | null;
}

export const coordinationProjects: CoordinationProjectOption[] = [
  { id: "paperclip", name: "paperclip", color: storybookProjects[0]?.color ?? "var(--color-blue-600)" },
  { id: "paperclip-website", name: "paperclip-website", color: storybookProjects[1]?.color ?? "var(--color-blue-500)" },
  { id: "paperclip-cloud", name: "paperclip-cloud", color: storybookProjects[2]?.color ?? "var(--color-amber-500)" },
];

export const primaryCoordinationAgent: CoordinationAgentRef = coordinationAgents[0]!;

export function getCoordinationAgent(agentId: string): CoordinationAgentRef {
  return coordinationAgents.find((agent) => agent.id === agentId) ?? coordinationAgents[1]!;
}

export const reusableRequirementsCatalog: Record<string, ReusableRequirementItem> = {
  "req-messaging-signoff": {
    id: "req-messaging-signoff",
    key: "messaging-signoff",
    title: "Messaging brief sign-off",
    kind: "quality",
    strength: "required",
    databaseId: "db-campaigns",
    databaseName: "Campaigns",
    databasePath: "marketing/campaigns",
    attachmentModeLabel: "Auto-attached to every Campaign record",
    ownerResponsibilityId: "resp-feature-launches",
    ownerResponsibilityTitle: "Feature Launches",
    reviewerLabel: "Maya (Human)",
    humanRuleSummary: "Blocks Campaigns entering Active until Maya approves the Markdown brief.",
    structuredRule: {
      gateLine: [
        { kind: "text", text: "Blocks" },
        { kind: "record", label: "Campaign", path: "marketing/campaigns" },
        { kind: "text", text: "moving to stage" },
        { kind: "stage", label: "Active", tone: "active" },
      ],
      conditionLines: [
        [
          { kind: "emphasis", text: "Maya (Human)" },
          { kind: "text", text: "approves the current" },
          { kind: "field", label: "Markdown page" },
        ],
      ],
      recheckLine: [
        { kind: "text", text: "Marks approval" },
        { kind: "stage", label: "Stale", tone: "blocked" },
        { kind: "text", text: "whenever" },
        { kind: "field", label: "Markdown page" },
        { kind: "text", text: "is edited after sign-off" },
      ],
    },
    guidanceMarkdown: `### What to verify before approving

- **One-liner leads with what shipped:** Name the concrete user capability in sentence one, never vague category buzzwords.
- **Claims match merged code:** Cross-check feature flags and limits with \`/check-pr\` against the shipped pull request.
- **Right-sized wave plan:** Confirm Wave 2 and Wave 3 are justified by the launch tier.`,
    activeRecordCount: 2,
    metRecordCount: 1,
  },

  "req-visuals-approved": {
    id: "req-visuals-approved",
    key: "visuals-approved",
    title: "Linked visual assets approved",
    kind: "state",
    strength: "required",
    databaseId: "db-deliverables",
    databaseName: "Deliverables",
    databasePath: "marketing/deliverables",
    attachmentModeLabel: "Auto-attached to Deliverables in Feature Launches",
    ownerResponsibilityId: "resp-feature-launches",
    ownerResponsibilityTitle: "Feature Launches",
    humanRuleSummary: "Blocks Deliverables entering Published until Visual assets scope is locked and all linked Assets are Approved.",
    structuredRule: {
      gateLine: [
        { kind: "text", text: "Blocks" },
        { kind: "record", label: "Deliverable", path: "marketing/deliverables" },
        { kind: "text", text: "moving to stage" },
        { kind: "stage", label: "Published", tone: "done" },
      ],
      conditionLines: [
        [
          { kind: "text", text: "Relation" },
          { kind: "relation", label: "Visual assets" },
          { kind: "text", text: "scope is" },
          { kind: "emphasis", text: "Locked" },
          { kind: "text", text: "(even when 0 visuals are needed)" },
        ],
        [
          { kind: "text", text: "Every linked" },
          { kind: "record", label: "Media Asset", path: "marketing/assets" },
          { kind: "text", text: "is in stage" },
          { kind: "stage", label: "Approved", tone: "done" },
          { kind: "text", text: "with" },
          { kind: "field", label: "file" },
          { kind: "text", text: "attached" },
        ],
      ],
    },
    guidanceMarkdown: `### Visual asset fan-in rules

- Lock the **Visual assets** scope once shot selection is complete so partial screenshot sets cannot accidentally pass.
- Upload real \`.png\` or \`.mp4\` files via \`/paperclip-records\` (\`attach_record_file\`) — never paste temporary local paths.`,
    activeRecordCount: 9,
    metRecordCount: 6,
  },

  "req-launch-docs": {
    id: "req-launch-docs",
    key: "launch-docs",
    title: "User-facing setup documentation",
    kind: "existence",
    strength: "expected",
    databaseId: "db-campaigns",
    databaseName: "Campaigns",
    databasePath: "marketing/campaigns",
    attachmentModeLabel: "Auto-attached to every Campaign record",
    ownerResponsibilityId: "resp-feature-launches",
    ownerResponsibilityTitle: "Feature Launches",
    humanRuleSummary: "Expects at least 1 Published Docs deliverable before Campaign completes, unless skipped with a reason.",
    structuredRule: {
      gateLine: [
        { kind: "text", text: "Expected before" },
        { kind: "record", label: "Campaign", path: "marketing/campaigns" },
        { kind: "text", text: "moves to stage" },
        { kind: "stage", label: "Completed", tone: "done" },
      ],
      conditionLines: [
        [
          { kind: "text", text: "At least" },
          { kind: "emphasis", text: "1 linked Deliverable" },
          { kind: "text", text: "with" },
          { kind: "field", label: "Format = Docs" },
          { kind: "text", text: "is in stage" },
          { kind: "stage", label: "Published", tone: "done" },
        ],
        [
          { kind: "text", text: "Or marked" },
          { kind: "stage", label: "Not applicable", tone: "neutral" },
          { kind: "text", text: "with a recorded reason" },
        ],
      ],
    },
    guidanceMarkdown: `### When documentation can be skipped

User-facing features, new connectors, and CLI flags require setup docs at launch. For internal scheduler or performance refactors with zero UI/API surface change, mark **Not applicable** with a one-line explanation.`,
    activeRecordCount: 2,
    metRecordCount: 1,
  },

  "req-aeo-fact-check": {
    id: "req-aeo-fact-check",
    key: "aeo-fact-check",
    title: "Competitor & SERP fact-check",
    kind: "quality",
    strength: "required",
    databaseId: "db-blogs",
    databaseName: "Blog Posts",
    databasePath: "marketing/blog-posts",
    attachmentModeLabel: "Attached to Blog Posts targeting AEO queries",
    ownerResponsibilityId: "resp-organic-discovery",
    ownerResponsibilityTitle: "Organic Discovery (AEO)",
    reviewerLabel: "Editorial Fact-Checker (Agent)",
    humanRuleSummary: "Blocks Blog Posts entering Published until Editorial Fact-Checker approves the latest draft revision.",
    structuredRule: {
      gateLine: [
        { kind: "text", text: "Blocks" },
        { kind: "record", label: "Blog Post", path: "marketing/blog-posts" },
        { kind: "text", text: "moving to stage" },
        { kind: "stage", label: "Published", tone: "done" },
      ],
      conditionLines: [
        [
          { kind: "emphasis", text: "Editorial Fact-Checker" },
          { kind: "text", text: "(must differ from post author) approves" },
          { kind: "field", label: "Markdown page" },
        ],
      ],
      recheckLine: [
        { kind: "text", text: "Marks verification" },
        { kind: "stage", label: "Stale", tone: "blocked" },
        { kind: "text", text: "if" },
        { kind: "field", label: "Markdown page" },
        { kind: "text", text: "changes after sign-off" },
      ],
    },
    guidanceMarkdown: `### Fact-check rubric

- Verify every competitor capability claim against live public docs.
- State both **Cloud** and **Self-hosted** behavior accurately in comparison tables.`,
    activeRecordCount: 6,
    metRecordCount: 5,
  },
};

export const coordinatedRecords: Record<string, CoordinatedRecordFixture> = {
  "rec-github-review-bots": {
    id: "rec-github-review-bots",
    databaseId: "db-campaigns",
    databaseName: "Campaigns",
    databasePath: "marketing/campaigns",
    recordKey: "github-review-bots",
    title: "GitHub Review Bots",
    status: "briefing",
    statusOptions: [
      { key: "briefing", label: "Briefing", group: "not_started" },
      { key: "active", label: "Active", group: "active" },
      { key: "completed", label: "Completed", group: "done" },
      { key: "paused", label: "Paused", group: "cancelled" },
    ],
    properties: [
      { key: "tier", label: "Launch tier", kind: "select", displayValue: "Marquee (3 waves)" },
      { key: "launch_date", label: "Target launch", kind: "date", displayValue: "Dec 18, 2026" },
      {
        key: "deliverables",
        label: "Deliverables",
        kind: "relation",
        displayValue: "4 linked",
        chips: [
          { label: "GitHub Review Bots Launch Post", targetRecordId: "rec-launch-blog", meta: "In Review" },
          { label: "AI Code Review Agents vs. Static Linters", targetRecordId: "rec-pillar-guide", meta: "In Review" },
          { label: "60s PR Walkthrough Video", meta: "Scripting" },
          { label: "GitHub Bot Setup Docs", meta: "Drafting" },
        ],
      },
      { key: "source_pr", label: "Shipped PR", kind: "url", displayValue: "github.com/paperclipai/paperclip/pull/24910" },
    ],
    bodyRevision: 2,
    markdownBody: `## Messaging Brief

**One-liner:** Give every repository a dedicated Paperclip review bot that enforces your team's real architecture rules on every pull request.

### Value pillars
- **Repo-grounded, not generic:** Reads \`rules/*.mdc\` and recent merged PR conventions before commenting.
- **Drives checks to green:** Leaves actionable inline fixes and re-verifies on every new push.
- **Zero babysitting:** Respects company permissions and stays quiet when nothing substantive broke.

### Proposed 3-Wave Plan
1. **Wave 1 (Launch Day — Dec 18):** Launch blog post, 60s PR walkthrough video, setup docs, founder X + LinkedIn posts.
2. **Wave 2 (Use Cases — Dec 21):** Customer workflow post showing custom \`.mdc\` architecture rules catching a deadlock.
3. **Wave 3 (Deep Dive — Dec 28):** Pillar comparison guide on repo-aware review agents vs. static linters.`,
    checklist: [
      {
        id: "rreq-msg",
        requirementId: "req-messaging-signoff",
        title: "Messaging brief sign-off",
        kind: "quality",
        strength: "required",
        outcome: "unmet",
        reviewPhase: "pending_review",
        databaseName: "Campaigns",
        databasePath: "marketing/campaigns",
        humanCondition: "Waiting on Maya to approve revision 2 before Campaign moves to Active.",
        structuredRule: reusableRequirementsCatalog["req-messaging-signoff"]!.structuredRule,
        guidanceMarkdown: reusableRequirementsCatalog["req-messaging-signoff"]!.guidanceMarkdown,
        blocksStatusValue: "active",
        sourceResponsibility: "Feature Launches",
        reviewerLabel: "Maya (Human)",
        watchesBody: true,
      },
      {
        id: "rreq-script",
        requirementId: "req-script-approved",
        title: "60s demo script approved",
        kind: "quality",
        strength: "required",
        outcome: "met",
        reviewPhase: "approved",
        approvedRevision: 2,
        databaseName: "Scripts",
        databasePath: "marketing/scripts",
        humanCondition: "Approved by Maya on revision 2.",
        structuredRule: reusableRequirementsCatalog["req-messaging-signoff"]!.structuredRule,
        guidanceMarkdown: "Confirm the 60s narration demonstrates a real `rules/*.mdc` catch without staged cuts.",
        sourceResponsibility: "Feature Launches",
        reviewerLabel: "Maya (Human)",
        watchesBody: true,
      },
      {
        id: "rreq-wave1",
        requirementId: "req-wave1-published",
        title: "Wave 1 launch deliverables published",
        kind: "state",
        strength: "required",
        outcome: "unmet",
        progressLabel: "1 of 4 published · Scope locked",
        databaseName: "Campaigns",
        databasePath: "marketing/campaigns",
        humanCondition: "All 4 committed Wave 1 deliverables must reach Published before Campaign completes.",
        structuredRule: reusableRequirementsCatalog["req-visuals-approved"]!.structuredRule,
        guidanceMarkdown: "Ensure Launch Blog, Demo Video, Setup Docs, and Social Thread are live with URLs recorded.",
        blocksStatusValue: "completed",
        sourceResponsibility: "Feature Launches",
        linkedTaskIdentifier: "PAP-414",
        linkedTaskTitle: "Write GitHub Review Bot setup docs page",
        linkedTaskAgentId: "agent-writer",
      },
      {
        id: "rreq-docs",
        requirementId: "req-launch-docs",
        title: "User-facing setup documentation",
        kind: "existence",
        strength: "expected",
        outcome: "unmet",
        databaseName: "Campaigns",
        databasePath: "marketing/campaigns",
        humanCondition: "Expected at launch; can be marked not applicable with a short reason.",
        structuredRule: reusableRequirementsCatalog["req-launch-docs"]!.structuredRule,
        guidanceMarkdown: reusableRequirementsCatalog["req-launch-docs"]!.guidanceMarkdown,
        blocksStatusValue: "completed",
        sourceResponsibility: "Feature Launches",
      },
      {
        id: "rreq-wave2",
        requirementId: "req-wave2-window",
        title: "Wave 2 follow-up use-case post",
        kind: "temporal",
        strength: "expected",
        outcome: "unmet",
        databaseName: "Campaigns",
        databasePath: "marketing/campaigns",
        horizonLabel: "Opens 3 days after Wave 1 · Planned (0 tasks created yet)",
        humanCondition: "Scheduled 72 hours after Wave 1 publishes.",
        structuredRule: {
          gateLine: [
            { kind: "text", text: "Opens" },
            { kind: "emphasis", text: "72 hours after" },
            { kind: "record", label: "Wave 1", path: "marketing/deliverables" },
            { kind: "text", text: "reaches" },
            { kind: "stage", label: "Published", tone: "done" },
          ],
          conditionLines: [
            [
              { kind: "text", text: "Keeps future Wave 2 tasks lazy until Wave 1 is live" },
            ],
          ],
        },
        guidanceMarkdown: "Publish a concrete engineering story showing how custom rules prevent recurring regressions.",
        sourceResponsibility: "Feature Launches",
      },
    ],
    linkedTasks: [
      {
        id: "task-412",
        identifier: "PAP-412",
        title: "Draft GitHub Review Bots launch blog post",
        status: "todo",
        assigneeAgentId: "agent-writer",
        updatedAgo: "8m ago",
        waitingReason: "Waiting on Messaging brief sign-off",
        blockedByReviewId: "rev-msg-1",
      },
      {
        id: "task-413",
        identifier: "PAP-413",
        title: "Capture 3 repository review bot UI screenshots",
        status: "todo",
        assigneeAgentId: "agent-video",
        updatedAgo: "8m ago",
        waitingReason: "Waiting on Messaging brief sign-off",
        blockedByReviewId: "rev-msg-1",
      },
      {
        id: "task-414",
        identifier: "PAP-414",
        title: "Write GitHub Review Bot setup docs page",
        status: "in_progress",
        assigneeAgentId: "agent-writer",
        updatedAgo: "4m ago",
      },
    ],
  },

  "rec-launch-blog": {
    id: "rec-launch-blog",
    databaseId: "db-deliverables",
    databaseName: "Deliverables",
    databasePath: "marketing/deliverables",
    recordKey: "github-review-bots-launch-post",
    title: "GitHub Review Bots Launch Post",
    status: "in_review",
    statusOptions: [
      { key: "planned", label: "Planned", group: "not_started" },
      { key: "drafting", label: "Drafting", group: "active" },
      { key: "in_review", label: "In Review", group: "active" },
      { key: "published", label: "Published", group: "done" },
    ],
    properties: [
      {
        key: "campaign",
        label: "Campaign",
        kind: "relation",
        displayValue: "GitHub Review Bots",
        chips: [{ label: "GitHub Review Bots", targetRecordId: "rec-github-review-bots", meta: "Wave 1" }],
      },
      { key: "kind", label: "Format", kind: "select", displayValue: "Blog Post" },
      {
        key: "assets",
        label: "Visual assets",
        kind: "relation",
        displayValue: "3 screenshots",
        chips: [
          { label: "Repo connection setup.png", meta: "Approved" },
          { label: "Inline PR rule finding.png", meta: "Approved" },
          { label: "Green re-check summary.png", meta: "Capturing" },
        ],
      },
      { key: "target_date", label: "Publish date", kind: "date", displayValue: "Dec 18, 2026" },
    ],
    bodyRevision: 3,
    markdownBody: `## Introducing GitHub Review Bots in Paperclip

Code review bots usually fail in one of two ways: either they spam pull requests with generic style nitpicks, or they miss the invariants specific to your codebase.

Paperclip's GitHub Review Bot reads your repository's \`rules/*.mdc\` files, traces callers across changed modules, and posts only actionable findings.`,
    checklist: [
      {
        id: "rreq-blog-msg",
        requirementId: "req-messaging-aligned",
        title: "Aligned with approved Campaign Messaging",
        kind: "state",
        strength: "required",
        outcome: "met",
        databaseName: "Deliverables",
        databasePath: "marketing/deliverables",
        humanCondition: "Campaign messaging brief is approved and aligned with draft revision 3.",
        structuredRule: reusableRequirementsCatalog["req-messaging-signoff"]!.structuredRule,
        guidanceMarkdown: "Lead with repo-specific `.mdc` enforcement rather than generic AI code review claims.",
        sourceResponsibility: "Feature Launches",
      },
      {
        id: "rreq-blog-assets",
        requirementId: "req-visuals-approved",
        title: "All committed visual assets uploaded & approved",
        kind: "state",
        strength: "required",
        outcome: "unmet",
        progressLabel: "2 of 3 assets approved · Scope locked",
        databaseName: "Deliverables",
        databasePath: "marketing/deliverables",
        humanCondition: "Blocks moving to Published until all 3 linked Assets have an uploaded file and Approved status.",
        structuredRule: reusableRequirementsCatalog["req-visuals-approved"]!.structuredRule,
        guidanceMarkdown: reusableRequirementsCatalog["req-visuals-approved"]!.guidanceMarkdown,
        blocksStatusValue: "published",
        sourceResponsibility: "Feature Launches",
        linkedTaskIdentifier: "PAP-419",
        linkedTaskTitle: "Capture green re-check summary screenshot",
        linkedTaskAgentId: "agent-video",
      },
      {
        id: "rreq-blog-founder",
        requirementId: "req-founder-publish",
        title: "Final publish sign-off by Maya",
        kind: "quality",
        strength: "required",
        outcome: "met",
        reviewPhase: "approved",
        approvedRevision: 3,
        watchesBody: true,
        reviewerLabel: "Maya (Human)",
        databaseName: "Deliverables",
        databasePath: "marketing/deliverables",
        humanCondition: "Approved on revision 3. Editing the post draft automatically marks this sign-off stale.",
        structuredRule: reusableRequirementsCatalog["req-messaging-signoff"]!.structuredRule,
        guidanceMarkdown: "Final check on tone, screenshots, and CTA link before publishing.",
        blocksStatusValue: "published",
        sourceResponsibility: "Feature Launches",
      },
    ],
    linkedTasks: [
      {
        id: "task-419",
        identifier: "PAP-419",
        title: "Capture green re-check summary screenshot",
        status: "in_progress",
        assigneeAgentId: "agent-video",
        updatedAgo: "2m ago",
      },
    ],
  },

  "rec-pillar-guide": {
    id: "rec-pillar-guide",
    databaseId: "db-blogs",
    databaseName: "Blog Posts",
    databasePath: "marketing/blog-posts",
    recordKey: "ai-code-review-pillar-guide",
    title: "AI Code Review Agents vs. Static Linters",
    status: "in_review",
    statusOptions: [
      { key: "queued", label: "Queued", group: "not_started" },
      { key: "drafting", label: "Drafting", group: "active" },
      { key: "in_review", label: "In Review", group: "active" },
      { key: "published", label: "Published", group: "done" },
    ],
    properties: [
      {
        key: "campaign",
        label: "Campaign",
        kind: "relation",
        displayValue: "GitHub Review Bots",
        chips: [{ label: "GitHub Review Bots", targetRecordId: "rec-github-review-bots", meta: "Wave 3" }],
      },
      {
        key: "queries",
        label: "Target AEO queries",
        kind: "relation",
        displayValue: "2 tracked queries",
        chips: [
          { label: "best ai github code review bot", meta: "1,900/mo" },
          { label: "automated pr architecture review", meta: "880/mo" },
        ],
      },
      { key: "target_date", label: "Target date", kind: "date", displayValue: "Dec 28, 2026" },
    ],
    bodyRevision: 2,
    markdownBody: `## Why Static Linters Miss Architectural Drift

Static rules catch syntax patterns inside one file; review agents verify cross-module contracts, migration safety, and test parity across the pull request diff.

### Comparison Matrix
- **Rule authoring:** Plain Markdown (\`rules/*.mdc\`) vs. custom AST plugins.
- **Verification:** Runs narrow tests to prove findings before commenting.`,
    checklist: [
      {
        id: "rreq-hybrid-aeo",
        requirementId: "req-aeo-fact-check",
        title: "Competitor & SERP fact-check",
        kind: "quality",
        strength: "required",
        outcome: "met",
        reviewPhase: "approved",
        approvedRevision: 2,
        watchesBody: true,
        reviewerLabel: "Editorial Fact-Checker (Agent)",
        databaseName: "Blog Posts",
        databasePath: "marketing/blog-posts",
        humanCondition: "Verified all competitor comparison claims against live docs on revision 2.",
        structuredRule: reusableRequirementsCatalog["req-aeo-fact-check"]!.structuredRule,
        guidanceMarkdown: reusableRequirementsCatalog["req-aeo-fact-check"]!.guidanceMarkdown,
        blocksStatusValue: "published",
        sourceResponsibility: "Organic Discovery (AEO)",
      },
      {
        id: "rreq-hybrid-founder",
        requirementId: "req-founder-publish",
        title: "Founder publish sign-off",
        kind: "quality",
        strength: "required",
        outcome: "unmet",
        reviewPhase: "pending_review",
        watchesBody: true,
        reviewerLabel: "Maya (Human)",
        databaseName: "Blog Posts",
        databasePath: "marketing/blog-posts",
        humanCondition: "Blocks moving to Published until Maya approves current draft revision 2.",
        structuredRule: reusableRequirementsCatalog["req-messaging-signoff"]!.structuredRule,
        guidanceMarkdown: "Confirm comparison framing stays fair and technical.",
        blocksStatusValue: "published",
        sourceResponsibility: "Feature Launches",
      },
      {
        id: "rreq-hybrid-schema",
        requirementId: "req-comparison-table",
        title: "Include deployment comparison table",
        kind: "existence",
        strength: "expected",
        outcome: "met",
        databaseName: "Blog Posts",
        databasePath: "marketing/blog-posts",
        humanCondition: "Draft includes cloud + self-hosted comparison matrix for AI answer citation.",
        structuredRule: reusableRequirementsCatalog["req-aeo-fact-check"]!.structuredRule,
        guidanceMarkdown: "Include self-hosted + cloud column parity.",
        sourceResponsibility: "Organic Discovery (AEO)",
      },
    ],
    linkedTasks: [
      {
        id: "task-430",
        identifier: "PAP-430",
        title: "Publish pillar guide and submit sitemap ping",
        status: "todo",
        assigneeAgentId: "agent-growth",
        updatedAgo: "12m ago",
        waitingReason: "Waiting on Founder publish sign-off",
      },
    ],
  },
};

function makeSavedView(
  databaseId: string,
  position: number,
  name: string,
  layout: "table" | "board",
  options?: { isDefault?: boolean; filterStatusKeys?: string[] },
): ConfiguredDatabaseView {
  return {
    id: `view-${databaseId}-${position}`,
    companyId: "company-storybook",
    databaseId,
    name,
    layout,
    groupByColumnId: layout === "board" ? "col-status" : null,
    filters: [],
    sorts: [{ field: "position", direction: "asc" }],
    visibleColumnIds: null,
    position,
    isDefault: options?.isDefault ?? position === 0,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    filterStatusKeys: options?.filterStatusKeys,
  };
}

export const linkedDatabasesCatalog: Record<string, LinkedDatabaseItem> = {
  "db-campaigns": {
    id: "db-campaigns",
    name: "Campaigns",
    singularName: "Campaign",
    path: "marketing/campaigns",
    description: "Top-level feature launch campaigns, messaging briefs, and multi-wave plans.",
    activeCountLabel: "2 active",
    statusLanes: [
      { key: "briefing", label: "Briefing", group: "not_started" },
      { key: "active", label: "Active", group: "active" },
      { key: "completed", label: "Completed", group: "done" },
    ],
    savedViews: [
      makeSavedView("db-campaigns", 0, "All campaigns", "table", { isDefault: true }),
      makeSavedView("db-campaigns", 1, "Launch pipeline", "board"),
      makeSavedView("db-campaigns", 2, "Active launches", "table", {
        filterStatusKeys: ["briefing", "active"],
      }),
    ],
    autoAttachedRequirementIds: ["req-messaging-signoff", "req-launch-docs"],
    rows: [
      {
        id: "rec-github-review-bots",
        recordKey: "github-review-bots",
        title: "GitHub Review Bots",
        statusKey: "briefing",
        statusLabel: "Briefing",
        statusGroup: "not_started",
        secondaryLabel: "Marquee (3 waves)",
        ownerOrDateLabel: "Dec 18, 2026",
        requirementsMet: 1,
        requirementsTotal: 5,
        fullRecordId: "rec-github-review-bots",
      },
      {
        id: "rec-slack-bot-v2",
        recordKey: "slack-thread-sync",
        title: "Slack Two-Way Thread Sync",
        statusKey: "active",
        statusLabel: "Active",
        statusGroup: "active",
        secondaryLabel: "Notable (2 waves)",
        ownerOrDateLabel: "Dec 15, 2026",
        requirementsMet: 3,
        requirementsTotal: 4,
      },
      {
        id: "rec-record-dbs",
        recordKey: "record-databases",
        title: "Record Databases Beta",
        statusKey: "completed",
        statusLabel: "Completed",
        statusGroup: "done",
        secondaryLabel: "Marquee (3 waves)",
        ownerOrDateLabel: "Dec 12, 2026",
        requirementsMet: 5,
        requirementsTotal: 5,
      },
    ],
  },

  "db-deliverables": {
    id: "db-deliverables",
    name: "Deliverables",
    singularName: "Deliverable",
    path: "marketing/deliverables",
    description: "Launch blog posts, demo videos, documentation PRs, and social threads across campaign waves.",
    activeCountLabel: "4 open",
    statusLanes: [
      { key: "planned", label: "Planned", group: "not_started" },
      { key: "drafting", label: "Drafting", group: "active" },
      { key: "in_review", label: "In Review", group: "active" },
      { key: "published", label: "Published", group: "done" },
    ],
    savedViews: [
      makeSavedView("db-deliverables", 0, "All deliverables", "table", { isDefault: true }),
      makeSavedView("db-deliverables", 1, "By stage", "board"),
      makeSavedView("db-deliverables", 2, "In progress", "table", {
        filterStatusKeys: ["drafting", "in_review"],
      }),
    ],
    autoAttachedRequirementIds: ["req-visuals-approved"],
    rows: [
      {
        id: "rec-launch-blog",
        recordKey: "github-review-bots-launch-post",
        title: "GitHub Review Bots Launch Post",
        statusKey: "in_review",
        statusLabel: "In Review",
        statusGroup: "active",
        secondaryLabel: "Blog Post · Wave 1",
        ownerOrDateLabel: "Dec 18, 2026",
        requirementsMet: 2,
        requirementsTotal: 3,
        fullRecordId: "rec-launch-blog",
      },
      {
        id: "rec-demo-video",
        recordKey: "pr-walkthrough-video",
        title: "60s PR Walkthrough Video",
        statusKey: "drafting",
        statusLabel: "Drafting",
        statusGroup: "active",
        secondaryLabel: "Video · Wave 1",
        ownerOrDateLabel: "Dec 18, 2026",
        requirementsMet: 1,
        requirementsTotal: 2,
      },
      {
        id: "rec-setup-docs",
        recordKey: "github-bot-setup-docs",
        title: "GitHub Bot Setup Docs",
        statusKey: "drafting",
        statusLabel: "Drafting",
        statusGroup: "active",
        secondaryLabel: "Docs · Wave 1",
        ownerOrDateLabel: "Dec 18, 2026",
        requirementsMet: 0,
        requirementsTotal: 2,
      },
      {
        id: "rec-wave2-case",
        recordKey: "deadlock-catch-use-case",
        title: "Catching Postgres Deadlocks With .mdc Rules",
        statusKey: "planned",
        statusLabel: "Planned",
        statusGroup: "not_started",
        secondaryLabel: "Blog Post · Wave 2",
        ownerOrDateLabel: "Dec 21, 2026",
        requirementsMet: 0,
        requirementsTotal: 3,
      },
    ],
  },

  "db-blogs": {
    id: "db-blogs",
    name: "Blog Posts",
    singularName: "Blog Post",
    path: "marketing/blog-posts",
    description: "Unified company editorial calendar shared between Feature Launches and Organic Discovery (AEO).",
    activeCountLabel: "3 posts",
    sharedWith: "Also in AEO",
    statusLanes: [
      { key: "queued", label: "Queued", group: "not_started" },
      { key: "drafting", label: "Drafting", group: "active" },
      { key: "in_review", label: "In Review", group: "active" },
      { key: "published", label: "Published", group: "done" },
    ],
    savedViews: [
      makeSavedView("db-blogs", 0, "Editorial calendar", "table", { isDefault: true }),
      makeSavedView("db-blogs", 1, "Review pipeline", "board"),
    ],
    autoAttachedRequirementIds: ["req-aeo-fact-check"],
    rows: [
      {
        id: "rec-pillar-guide",
        recordKey: "ai-code-review-pillar-guide",
        title: "AI Code Review Agents vs. Static Linters",
        statusKey: "in_review",
        statusLabel: "In Review",
        statusGroup: "active",
        secondaryLabel: "Launch Wave 3 + AEO",
        ownerOrDateLabel: "Dec 28, 2026",
        requirementsMet: 2,
        requirementsTotal: 3,
        fullRecordId: "rec-pillar-guide",
      },
      {
        id: "rec-crewai-refresh",
        recordKey: "crewai-vs-paperclip",
        title: "CrewAI vs. Paperclip Deployment Architecture",
        statusKey: "drafting",
        statusLabel: "Drafting",
        statusGroup: "active",
        secondaryLabel: "AEO Refresh",
        ownerOrDateLabel: "Dec 19, 2026",
        requirementsMet: 0,
        requirementsTotal: 1,
      },
      {
        id: "rec-autonomous-guide",
        recordKey: "autonomous-software-company",
        title: "How to Run an Autonomous Software Company",
        statusKey: "published",
        statusLabel: "Published",
        statusGroup: "done",
        secondaryLabel: "AEO Pillar",
        ownerOrDateLabel: "Dec 04, 2026",
        requirementsMet: 2,
        requirementsTotal: 2,
      },
    ],
  },

  "db-assets": {
    id: "db-assets",
    name: "Media Assets",
    singularName: "Media Asset",
    path: "marketing/assets",
    description: "Reusable screenshots, product clips, and diagrams shared across deliverables.",
    activeCountLabel: "3 files",
    statusLanes: [
      { key: "capturing", label: "Capturing", group: "active" },
      { key: "approved", label: "Approved", group: "done" },
    ],
    savedViews: [
      makeSavedView("db-assets", 0, "All assets", "table", { isDefault: true }),
      makeSavedView("db-assets", 1, "Approval board", "board"),
    ],
    autoAttachedRequirementIds: [],
    rows: [
      {
        id: "asset-1",
        recordKey: "repo-connection-setup-png",
        title: "Repo connection setup.png",
        statusKey: "approved",
        statusLabel: "Approved",
        statusGroup: "done",
        secondaryLabel: "Screenshot · 2880×1800",
        ownerOrDateLabel: "Attached",
        requirementsMet: 1,
        requirementsTotal: 1,
      },
      {
        id: "asset-2",
        recordKey: "inline-pr-rule-finding-png",
        title: "Inline PR rule finding.png",
        statusKey: "approved",
        statusLabel: "Approved",
        statusGroup: "done",
        secondaryLabel: "Screenshot · 2880×1800",
        ownerOrDateLabel: "Attached",
        requirementsMet: 1,
        requirementsTotal: 1,
      },
      {
        id: "asset-3",
        recordKey: "green-recheck-summary-png",
        title: "Green re-check summary.png",
        statusKey: "capturing",
        statusLabel: "Capturing",
        statusGroup: "active",
        secondaryLabel: "Screenshot · PAP-419",
        ownerOrDateLabel: "In progress",
        requirementsMet: 0,
        requirementsTotal: 1,
      },
    ],
  },
};

export const responsibilityScenarios: Record<
  ResponsibilityCoordinationScenario["id"],
  ResponsibilityCoordinationScenario
> = {
  featureLaunches: {
    id: "featureLaunches",
    responsibilityId: "resp-feature-launches",
    areaTitle: "Marketing & GTM",
    title: "Feature Launches",
    active: true,
    accessMode: "company_open",
    sharedSummary: "Company-wide",
    evaluation: null,
    standardsCommentCount: 2,
    standardsMarkdown: `Every user-facing Paperclip release launches with clear, accurate positioning and zero unverified claims.

- **Messaging before production:** Maya approves the 1-page Messaging Brief on every campaign before Wave 1 drafting starts. Verify shipped behavior with \`/check-pr\`.
- **Right-sized waves:** Marquee launches run in 3 waves (Launch Day, Use Cases +3d, Deep Dive +7d). Small improvements ship as a single changelog + X post.
- **Documentation expected:** User-facing changes include docs at launch unless marked not applicable for internal refactors.
- **Visual proof:** Videos wait for an approved script, and media records in \`marketing/assets\` are updated via \`/paperclip-records\`.`,
    routines: [
      {
        id: "rtn-scope-campaign",
        title: "Open Wave 1 on approved campaign",
        active: true,
        agentId: "agent-cmo",
        projectLabel: "paperclip-website",
        triggerKind: "review_event",
        triggerDatabaseId: "db-campaigns",
        triggerDatabasePath: "marketing/campaigns",
        triggerSummary: "When Campaign brief is approved",
        whenThisRunsSegments: [
          { kind: "text", text: "Runs when" },
          { kind: "emphasis", text: "Messaging brief sign-off" },
          { kind: "text", text: "on" },
          { kind: "record", label: "Campaigns", path: "marketing/campaigns" },
          { kind: "text", text: "moves to" },
          { kind: "stage", label: "Approved", tone: "done" },
        ],
        nextOrLastRunSummary: "Last ran 2d ago",
        instructions: `Read the approved Campaign brief and Feature Launches Standards.

1. Verify shipped flags and PR scope with \`/check-pr\`.
2. Upsert Wave 1 deliverables in \`marketing/deliverables\` using \`/paperclip-records\` and keep Wave 2/3 as Planned records with zero tasks.
3. Queue tasks only for immediate Wave 1 writers and asset producers.`,
        recentTasks: [
          { id: "rt-1", identifier: "PAP-398", title: "Scope Wave 1 deliverables for Record Databases Beta", status: "done", ranAgo: "2d ago" },
        ],
      },
      {
        id: "rtn-film-script",
        title: "Film approved demo script",
        active: true,
        agentId: "agent-video",
        projectLabel: "paperclip",
        triggerKind: "record_event",
        triggerDatabasePath: "marketing/scripts",
        batchLabel: "30s batch",
        triggerSummary: "When Scripts moves to Approved · 30s batch",
        whenThisRunsSegments: [
          { kind: "text", text: "Runs when a record in" },
          { kind: "record", label: "Scripts", path: "marketing/scripts" },
          { kind: "text", text: "enters stage" },
          { kind: "stage", label: "Approved", tone: "done" },
          { kind: "text", text: "· batches bursts for" },
          { kind: "emphasis", text: "30 seconds" },
        ],
        nextOrLastRunSummary: "Last ran 3h ago",
        instructions: `Capture and edit the product walkthrough clip matching the approved script:

1. Record the live product flow at 1080p using \`/produce-demo-video\`.
2. Upload the MP4 to \`marketing/assets\` via \`/paperclip-records\` (\`attach_record_file\`) and request human review.`,
        recentTasks: [
          { id: "rt-2", identifier: "PAP-407", title: "Film 60s Slack Thread Sync walkthrough clip", status: "done", ranAgo: "3h ago" },
        ],
      },
      {
        id: "rtn-campaign-sweep",
        title: "Active campaign frontier check",
        active: true,
        agentId: "agent-cmo",
        projectLabel: null,
        triggerKind: "schedule",
        triggerSummary: "Weekdays at 9:00 AM",
        whenThisRunsSegments: [
          { kind: "text", text: "Repeats every" },
          { kind: "emphasis", text: "Weekday at 9:00 AM" },
          { kind: "text", text: "(America/Chicago)" },
        ],
        nextOrLastRunSummary: "Next run tomorrow 9:00 AM",
        instructions: `Inspect active campaigns in \`marketing/campaigns\` with \`/paperclip-records\` and \`inspect_work_frontier(depth=1)\`.

Exit immediately if converged; otherwise open tasks for Wave 2/3 windows whose launch offset has arrived or reviews that returned changes requested.`,
        recentTasks: [
          { id: "rt-3", identifier: "PAP-410", title: "Morning frontier check across 2 active campaigns", status: "done", ranAgo: "Today 9:00 AM" },
        ],
      },
    ],
    databases: [
      linkedDatabasesCatalog["db-campaigns"]!,
      linkedDatabasesCatalog["db-deliverables"]!,
      linkedDatabasesCatalog["db-blogs"]!,
      linkedDatabasesCatalog["db-assets"]!,
    ],
    requirements: [
      reusableRequirementsCatalog["req-messaging-signoff"]!,
      reusableRequirementsCatalog["req-visuals-approved"]!,
      reusableRequirementsCatalog["req-launch-docs"]!,
    ],
    pinnedSkillSlugs: [],
    pendingReviews: [
      {
        id: "rev-msg-1",
        recordId: "rec-github-review-bots",
        recordTitle: "GitHub Review Bots",
        databasePath: "marketing/campaigns",
        requirementId: "req-messaging-signoff",
        requirementTitle: "Approve Messaging Brief",
        kind: "signoff",
        requestedByAgentId: "agent-cmo",
        requestedAgo: "14m ago",
        summary: "Proposed 3-wave marquee positioning around repo-grounded rules/*.mdc enforcement.",
        blastRadiusLabel: "Unblocks 2 Wave-1 tasks",
        unblocksTaskIds: ["task-412", "task-413"],
        revisionLabel: "Rev 2",
      },
      {
        id: "rev-waiver-1",
        recordId: "rec-github-review-bots",
        recordTitle: "GitHub Review Bots",
        databasePath: "marketing/campaigns",
        requirementId: "req-wave2-video",
        requirementTitle: "Skip second video in Wave 2",
        kind: "waiver",
        requestedByAgentId: "agent-cmo",
        requestedAgo: "6m ago",
        summary: "Wave 1 walkthrough already demonstrates custom .mdc deadlock detection; reusing a 25s cut avoids a duplicate shoot.",
        blastRadiusLabel: "Waives 1 Wave-2 requirement",
        unblocksTaskIds: [],
      },
    ],
    tasks: [
      {
        id: "task-414",
        identifier: "PAP-414",
        title: "Write GitHub Review Bot setup docs page",
        status: "in_progress",
        assigneeAgentId: "agent-writer",
        updatedAgo: "4m ago",
        recordTitle: "GitHub Review Bots",
      },
      {
        id: "task-419",
        identifier: "PAP-419",
        title: "Capture green re-check summary screenshot",
        status: "in_progress",
        assigneeAgentId: "agent-video",
        updatedAgo: "2m ago",
        recordTitle: "GitHub Review Bots Launch Post",
      },
      {
        id: "task-412",
        identifier: "PAP-412",
        title: "Draft GitHub Review Bots launch blog post",
        status: "todo",
        assigneeAgentId: "agent-writer",
        updatedAgo: "8m ago",
        recordTitle: "GitHub Review Bots",
        waitingReason: "Waiting on Messaging brief sign-off",
        blockedByReviewId: "rev-msg-1",
      },
      {
        id: "task-413",
        identifier: "PAP-413",
        title: "Capture 3 repository review bot UI screenshots",
        status: "todo",
        assigneeAgentId: "agent-video",
        updatedAgo: "8m ago",
        recordTitle: "GitHub Review Bots",
        waitingReason: "Waiting on Messaging brief sign-off",
        blockedByReviewId: "rev-msg-1",
      },
      {
        id: "task-398",
        identifier: "PAP-398",
        title: "Draft Messaging Brief and 3-wave outline for GitHub Review Bots",
        status: "done",
        assigneeAgentId: "agent-cmo",
        updatedAgo: "18m ago",
        recordTitle: "GitHub Review Bots",
      },
    ],
  },

  organicDiscovery: {
    id: "organicDiscovery",
    responsibilityId: "resp-organic-discovery",
    areaTitle: "Growth",
    title: "Organic Discovery (AEO)",
    active: true,
    accessMode: "company_open",
    sharedSummary: "Company-wide",
    evaluation: {
      name: "Weekly AI answer share",
      valueLabel: "34%",
      targetLabel: "target ≥ 30%",
      status: "on_track",
      updatedAgo: "Checked 4h ago",
    },
    standardsMarkdown: `Grow Paperclip's citation share across AI answer engines and high-intent technical search queries without publishing generic SEO filler.

- **Keep 2–3 experiments in flight:** Prioritize high-intent comparison and architecture queries measured via \`/measure-ai-answer-share\`.
- **Automated factual verification:** Every comparison refresh must pass Editorial Fact-Checker verification before publishing.
- **Protect human Keep/Cut calls:** Agents update \`aeo/queries\` with \`/paperclip-records\` and never overwrite a human decision.`,
    routines: [
      {
        id: "rtn-aeo-harvest",
        title: "Evaluate new candidate queries",
        active: true,
        agentId: "agent-growth",
        projectLabel: null,
        triggerKind: "record_event",
        triggerDatabasePath: "aeo/queries",
        batchLabel: "60s batch",
        triggerSummary: "When Queries adds Proposed rows · 60s batch",
        whenThisRunsSegments: [
          { kind: "text", text: "Runs when records in" },
          { kind: "record", label: "Target Queries", path: "aeo/queries" },
          { kind: "text", text: "enter stage" },
          { kind: "stage", label: "Proposed", tone: "active" },
          { kind: "text", text: "· batches bursts for" },
          { kind: "emphasis", text: "60 seconds" },
        ],
        nextOrLastRunSummary: "Last ran yesterday",
        instructions: "Score batched candidate queries in `aeo/queries` using `/paperclip-records` by commercial intent and AI citation gap.",
        recentTasks: [
          { id: "rt-aeo-1", identifier: "PAP-421", title: "Score 19 newly discovered orchestration queries", status: "done", ranAgo: "Yesterday" },
        ],
      },
      {
        id: "rtn-aeo-weekly",
        title: "Weekly AEO frontier & ranking review",
        active: true,
        agentId: "agent-growth",
        projectLabel: "paperclip-website",
        triggerKind: "schedule",
        triggerSummary: "Mondays at 8:30 AM",
        whenThisRunsSegments: [
          { kind: "text", text: "Repeats every" },
          { kind: "emphasis", text: "Monday at 8:30 AM" },
          { kind: "text", text: "(America/Chicago)" },
        ],
        nextOrLastRunSummary: "Last ran Mon 8:30 AM",
        instructions: "Run `/measure-ai-answer-share`, record the reading, and queue at most 2 comparison refreshes using `/paperclip-records`.",
        recentTasks: [
          { id: "rt-aeo-2", identifier: "PAP-415", title: "Weekly Gauge AI answer share reading (34%)", status: "done", ranAgo: "Mon 8:30 AM" },
        ],
      },
    ],
    databases: [
      { ...linkedDatabasesCatalog["db-blogs"]!, sharedWith: "Also in Feature Launches" },
    ],
    requirements: [reusableRequirementsCatalog["req-aeo-fact-check"]!],
    pinnedSkillSlugs: [],
    pendingReviews: [],
    tasks: [
      {
        id: "task-430",
        identifier: "PAP-430",
        title: "Refresh CrewAI vs Paperclip deployment matrix",
        status: "in_progress",
        assigneeAgentId: "agent-growth",
        updatedAgo: "19m ago",
      },
    ],
  },

  supportInbox: {
    id: "supportInbox",
    responsibilityId: "resp-support-refunds",
    areaTitle: "Customer Success",
    title: "Support & Refunds",
    active: true,
    accessMode: "restricted",
    sharedSummary: "Restricted",
    evaluation: {
      name: "Unanswered urgent requests > 4h",
      valueLabel: "0",
      targetLabel: "at most 0",
      status: "on_track",
      updatedAgo: "Live",
    },
    standardsMarkdown: `Answer customer questions accurately from shipped docs and track bugs to resolution.

- **Human authorization on money & data:** Calculate prorated usage with \`/verify-billing-usage\` and never issue a refund without Maya's sign-off on \`support/requests\`.
- **Aggregate duplicates:** Update \`support/requests\` via \`/paperclip-records\`.`,
    routines: [
      {
        id: "rtn-support-triage",
        title: "Triage inbound support requests",
        active: true,
        agentId: "agent-support",
        projectLabel: null,
        triggerKind: "record_event",
        triggerDatabasePath: "support/requests",
        batchLabel: "15s batch",
        triggerSummary: "When Support Requests adds New rows · 15s batch",
        whenThisRunsSegments: [
          { kind: "text", text: "Runs when new records arrive in" },
          { kind: "record", label: "Support Requests", path: "support/requests" },
          { kind: "text", text: "in stage" },
          { kind: "stage", label: "New", tone: "active" },
          { kind: "text", text: "· batches bursts for" },
          { kind: "emphasis", text: "15 seconds" },
        ],
        nextOrLastRunSummary: "Last ran 11m ago",
        instructions: "Triage new tickets via `/paperclip-records` and run `/verify-billing-usage` whenever billing credits are requested.",
        recentTasks: [
          { id: "rt-sup-1", identifier: "PAP-440", title: "Triage 3 inbound support requests", status: "done", ranAgo: "11m ago" },
        ],
      },
    ],
    databases: [],
    requirements: [],
    pinnedSkillSlugs: [],
    pendingReviews: [],
    tasks: [
      {
        id: "task-441",
        identifier: "PAP-441",
        title: "Verify OAuth reconnect fix with Acme workspace",
        status: "in_progress",
        assigneeAgentId: "agent-support",
        updatedAgo: "11m ago",
      },
    ],
  },
};

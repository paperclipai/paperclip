import { useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  extractTagLabelsFromKvLabels,
  mergeLegacyLabelsIntoKvLabels,
  projectIssueTagLabelsFromCatalog,
  resolveAsanaLabelSwatch,
  type AsanaLabelSwatchId,
  type Issue,
  type IssueLabel,
} from "@paperclipai/shared";
import { ArrowRight } from "lucide-react";
import {
  ActorProfileIdentity,
  CommentKvLabelsBar,
} from "@/components/CommentStructuredMeta";
import { IssueFilterPanel } from "@/components/IssueFilterPanel";
import { IssueProperties } from "@/components/IssueProperties";
import { IssueRow, type IssueRowDensity } from "@/components/IssueRow";
import type { KvLabelMutationPayload } from "@/components/issue-properties";
import { PropertySection } from "@/components/issue-properties/primitives";
import { MarkdownBody } from "@/components/MarkdownBody";
import { SchemaBlockCard } from "@/components/SchemaBlockCard";
import { TaskRowGroup } from "@/components/TaskRowGroup";
import {
  AsanaLabelSwatchPicker,
  IssueUnifiedLabelsRow,
  UnifiedLabelPill,
  UnifiedRowLabelsCell,
} from "@/components/UnifiedLabels";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  applyIssueFilters,
  countActiveIssueFilters,
  defaultIssueFilterState,
  type IssueFilterState,
} from "@/lib/issue-filters";
import { queryKeys } from "@/lib/queryKeys";
import {
  createIssue,
  storybookAgents,
  storybookIssues,
  storybookProjects,
} from "../fixtures/paperclipData";

const STORY_COMPANY_ID = "company-storybook";
const FIXED_LEASE_NOW_MS = new Date("2026-12-01T15:00:00.000Z").getTime();
const ACTIVE_LEASE_EXPIRES_AT = new Date(FIXED_LEASE_NOW_MS + 14 * 60_000).toISOString();
const EPOCH_DATE = new Date("2026-10-01T00:00:00.000Z");

export const INITIAL_STORY_CATALOG: IssueLabel[] = [
  { id: "cat-bug", companyId: STORY_COMPANY_ID, name: "Bug", labelKey: "bug", labelValue: null, color: "#e8554e", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-needs-review", companyId: STORY_COMPANY_ID, name: "Needs Review", labelKey: "needs-review", labelValue: null, color: "#e2a026", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-security", companyId: STORY_COMPANY_ID, name: "Security", labelKey: "security", labelValue: null, color: "#e64980", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-ui", companyId: STORY_COMPANY_ID, name: "UI", labelKey: "ui", labelValue: null, color: "#8b5cf6", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-docs", companyId: STORY_COMPANY_ID, name: "Docs", labelKey: "docs", labelValue: null, color: "#a66b46", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-env", companyId: STORY_COMPANY_ID, name: "env", labelKey: "env", labelValue: null, color: "#209ca3", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-stage-triage", companyId: STORY_COMPANY_ID, name: "stage=triage", labelKey: "stage", labelValue: "triage", color: "#e2a026", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-stage-investigating", companyId: STORY_COMPANY_ID, name: "stage=investigating", labelKey: "stage", labelValue: "investigating", color: "#3d75e6", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-stage-verified", companyId: STORY_COMPANY_ID, name: "stage=verified", labelKey: "stage", labelValue: "verified", color: "#2aa876", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-stage-blocked", companyId: STORY_COMPANY_ID, name: "stage=blocked", labelKey: "stage", labelValue: "blocked", color: "#e8554e", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-verdict-pass", companyId: STORY_COMPANY_ID, name: "verdict=pass", labelKey: "verdict", labelValue: "pass", color: "#2aa876", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-verdict-fail", companyId: STORY_COMPANY_ID, name: "verdict=fail", labelKey: "verdict", labelValue: "fail", color: "#e8554e", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
  { id: "cat-tier-canary", companyId: STORY_COMPANY_ID, name: "tier=canary", labelKey: "tier", labelValue: "canary", color: "#a855f7", createdAt: EPOCH_DATE, updatedAt: EPOCH_DATE },
];

const COLLECTION_ISSUES: Array<{ issue: Issue; owner: string }> = [
  {
    owner: "Codex",
    issue: createIssue({
      id: "ul-task-408",
      companyId: STORY_COMPANY_ID,
      identifier: "PAP-408",
      issueNumber: 408,
      title: "Verify session token rotation under concurrent refresh",
      status: "in_review",
      priority: "high",
      labelIds: ["cat-bug", "cat-needs-review"],
      labels: INITIAL_STORY_CATALOG.filter((l) => ["cat-bug", "cat-needs-review"].includes(l.id)),
      kvLabels: { bug: "", "needs-review": "", stage: "verified", env: "staging" },
      updatedAt: new Date("2026-11-12T17:10:00Z"),
    }),
  },
  {
    owner: "Claude",
    issue: createIssue({
      id: "ul-task-409",
      companyId: STORY_COMPANY_ID,
      identifier: "PAP-409",
      issueNumber: 409,
      title: "Harden OAuth callback state replay check on multi-tab sign-in",
      status: "blocked",
      priority: "critical",
      labelIds: ["cat-security"],
      labels: INITIAL_STORY_CATALOG.filter((l) => l.id === "cat-security"),
      kvLabels: { security: "", stage: "blocked", env: "prod", "paperclip.source": "sentry" },
      updatedAt: new Date("2026-11-12T16:45:00Z"),
    }),
  },
  {
    owner: "Design",
    issue: createIssue({
      id: "ul-task-410",
      companyId: STORY_COMPANY_ID,
      identifier: "PAP-410",
      issueNumber: 410,
      title: "Consolidate properties pane labels and key-values into one row",
      status: "in_progress",
      priority: "medium",
      labelIds: ["cat-ui"],
      labels: INITIAL_STORY_CATALOG.filter((l) => l.id === "cat-ui"),
      kvLabels: { ui: "", stage: "triage", tier: "canary" },
      updatedAt: new Date("2026-11-12T16:20:00Z"),
    }),
  },
  {
    owner: "Codex",
    issue: createIssue({
      id: "ul-task-411",
      companyId: STORY_COMPANY_ID,
      identifier: "PAP-411",
      issueNumber: 411,
      title: "Trace GIN index selectivity for bare key existence queries",
      status: "in_progress",
      priority: "medium",
      labelIds: [],
      labels: [],
      kvLabels: { stage: "investigating", worker: "runner-east-2" },
      updatedAt: new Date("2026-11-12T15:50:00Z"),
    }),
  },
  {
    owner: "Docs",
    issue: createIssue({
      id: "ul-task-412",
      companyId: STORY_COMPANY_ID,
      identifier: "PAP-412",
      issueNumber: 412,
      title: "Document empty-string tag convention in channels CLI reference",
      status: "todo",
      priority: "low",
      labelIds: ["cat-docs"],
      labels: INITIAL_STORY_CATALOG.filter((l) => l.id === "cat-docs"),
      kvLabels: { docs: "" },
      updatedAt: new Date("2026-11-12T14:30:00Z"),
    }),
  },
];

function StoryShell({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children: ReactNode;
}) {
  return (
    <main className="min-h-screen bg-background px-6 py-8 text-foreground sm:px-10">
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        <header className="flex flex-col gap-2 border-b border-border pb-5">
          <p className="text-xs text-muted-foreground">Paperclip · Unified labels & Asana swatches</p>
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">{detail}</p>
        </header>
        {children}
      </div>
    </main>
  );
}

function applyStoryKvMutation(
  current: Record<string, string>,
  payload: KvLabelMutationPayload,
): Record<string, string> {
  const next = { ...current };
  for (const key of payload.delete ?? []) delete next[key];
  for (const [k, v] of Object.entries(payload.set ?? {})) next[k] = v;
  return next;
}

export function OverviewAndColorPickerScene() {
  const [catalog, setCatalog] = useState<IssueLabel[]>(INITIAL_STORY_CATALOG);
  const [target, setTarget] = useState<{ key: string; value?: string; label: string; hint: string }>({
    key: "stage",
    value: "verified",
    label: "stage=verified",
    hint: "Option color",
  });

  const currentEntry = catalog.find(
    (c) =>
      (c.labelKey ?? c.name) === target.key &&
      (c.labelValue ?? undefined) === (target.value ?? undefined),
  );
  const currentSwatch: AsanaLabelSwatchId = resolveAsanaLabelSwatch(currentEntry?.color)?.id ?? "none";

  const updateSwatch = (swatchId: AsanaLabelSwatchId) => {
    setCatalog((prev) => {
      if (swatchId === "none") {
        return prev.filter((item) => item.id !== currentEntry?.id);
      }
      const hex = resolveAsanaLabelSwatch(swatchId)?.hex ?? "#6366f1";
      if (currentEntry) {
        return prev.map((item) => (item.id === currentEntry.id ? { ...item, color: hex } : item));
      }
      return [
        ...prev,
        {
          id: `cat-${target.key}-${target.value ?? "tag"}`,
          companyId: STORY_COMPANY_ID,
          name: target.value ? `${target.key}=${target.value}` : target.key,
          labelKey: target.key,
          labelValue: target.value ?? null,
          color: hex,
          createdAt: EPOCH_DATE,
          updatedAt: EPOCH_DATE,
        },
      ];
    });
  };

  const mergedSample = mergeLegacyLabelsIntoKvLabels(
    { stage: "verified", env: "staging" },
    [{ name: "Bug" }, { name: "Needs Review" }, { name: "stage" }],
  );

  return (
    <StoryShell
      title="1 · Pill anatomy & Asana-style color picker"
      detail='Tags store empty-string values in issues.kv_labels ({ "bug": "" }) alongside structured key-values ({ "stage": "verified" }). Click any pill to recolor it with the 16-swatch Asana color picker.'
    >
      <div className="grid gap-6 lg:grid-cols-12">
        <section className="flex flex-col gap-4 rounded-lg border border-border bg-card p-5 lg:col-span-7">
          <h2 className="text-sm font-semibold">Production UnifiedLabelPill variants</h2>
          <div className="flex flex-wrap items-center gap-1.5">
            {["bug", "needs-review", "security", "ui", "smoke-tested"].map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setTarget({ key, label: key, hint: "Tag color" })}
              >
                <UnifiedLabelPill labelKey={key} value="" catalog={catalog} />
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(["triage", "investigating", "verified", "blocked"] as const).map((val) => (
              <button
                key={val}
                type="button"
                onClick={() =>
                  setTarget({ key: "stage", value: val, label: `stage=${val}`, hint: "Option color" })
                }
              >
                <UnifiedLabelPill labelKey="stage" value={val} catalog={catalog} />
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <UnifiedLabelPill labelKey="env" value="staging" catalog={catalog} />
            <UnifiedLabelPill labelKey="worker" value="codex-2" catalog={catalog} />
            <UnifiedLabelPill labelKey="paperclip.source" value="sentry" catalog={catalog} />
            <UnifiedLabelPill labelKey="stage" value="verified" catalog={catalog} size="compact" />
          </div>
        </section>

        <section className="flex flex-col gap-4 rounded-lg border border-border bg-card p-5 lg:col-span-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">AsanaLabelSwatchPicker</h2>
            <UnifiedLabelPill
              labelKey={target.key}
              value={target.value ?? ""}
              catalog={catalog}
            />
          </div>
          <div className="rounded-md border border-border bg-popover p-3.5">
            <AsanaLabelSwatchPicker
              value={currentSwatch}
              targetLabel={target.label}
              scopeHint={target.hint}
              onChange={updateSwatch}
            />
          </div>
          <div className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
            {["#ef4444", "#f59e0b", "#10b981", "#6366f1"].map((hex) => (
              <span key={hex} className="inline-flex items-center gap-1 rounded-sm border border-border px-1.5 py-0.5 font-mono text-(length:--text-nano)">
                <span>{hex}</span>
                <ArrowRight className="h-2.5 w-2.5" />
                <span>{resolveAsanaLabelSwatch(hex)?.label}</span>
              </span>
            ))}
          </div>
        </section>
      </div>

      <section className="rounded-lg border border-border bg-card p-5 space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Migration collision rule: valued KV wins over bare tag</h2>
          <Badge variant="outline" className="font-mono text-xs">
            stage=&quot;verified&quot; preserved over tag &quot;stage&quot;
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {Object.entries(mergedSample).map(([k, v]) => (
            <UnifiedLabelPill key={k} labelKey={k} value={v} catalog={catalog} />
          ))}
        </div>
      </section>
    </StoryShell>
  );
}

export function PropertiesPaneTodayVsProposedScene() {
  const queryClient = useQueryClient();
  const base = storybookIssues[0]!;
  const project = storybookProjects[0]!;
  const agent = storybookAgents[0]!;

  const [issue, setIssue] = useState<Issue>(() => ({
    ...base,
    id: "issue-unified-408",
    companyId: STORY_COMPANY_ID,
    identifier: "PAP-408",
    issueNumber: 408,
    title: "Verify session token rotation under concurrent refresh",
    description:
      "Confirm refresh rotation preserves active SSE leases.\n\n```json schema=finding@1\n{\"severity\":\"low\",\"summary\":\"Rotation lock clean\"}\n```",
    projectId: project.id,
    project,
    assigneeAgentId: agent.id,
    status: "in_progress",
    displayStatus: "in_progress",
    priority: "high",
    channelId: "channel-build-auth",
    channelPath: "build/auth",
    resultSchemaRef: "finding@1",
    claimEpoch: 2,
    claimHolderProfile: "verifier-2",
    claimHolderAgentId: agent.id,
    claimLeaseExpiresAt: new Date(ACTIVE_LEASE_EXPIRES_AT),
    labelIds: ["cat-bug", "cat-needs-review"],
    labels: INITIAL_STORY_CATALOG.filter((l) => ["cat-bug", "cat-needs-review"].includes(l.id)),
    kvLabels: {
      bug: "",
      "needs-review": "",
      stage: "verified",
      env: "staging",
      worker: "codex-2",
    },
  }));

  useMemo(() => {
    const seed = <T,>(key: readonly unknown[], value: T) => {
      queryClient.setQueryDefaults(key, { queryFn: async () => value, staleTime: Infinity });
      queryClient.setQueryData(key, value);
    };
    seed(queryKeys.issues.detail(issue.id), issue);
    seed(queryKeys.issues.documents(issue.id), []);
    seed(queryKeys.issues.document(issue.id, "plan"), null);
    seed(queryKeys.issues.acceptedPlanDecompositions(issue.id), []);
    seed(queryKeys.issues.attachments(issue.id), []);
    seed(queryKeys.issues.workProducts(issue.id), []);
    seed(queryKeys.issues.workProductPullRequestRefresh(issue.id), []);
    seed(queryKeys.issues.allRecoveryActions(issue.id), []);
    seed(queryKeys.issues.comments(issue.id), { pages: [[]], pageParams: [null] });
    if (!queryClient.getQueryData(queryKeys.issues.labels(STORY_COMPANY_ID))) {
      seed(queryKeys.issues.labels(STORY_COMPANY_ID), INITIAL_STORY_CATALOG);
    }
    seed(queryKeys.agents.list(STORY_COMPANY_ID), storybookAgents);
    seed(queryKeys.agents.runtimeState(agent.id), null);
    seed(queryKeys.projects.list(STORY_COMPANY_ID), storybookProjects);
  }, [agent.id, issue, queryClient]);

  const currentCatalog =
    queryClient.getQueryData<IssueLabel[]>(queryKeys.issues.labels(STORY_COMPANY_ID)) ??
    INITIAL_STORY_CATALOG;
  const projectedTags = projectIssueTagLabelsFromCatalog(issue.kvLabels, currentCatalog);
  const tagLabels = extractTagLabelsFromKvLabels(issue.kvLabels);

  return (
    <StoryShell
      title="2 · Shipped IssueProperties with unified Labels row"
      detail="Mounts the production IssueProperties side panel. Labels and Key-values are now consolidated into one Labels row with inline value editing, a unified tag / key=value combobox, and the Asana 16-swatch color picker."
    >
      <div className="grid items-start gap-6 sm:grid-cols-2">
        <aside className="w-full max-w-80 rounded-lg border border-border bg-card/50 p-4">
          <IssueProperties
            issue={issue}
            sidePanelContentOnly
            contextUsage={null}
            leaseNowMs={FIXED_LEASE_NOW_MS}
            onUpdate={(patch) => setIssue((prev) => ({ ...prev, ...(patch as Partial<Issue>) }))}
            onUpdateKvLabels={(payload) => {
              const nextKv = applyStoryKvMutation(issue.kvLabels ?? {}, payload);
              const nextProjected = projectIssueTagLabelsFromCatalog(nextKv, currentCatalog);
              setIssue((prev) => ({
                ...prev,
                kvLabels: nextKv,
                labels: nextProjected,
                labelIds: nextProjected.map((l) => l.id),
              }));
              return { kvLabels: nextKv };
            }}
          />
        </aside>

        <div className="flex w-full max-w-96 flex-col gap-3 rounded-lg border border-border bg-muted/20 p-4">
          <div className="text-xs font-semibold">Live unified state & backwards-compat projections</div>
          <div className="space-y-1">
            <div className="text-(length:--text-nano) font-medium uppercase tracking-wide text-muted-foreground">
              issues.kv_labels (single source of truth)
            </div>
            <pre className="overflow-x-auto rounded-sm border border-border bg-background p-2 font-mono text-(length:--text-nano) leading-relaxed">
              {JSON.stringify(issue.kvLabels ?? {}, null, 2)}
            </pre>
          </div>
          <div className="space-y-1">
            <div className="text-(length:--text-nano) font-medium uppercase tracking-wide text-muted-foreground">
              Headless / CLI tagLabels
            </div>
            <pre className="overflow-x-auto rounded-sm border border-border bg-background p-2 font-mono text-(length:--text-nano)">
              {JSON.stringify(tagLabels)}
            </pre>
          </div>
          <div className="space-y-1">
            <div className="text-(length:--text-nano) font-medium uppercase tracking-wide text-muted-foreground">
              REST issue.labelIds
            </div>
            <pre className="overflow-x-auto rounded-sm border border-border bg-background p-2 font-mono text-(length:--text-nano)">
              {JSON.stringify(projectedTags.map((l) => l.id))}
            </pre>
          </div>
        </div>
      </div>
    </StoryShell>
  );
}

export function PropertiesPaneStatesScene() {
  const [emptyKv, setEmptyKv] = useState<Record<string, string>>({});
  const [denseKv, setDenseKv] = useState<Record<string, string>>({
    bug: "",
    "needs-review": "",
    security: "",
    stage: "investigating",
    env: "staging",
    tier: "canary",
    worker: "runner-us-east-1-pod-04",
    "paperclip.source": "sentry",
  });

  const [storyCatalog, setStoryCatalog] = useState<IssueLabel[]>(INITIAL_STORY_CATALOG);
  const handleStorySaveColor = (input: {
    existing?: IssueLabel;
    labelKey: string;
    labelValue: string | null;
    name: string;
    color: string;
  }): IssueLabel => {
    const saved: IssueLabel = input.existing
      ? { ...input.existing, color: input.color, updatedAt: new Date() }
      : {
          id: `story-${input.labelKey}-${input.labelValue ?? "tag"}`,
          companyId: STORY_COMPANY_ID,
          name: input.name,
          labelKey: input.labelKey,
          labelValue: input.labelValue,
          color: input.color,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
    setStoryCatalog((prev) => {
      const idx = prev.findIndex((item) => item.id === saved.id);
      if (idx !== -1) {
        const next = [...prev];
        next[idx] = saved;
        return next;
      }
      return [...prev, saved];
    });
    return saved;
  };

  return (
    <StoryShell
      title="3 · Properties pane states (Empty, Dense, Read-only)"
      detail="Demonstrates the production IssueUnifiedLabelsRow across empty tasks (always clickable), dense multi-agent workflow tasks with reserved system labels, and read-only viewers."
    >
      <div className="grid items-start gap-6 md:grid-cols-3">
        <div className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Empty state
          </h2>
          <div className="rounded-lg border border-border bg-card/50 p-4">
            <PropertySection title="Work" first>
              <IssueUnifiedLabelsRow
                issue={{ id: "empty-issue", kvLabels: emptyKv, labels: [], labelIds: [] }}
                companyId={STORY_COMPANY_ID}
                catalog={storyCatalog}
                onSaveLabelColor={handleStorySaveColor}
                onUpdateKvLabels={(p) => {
                  const next = applyStoryKvMutation(emptyKv, p);
                  setEmptyKv(next);
                  return { kvLabels: next };
                }}
              />
            </PropertySection>
          </div>
        </div>

        <div className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Dense workflow + reserved key
          </h2>
          <div className="rounded-lg border border-border bg-card/50 p-4">
            <PropertySection title="Work" first>
              <IssueUnifiedLabelsRow
                issue={{ id: "dense-issue", kvLabels: denseKv, labels: [], labelIds: [] }}
                companyId={STORY_COMPANY_ID}
                catalog={storyCatalog}
                onSaveLabelColor={handleStorySaveColor}
                onUpdateKvLabels={(p) => {
                  const next = applyStoryKvMutation(denseKv, p);
                  setDenseKv(next);
                  return { kvLabels: next };
                }}
              />
            </PropertySection>
          </div>
        </div>

        <div className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Read-only viewer (canEdit=false)
          </h2>
          <div className="rounded-lg border border-border bg-card/50 p-4">
            <PropertySection title="Work" first>
              <IssueUnifiedLabelsRow
                issue={{
                  id: "ro-issue",
                  kvLabels: { security: "", stage: "blocked", env: "prod", "paperclip.source": "sentry" },
                  labels: [],
                  labelIds: [],
                }}
                companyId={STORY_COMPANY_ID}
                catalog={INITIAL_STORY_CATALOG}
                canEdit={false}
              />
            </PropertySection>
          </div>
        </div>
      </div>
    </StoryShell>
  );
}

export function TaskListAndColumnsScene() {
  const [density, setDensity] = useState<IssueRowDensity>("comfortable");
  const [maxVisible, setMaxVisible] = useState(2);

  return (
    <StoryShell
      title="4 · Task list & Labels column"
      detail="Mounts IssueRow and UnifiedRowLabelsCell across 44px Comfortable and 32px Compact densities, showing mixed tags, colored key-value pills, and +N overflow badges."
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/30 p-0.5">
          {(["comfortable", "compact"] as const).map((d) => (
            <Button
              key={d}
              type="button"
              variant={density === d ? "secondary" : "ghost"}
              size="sm"
              className="h-7 text-xs capitalize"
              onClick={() => setDensity(d)}
            >
              {d} ({d === "comfortable" ? "44px" : "32px"})
            </Button>
          ))}
        </div>
        <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
          <span>Visible pills:</span>
          {[2, 3].map((n) => (
            <Button
              key={n}
              type="button"
              variant={maxVisible === n ? "secondary" : "outline"}
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => setMaxVisible(n)}
            >
              {n}
            </Button>
          ))}
        </div>
      </div>

      <section className="overflow-hidden rounded-lg border border-border bg-card">
        <TaskRowGroup>
          {COLLECTION_ISSUES.map((item) => (
            <IssueRow
              key={item.issue.id}
              issue={item.issue}
              presentation="task"
              appearance="refreshed"
              density={density}
              unreadState={item.issue.issueNumber === 408 ? "visible" : "hidden"}
              metadata={
                <div className="flex items-center gap-6">
                  <div className="w-56 min-w-0">
                    <UnifiedRowLabelsCell
                      issue={item.issue}
                      catalog={INITIAL_STORY_CATALOG}
                      maxVisible={maxVisible}
                    />
                  </div>
                  <span className="block w-20 truncate text-right text-xs text-muted-foreground">
                    {item.owner}
                  </span>
                </div>
              }
            />
          ))}
        </TaskRowGroup>
      </section>
    </StoryShell>
  );
}

export function FilteringAndSearchScene() {
  const [filterState, setFilterState] = useState<IssueFilterState>(() => ({
    ...defaultIssueFilterState,
    labels: ["stage=verified", "stage=blocked"],
  }));

  const allIssues = useMemo(() => COLLECTION_ISSUES.map((item) => item.issue), []);
  const matched = useMemo(
    () => applyIssueFilters(allIssues, filterState, "user-board", true),
    [allIssues, filterState],
  );
  const activeCount = countActiveIssueFilters(filterState);

  return (
    <StoryShell
      title="5 · Production IssueFilterPanel & KV expressions"
      detail="Mounts the shipped IssueFilterPanel alongside a live-filtered task list. Check colored tags, structured key=value options, or type a custom channel expression like stage=triage|verified into the Label search input."
    >
      <div className="space-y-4">
        <div className="rounded-lg border border-border bg-popover p-3 shadow-xs">
          <IssueFilterPanel
            state={filterState}
            onChange={(patch) => setFilterState((prev) => ({ ...prev, ...patch }))}
            onClear={() => setFilterState(defaultIssueFilterState)}
            activeFilterCount={activeCount}
            labels={INITIAL_STORY_CATALOG}
            agents={storybookAgents}
            projects={storybookProjects}
          />
        </div>

        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <div className="border-b border-border bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
            Showing {matched.length} of {allIssues.length} tasks
          </div>
          <TaskRowGroup>
            {matched.map((issue) => (
              <IssueRow
                key={issue.id}
                issue={issue}
                presentation="task"
                appearance="refreshed"
                density="comfortable"
                metadata={
                  <UnifiedRowLabelsCell
                    issue={issue}
                    catalog={INITIAL_STORY_CATALOG}
                    maxVisible={3}
                  />
                }
              />
            ))}
          </TaskRowGroup>
        </div>
      </div>
    </StoryShell>
  );
}

export function ConversationAndCommentsScene() {
  const schemaBlock = {
    schema: "finding",
    version: 1,
    data: {
      severity: "low",
      summary: "Concurrent token refresh holds single lease epoch without race.",
    },
  };

  return (
    <StoryShell
      title="6 · Task conversation & structured comment metadata"
      detail="Mounts the shipped CommentKvLabelsBar alongside SchemaBlockCard, rendering comment tags (empty-string values) and colored key=value verdicts with the unified pill design."
    >
      <article className="max-w-2xl rounded-lg border border-border bg-card p-4 space-y-2.5">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <ActorProfileIdentity
            attribution={{
              profile: "verifier-2",
              viaUserLabel: null,
              isEphemeralProfile: true,
            }}
          />
          <span>2m ago</span>
        </div>
        <MarkdownBody className="text-sm">
          Completed rotation stress run across 32 concurrent workers. No stale refresh leases observed.
        </MarkdownBody>
        <SchemaBlockCard block={schemaBlock} />
        <CommentKvLabelsBar
          kvLabels={{
            "smoke-tested": "",
            verdict: "pass",
            stage: "verified",
            env: "staging",
          }}
          catalog={INITIAL_STORY_CATALOG}
        />
      </article>
    </StoryShell>
  );
}

import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { RecordViewLayout } from "@paperclipai/shared";
import {
  ArrowLeft,
  CalendarClock,
  Check,
  ChevronDown,
  Copy,
  Database,
  Globe,
  History,
  ListChecks,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Play,
  ScrollText,
  Zap,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { DesignPageShell } from "../../support/DesignPageShell";
import { DesignSidebar } from "@/components/DesignSidebar";
import { InlineEntitySelector } from "@/components/InlineEntitySelector";
import { MarkdownBody } from "@/components/MarkdownBody";
import { RecordDatabaseViewTabs } from "@/components/records/RecordDatabaseDialogs";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { StatusGlyph } from "@/components/StatusGlyph";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FlyoutAppearanceProvider } from "@/components/ui/flyout-appearance";
import { Input } from "@/components/ui/input";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { DesignProposalAccess } from "../../support/design-proposals/DesignProposalAccess";
import { recentTasks } from "../../support/design-proposals/task-page-data";
import {
  companySkillCatalog,
  coordinatedRecords,
  coordinationAgents,
  coordinationProjects,
  extractReferencedSkillSlugs,
  getCoordinationAgent,
  responsibilityScenarios,
  reusableRequirementsCatalog,
  type ConfiguredDatabaseView,
  type CoordinatedRecordFixture,
  type DatabaseRowPreview,
  type LinkedDatabaseItem,
  type PendingHumanReviewItem,
  type PrimaryAgentChatMessage,
  type RecordChecklistAttachment,
  type ResponsibilityCoordinationScenario,
  type ResponsibilityRoutineItem,
  type ReusableRequirementItem,
} from "../../support/design-proposals/workflow-coordination/coordination-data";
import {
  AskPrimaryAgentInput,
  PrimaryAgentChatBanner,
  PrimaryAgentChatDrawer,
  ProductionMarkdownEditorSection,
  ResizableSlideOverDrawer,
  RuleSegmentsLine,
  SkillNameChip,
} from "../../support/design-proposals/workflow-coordination/coordination-shared";
import { RecordCoordinationPane } from "./record-plan-and-reviews.stories";
import { RequirementPageBody, RequirementQuickPopover } from "./requirement-page.stories";

function Field({ label, children, action }: { label: string; children: ReactNode; action?: ReactNode }) {
  const headingId = useId();
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-labelledby={headingId}>
      <div className="flex items-center justify-between gap-2">
        <h2 id={headingId} className="text-sm text-muted-foreground">
          {label}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

const rowButtonClass =
  "group -mx-2 flex min-w-0 items-start gap-2.5 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function TriggerGlyph({ kind }: { kind: ResponsibilityRoutineItem["triggerKind"] }) {
  if (kind === "schedule") {
    return <CalendarClock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  return <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function laneGroupStatus(group: "not_started" | "active" | "done" | "cancelled"): string {
  switch (group) {
    case "done":
      return "done";
    case "active":
      return "in_progress";
    case "cancelled":
      return "cancelled";
    default:
      return "todo";
  }
}

function splitMarkdownPreview(markdown: string): { preview: string; truncated: boolean } {
  const blocks = markdown.trim().split(/\n\n+/);
  if (blocks.length <= 2) return { preview: markdown, truncated: false };
  return { preview: blocks.slice(0, 2).join("\n\n"), truncated: true };
}

function synthesizeRecordFixtureFromRow(
  db: LinkedDatabaseItem,
  row: DatabaseRowPreview,
  attachedRequirements: readonly ReusableRequirementItem[],
): CoordinatedRecordFixture {
  const checklist: RecordChecklistAttachment[] =
    attachedRequirements.length > 0
      ? attachedRequirements.map((req, idx) => ({
          id: `rreq-synth-${row.id}-${req.id}`,
          requirementId: req.id,
          title: req.title,
          kind: req.kind,
          strength: req.strength,
          outcome: idx < row.requirementsMet ? "met" : "unmet",
          reviewPhase: req.kind === "quality" ? (idx < row.requirementsMet ? "approved" : "pending_review") : undefined,
          databaseName: db.name,
          databasePath: db.path,
          humanCondition: req.humanRuleSummary,
          structuredRule: req.structuredRule,
          guidanceMarkdown: req.guidanceMarkdown,
          reviewerLabel: req.reviewerLabel,
          sourceResponsibility: req.ownerResponsibilityTitle,
        }))
      : [
          {
            id: `rreq-synth-default-${row.id}`,
            requirementId: `req-ready-${db.id}`,
            title: `${db.singularName} verified and ready`,
            kind: "state",
            strength: "required",
            outcome: row.requirementsMet >= row.requirementsTotal && row.requirementsTotal > 0 ? "met" : "unmet",
            databaseName: db.name,
            databasePath: db.path,
            humanCondition: "Verified against responsibility standards.",
            structuredRule: {
              gateLine: [
                { kind: "text", text: "Applies to" },
                { kind: "record", label: db.singularName, path: db.path },
              ],
              conditionLines: [[{ kind: "text", text: "Deliverable output verified" }]],
            },
            guidanceMarkdown: `Confirm ${row.title} satisfies current standards.`,
          },
        ];

  return {
    id: row.id,
    databaseId: db.id,
    databaseName: db.name,
    databasePath: db.path,
    recordKey: row.recordKey,
    title: row.title,
    status: row.statusKey,
    statusOptions: db.statusLanes,
    properties: [
      { key: "details", label: "Scope", kind: "text", displayValue: row.secondaryLabel },
      { key: "target", label: "Target / status", kind: "date", displayValue: row.ownerOrDateLabel },
    ],
    bodyRevision: 1,
    markdownBody: `## ${row.title}\n\nTracked in \`${db.path}\` (${row.secondaryLabel}).`,
    checklist,
    linkedTasks: [],
  };
}

/**
 * Single-column Routine inspector inside the slide-over drawer (and expandable
 * two-column full-page view), modeled directly on Paperclip's RoutinePage & RoutineEditDialog:
 * - Zero duplicate header inside the drawer
 * - Single-line Status toggle
 * - "When this runs" (visual trigger tokens + clean Ask Maia prompt)
 * - Rich InlineEntitySelector for Default agent and Project
 * - Compact tooltipped "Skills used" chips extracted from `/skill` calls in Instructions
 * - Instructions edited with Paperclip's production MarkdownEditor
 * - History of recent tasks created by this routine
 */
function RoutineInspectorPane({
  routine,
  responsibilityId,
  responsibilityTitle,
  areaTitle,
  responsibilityActive,
  mode,
  onBack,
  onUpdate,
  onRunNow,
  onSendToPrimaryChat,
}: {
  routine: ResponsibilityRoutineItem;
  responsibilityId: string;
  responsibilityTitle: string;
  areaTitle: string;
  responsibilityActive: boolean;
  mode: "drawer" | "page";
  onBack?: () => void;
  onUpdate: (patch: Partial<ResponsibilityRoutineItem>) => void;
  onRunNow: () => void;
  onSendToPrimaryChat: (message: PrimaryAgentChatMessage) => void;
}) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(routine.title);
  const [editingInstructions, setEditingInstructions] = useState(false);

  useEffect(() => {
    setTitleDraft(routine.title);
    setEditingTitle(false);
    setEditingInstructions(false);
  }, [routine.id, routine.title]);

  const agent = getCoordinationAgent(routine.agentId);
  const extractedSlugs = useMemo(
    () => extractReferencedSkillSlugs(routine.instructions),
    [routine.instructions],
  );

  const selectableAgents = useMemo(
    () => coordinationAgents.filter((entry) => !entry.isPrimary),
    [],
  );
  const agentById = useMemo(
    () => new Map(selectableAgents.map((entry) => [entry.id, entry])),
    [selectableAgents],
  );
  const projectById = useMemo(
    () => new Map(coordinationProjects.map((proj) => [proj.id, proj])),
    [],
  );

  const metadataColumn = (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        {onBack && mode === "page" ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="-ml-2 w-fit text-muted-foreground"
            onClick={onBack}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to {responsibilityTitle}</span>
          </Button>
        ) : null}

        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-col">
            {editingTitle ? (
              <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (titleDraft.trim()) onUpdate({ title: titleDraft.trim() });
                  setEditingTitle(false);
                }}
              >
                <Input
                  value={titleDraft}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  aria-label="Routine title"
                  autoFocus
                  className="text-base font-semibold md:text-lg"
                />
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditingTitle(false)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm">
                  Save
                </Button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setTitleDraft(routine.title);
                  setEditingTitle(true);
                }}
                className="-mx-1.5 flex w-fit max-w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xl font-semibold hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="text-balance">{routine.title}</span>
                <Pencil className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-60" aria-hidden="true" />
              </button>
            )}
          </div>

          <Button type="button" variant="outline" size="sm" onClick={onRunNow} className="shrink-0">
            <Play className="h-3.5 w-3.5" />
            <span>Run now</span>
          </Button>
        </div>
      </div>

      {/* Single-line Status row */}
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-muted-foreground">Status</span>
        <div className="flex items-center gap-2.5">
          <span className="text-xs text-muted-foreground">{routine.nextOrLastRunSummary}</span>
          <ToggleSwitch
            checked={routine.active}
            onCheckedChange={(checked) => onUpdate({ active: checked })}
            aria-label={routine.active ? `Pause ${routine.title}` : `Turn on ${routine.title}`}
          />
          <span className={cn("text-sm font-medium", (!routine.active || !responsibilityActive) && "text-muted-foreground")}>
            {!responsibilityActive ? "Paused by responsibility" : routine.active ? "Active" : "Paused"}
          </span>
        </div>
      </div>

      {/* Unified "When this runs" card for every routine */}
      <Field label="When this runs">
        <div className="flex flex-col gap-3 rounded-lg border border-border/80 bg-muted/30 p-3">
          <div className="flex items-start gap-2">
            <TriggerGlyph kind={routine.triggerKind} />
            <RuleSegmentsLine segments={routine.whenThisRunsSegments} />
          </div>

          <AskPrimaryAgentInput
            compact
            placeholder="Ask Maia to change schedule, database stage trigger, or batching…"
            ariaLabel="Ask Primary Agent to change when this routine runs"
            target={{
              targetBadge: `routine:${routine.id} · resp:${responsibilityId}`,
              contextLines: [
                `target_type: routine_trigger`,
                `routine_id: ${routine.id}`,
                `routine_title: "${routine.title}"`,
                `responsibility_id: ${responsibilityId} ("${responsibilityTitle}")`,
                `trigger_kind: ${routine.triggerKind}`,
                ...(routine.triggerDatabasePath ? [`watch_database: ${routine.triggerDatabasePath}`] : []),
                ...(routine.batchLabel ? [`batch_window: ${routine.batchLabel}`] : []),
                `current_trigger: ${routine.triggerSummary}`,
              ],
            }}
            onSendToPrimaryChat={onSendToPrimaryChat}
          />
        </div>
      </Field>

      {/* Rich InlineEntitySelectors matching RoutineEditDialog */}
      <div className="flex flex-col gap-3 border-y border-border/60 py-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">Default agent</span>
          <InlineEntitySelector
            value={routine.agentId}
            options={selectableAgents.map((entry) => ({
              id: entry.id,
              label: entry.name,
              searchText: `${entry.name} ${entry.role}`,
            }))}
            placeholder="Choose an agent"
            noneLabel="No default agent"
            hideNone
            searchPlaceholder="Search agents…"
            emptyMessage="No agents found."
            disablePortal
            openOnFocus={false}
            className="h-8 w-56 justify-start"
            onChange={(nextAgentId) => {
              if (nextAgentId) onUpdate({ agentId: nextAgentId });
            }}
            renderTriggerValue={(option) => {
              const selected = option ? agentById.get(option.id) : agent;
              return selected ? (
                <>
                  <AgentAvatar agent={selected} size={20} className="shrink-0" />
                  <span className="truncate">{selected.name}</span>
                </>
              ) : (
                <span className="text-muted-foreground">Choose an agent</span>
              );
            }}
            renderOption={(option) => {
              const item = agentById.get(option.id);
              return (
                <>
                  {item ? <AgentAvatar agent={item} size={20} className="shrink-0" /> : null}
                  <span className="truncate">{option.label}</span>
                </>
              );
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">Project</span>
          <InlineEntitySelector
            value={routine.projectLabel ?? ""}
            options={coordinationProjects.map((proj) => ({ id: proj.id, label: proj.name }))}
            placeholder="No project"
            noneLabel="No project"
            searchPlaceholder="Search projects…"
            emptyMessage="No projects found."
            disablePortal
            openOnFocus={false}
            className="h-8 w-56 justify-start"
            onChange={(nextProjectId) => onUpdate({ projectLabel: nextProjectId || null })}
            renderTriggerValue={(option) => {
              const selectedProject = option ? projectById.get(option.id) : null;
              return selectedProject ? (
                <>
                  <span
                    className="h-3.5 w-3.5 shrink-0 rounded-sm"
                    style={{ backgroundColor: selectedProject.color ?? "var(--project-none)" }}
                    aria-hidden="true"
                  />
                  <span className="truncate">{selectedProject.name}</span>
                </>
              ) : (
                <span className="text-muted-foreground">No project</span>
              );
            }}
            renderOption={(option) => {
              const proj = projectById.get(option.id);
              return (
                <>
                  {proj ? (
                    <span
                      className="h-3.5 w-3.5 shrink-0 rounded-sm"
                      style={{ backgroundColor: proj.color ?? "var(--project-none)" }}
                      aria-hidden="true"
                    />
                  ) : null}
                  <span className="truncate">{option.label}</span>
                </>
              );
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">Responsibility</span>
          <div className="flex items-baseline gap-1.5 text-sm">
            <span className="font-medium">{responsibilityTitle}</span>
            <span className="text-xs text-muted-foreground">· {areaTitle}</span>
          </div>
        </div>
      </div>

      {/* Compact tooltipped skill chips extracted from `/skill-name` calls in Instructions */}
      {extractedSlugs.length > 0 ? (
        <Field label="Skills used">
          <div className="flex flex-wrap gap-1.5">
            {extractedSlugs.map((slug) => (
              <SkillNameChip key={slug} slug={slug} />
            ))}
          </div>
        </Field>
      ) : null}
    </div>
  );

  const instructionsAndHistoryColumn = (
    <div className="flex min-w-0 flex-col gap-6">
      <Field
        label="Instructions"
        action={
          editingInstructions ? null : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={() => setEditingInstructions(true)}
            >
              <Pencil className="h-3 w-3" />
              Edit
            </Button>
          )
        }
      >
        <ProductionMarkdownEditorSection
          value={routine.instructions}
          ariaLabel="Routine instructions Markdown"
          saveLabel="Save instructions"
          editing={editingInstructions}
          onEditingChange={setEditingInstructions}
          minHeightClass="min-h-40"
          onSave={(nextMarkdown) => onUpdate({ instructions: nextMarkdown })}
        />
      </Field>

      <Field label="History">
        {routine.recentTasks.length === 0 ? (
          <p className="py-1 text-sm text-muted-foreground">No tasks yet. Each run creates a task here.</p>
        ) : (
          <div className="flex flex-col gap-1">
            {routine.recentTasks.map((task) => (
              <div
                key={task.id}
                className="-mx-2 flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/40"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="shrink-0 font-mono text-muted-foreground">{task.identifier}</span>
                  <IssueStatusBadge status={task.status} />
                  <span className="min-w-0 truncate font-medium text-foreground">{task.title}</span>
                </div>
                <span className="shrink-0 text-muted-foreground">{task.ranAgo}</span>
              </div>
            ))}
          </div>
        )}
      </Field>
    </div>
  );

  if (mode === "page") {
    return (
      <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-x-12 gap-y-10 px-4 py-8 md:px-8 lg:grid-cols-5">
        <div className="lg:col-span-2">{metadataColumn}</div>
        <div className="lg:col-span-3">{instructionsAndHistoryColumn}</div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {metadataColumn}
      <div className="border-t border-border/60 pt-5">{instructionsAndHistoryColumn}</div>
    </div>
  );
}

/**
 * Database view rendered inside the persistent resizable slide-over drawer (or full page)
 * 1:1 with RecordDatabaseDetail:
 * - Zero duplicate header inside the drawer
 * - Configured saved views rendered via RecordDatabaseViewTabs (no ad-hoc New Campaign button)
 * - Per-line Requirements section with an agent prompt box to add or edit requirements
 */
function DatabaseInspectorPane({
  database,
  recordsMap,
  databaseRequirements,
  mode,
  onBack,
  onSelectRecordRow,
  onUpdateRequirement,
  onOpenRequirementPage,
  onSendToPrimaryChat,
}: {
  database: LinkedDatabaseItem;
  recordsMap: Record<string, CoordinatedRecordFixture>;
  databaseRequirements: readonly ReusableRequirementItem[];
  mode: "drawer" | "page";
  onBack?: () => void;
  onSelectRecordRow: (row: DatabaseRowPreview) => void;
  onUpdateRequirement: (requirementId: string, patch: Partial<ReusableRequirementItem>) => void;
  onOpenRequirementPage: (requirementId: string) => void;
  onSendToPrimaryChat: (message: PrimaryAgentChatMessage) => void;
}) {
  const [selectedViewId, setSelectedViewId] = useState<string>(
    () => database.savedViews[0]?.id ?? "__table__",
  );
  const [fallbackLayout, setFallbackLayout] = useState<RecordViewLayout>(
    () => database.savedViews[0]?.layout ?? "table",
  );

  useEffect(() => {
    setSelectedViewId(database.savedViews[0]?.id ?? "__table__");
    setFallbackLayout(database.savedViews[0]?.layout ?? "table");
  }, [database.id, database.savedViews]);

  const activeSavedView: ConfiguredDatabaseView | null = useMemo(
    () => database.savedViews.find((v) => v.id === selectedViewId) ?? null,
    [database.savedViews, selectedViewId],
  );

  const currentLayout: RecordViewLayout = activeSavedView?.layout ?? fallbackLayout;

  const resolvedRows = useMemo(() => {
    const allRows = database.rows.map((row) => {
      const live = row.fullRecordId ? recordsMap[row.fullRecordId] : recordsMap[row.id];
      if (!live) return row;
      const statusOption = live.statusOptions.find((opt) => opt.key === live.status);
      const met = live.checklist.filter(
        (item) => item.outcome === "met" || item.outcome === "waived" || item.outcome === "not_applicable",
      ).length;
      return {
        ...row,
        title: live.title,
        statusKey: live.status,
        statusLabel: statusOption?.label ?? row.statusLabel,
        statusGroup: statusOption?.group ?? row.statusGroup,
        requirementsMet: met,
        requirementsTotal: live.checklist.length,
      };
    });

    if (activeSavedView?.filterStatusKeys && activeSavedView.filterStatusKeys.length > 0) {
      const allowed = new Set(activeSavedView.filterStatusKeys);
      return allRows.filter((row) => allowed.has(row.statusKey));
    }
    return allRows;
  }, [activeSavedView, database.rows, recordsMap]);

  return (
    <div className={cn("flex flex-col gap-5", mode === "page" && "mx-auto w-full max-w-6xl px-4 py-8 md:px-8")}>
      <div className="flex flex-col gap-1.5">
        {onBack && mode === "page" ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="-ml-2 w-fit text-muted-foreground"
            onClick={onBack}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back</span>
          </Button>
        ) : null}

        {mode === "page" ? (
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <Database className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{database.path}</span>
            {database.sharedWith ? <span>· {database.sharedWith}</span> : null}
          </div>
        ) : null}

        <div className="flex items-baseline gap-2.5">
          <h2 className="text-xl font-semibold tracking-tight text-foreground">{database.name}</h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {resolvedRows.length} {resolvedRows.length === 1 ? database.singularName.toLowerCase() : "records"}
          </span>
        </div>

        <p className="text-sm text-muted-foreground">{database.description}</p>
      </div>

      {/* 1:1 configured saved views from RecordDatabaseViewTabs */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <RecordDatabaseViewTabs
          savedViews={database.savedViews}
          activeSavedView={activeSavedView}
          currentLayout={currentLayout}
          canManageSchema={false}
          onSelectSavedView={(view) => {
            setSelectedViewId(view.id);
            setFallbackLayout(view.layout);
          }}
          onSelectFallbackLayout={(layout) => {
            setSelectedViewId(`__${layout}__`);
            setFallbackLayout(layout);
          }}
          onAddView={() => {}}
        />
      </div>

      {currentLayout === "table" ? (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-left text-sm" aria-label={`${database.name} records table`}>
            <thead className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{database.singularName}</th>
                <th className="whitespace-nowrap px-3 py-2 font-medium">Stage</th>
                <th className="px-3 py-2 font-medium">Details</th>
                <th className="whitespace-nowrap px-3 py-2 font-medium">Target</th>
                <th className="whitespace-nowrap px-3 py-2 text-right font-medium">Plan</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {resolvedRows.map((row) => {
                const allMet = row.requirementsTotal > 0 && row.requirementsMet >= row.requirementsTotal;
                return (
                  <tr
                    key={row.id}
                    data-testid={`database-row-${row.id}`}
                    onClick={() => onSelectRecordRow(row)}
                    className="cursor-pointer transition-colors hover:bg-accent/40"
                  >
                    <td className="px-3 py-2.5">
                      <div className="flex flex-col">
                        <span className="font-medium text-foreground">{row.title}</span>
                        <span className="font-mono text-xs text-muted-foreground">{row.recordKey}</span>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5">
                      <span className="inline-flex items-center gap-1.5 rounded border border-border bg-background px-2 py-0.5 text-xs font-medium">
                        <StatusGlyph status={laneGroupStatus(row.statusGroup)} size="sm" />
                        <span>{row.statusLabel}</span>
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted-foreground">{row.secondaryLabel}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-xs text-muted-foreground">
                      {row.ownerOrDateLabel}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      <span className="inline-flex items-center justify-end gap-1.5 text-xs tabular-nums text-muted-foreground">
                        <StatusGlyph status={allMet ? "done" : "in_progress"} size="sm" />
                        <span>
                          {row.requirementsMet}/{row.requirementsTotal} met
                        </span>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {database.statusLanes.map((lane) => {
            const laneRows = resolvedRows.filter((row) => row.statusKey === lane.key);
            return (
              <div key={lane.key} className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/20 p-2.5">
                <div className="flex items-center justify-between gap-2 px-1">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <StatusGlyph status={laneGroupStatus(lane.group)} size="sm" />
                    <span>{lane.label}</span>
                  </span>
                  <span className="text-xs tabular-nums text-muted-foreground">{laneRows.length}</span>
                </div>
                {laneRows.length === 0 ? (
                  <p className="px-1 py-3 text-xs text-muted-foreground">No records</p>
                ) : (
                  laneRows.map((row) => (
                    <button
                      key={row.id}
                      type="button"
                      onClick={() => onSelectRecordRow(row)}
                      className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-2.5 text-left transition-colors hover:bg-accent/40"
                    >
                      <span className="text-sm font-medium text-foreground">{row.title}</span>
                      <span className="text-xs text-muted-foreground">{row.secondaryLabel}</span>
                      <div className="flex items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
                        <span>{row.ownerOrDateLabel}</span>
                        <span className="tabular-nums">
                          {row.requirementsMet}/{row.requirementsTotal} met
                        </span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Per-line Requirements on this Database + Agent prompt box */}
      <Field label="Requirements">
        <div className="flex flex-col gap-2.5 border-t border-border/60 pt-3">
          {databaseRequirements.length > 0 ? (
            <div className="flex flex-col">
              {databaseRequirements.map((req) => (
                <RequirementQuickPopover
                  key={req.id}
                  requirement={req}
                  onUpdate={(patch) => onUpdateRequirement(req.id, patch)}
                  onOpenFullPage={() => onOpenRequirementPage(req.id)}
                  onSendToPrimaryChat={onSendToPrimaryChat}
                  trigger={
                    <button
                      type="button"
                      className={rowButtonClass}
                      aria-label={`Inspect database requirement: ${req.title}`}
                    >
                      <ListChecks className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate font-medium text-foreground">{req.title}</span>
                        <span className="truncate text-xs text-muted-foreground">{req.humanRuleSummary}</span>
                      </div>
                      <span className="mt-0.5 shrink-0 text-xs capitalize text-muted-foreground">{req.strength}</span>
                    </button>
                  }
                />
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No standing requirements configured on {database.name} yet.</p>
          )}

          <AskPrimaryAgentInput
            compact
            placeholder={`Ask Maia to add or edit requirements on ${database.name}…`}
            ariaLabel={`Ask Primary Agent to edit requirements on ${database.name}`}
            target={{
              targetBadge: `database:${database.path}`,
              contextLines: [
                `target_type: database_requirements`,
                `database_id: ${database.id}`,
                `database_path: ${database.path} ("${database.name}")`,
                `existing_requirements: ${databaseRequirements.map((r) => r.id).join(", ") || "none"}`,
              ],
            }}
            onSendToPrimaryChat={onSendToPrimaryChat}
          />
        </div>
      </Field>
    </div>
  );
}

interface AggregatedSkillChip {
  slug: string;
  tooltip: string;
}

export interface ResponsibilityCoordinationPreviewProps {
  scenario?: ResponsibilityCoordinationScenario["id"];
  defaultOpenRoutineId?: string | null;
  defaultOpenDatabaseId?: string | null;
  defaultOpenRecordId?: string | null;
  defaultOpenRequirementId?: string | null;
  defaultFullPageRequirementId?: string | null;
  defaultEditingStandards?: boolean;
  shell?: boolean;
}

type ActiveSlideDrawer =
  | { kind: "routine"; routineId: string }
  | { kind: "database"; databaseId: string }
  | { kind: "record"; recordId: string; returnToDatabaseId?: string | null };

type FullPageSubView =
  | { kind: "routine"; routineId: string }
  | { kind: "database"; databaseId: string }
  | { kind: "record"; recordId: string }
  | { kind: "requirement"; requirementId: string };

export function ResponsibilityCoordinationPreview({
  scenario = "featureLaunches",
  defaultOpenRoutineId = null,
  defaultOpenDatabaseId = null,
  defaultOpenRecordId = null,
  defaultOpenRequirementId = null,
  defaultFullPageRequirementId = null,
  defaultEditingStandards = false,
  shell = true,
}: ResponsibilityCoordinationPreviewProps) {
  const [state, setState] = useState<ResponsibilityCoordinationScenario>(() =>
    structuredClone(responsibilityScenarios[scenario]),
  );
  const [recordsMap, setRecordsMap] = useState<Record<string, CoordinatedRecordFixture>>(() =>
    structuredClone(coordinatedRecords),
  );
  const [requirementsCatalog, setRequirementsCatalog] = useState<Record<string, ReusableRequirementItem>>(() =>
    structuredClone(reusableRequirementsCatalog),
  );

  const [activeDrawer, setActiveDrawer] = useState<ActiveSlideDrawer | null>(() => {
    if (defaultOpenRoutineId) return { kind: "routine", routineId: defaultOpenRoutineId };
    if (defaultOpenDatabaseId) return { kind: "database", databaseId: defaultOpenDatabaseId };
    if (defaultOpenRecordId) return { kind: "record", recordId: defaultOpenRecordId };
    return null;
  });

  // Single shared drawer width preserved across every navigation (Database -> Record -> Back -> Routine)
  const [drawerWidth, setDrawerWidth] = useState(680);

  const [fullPageView, setFullPageView] = useState<FullPageSubView | null>(() =>
    defaultFullPageRequirementId ? { kind: "requirement", requirementId: defaultFullPageRequirementId } : null,
  );

  const [standardsExpanded, setStandardsExpanded] = useState(false);
  const [editingStandards, setEditingStandards] = useState(defaultEditingStandards);
  const [copiedStandards, setCopiedStandards] = useState(false);
  const [showCompletedTasks, setShowCompletedTasks] = useState(false);

  const [chatMessages, setChatMessages] = useState<PrimaryAgentChatMessage[]>([]);
  const [chatDrawerOpen, setChatDrawerOpen] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const openTasks = useMemo(
    () => state.tasks.filter((task) => task.status !== "done" && task.status !== "cancelled"),
    [state.tasks],
  );
  const completedTasks = useMemo(
    () => state.tasks.filter((task) => task.status === "done" || task.status === "cancelled"),
    [state.tasks],
  );

  const { preview: standardsPreview, truncated: standardsTruncated } = useMemo(
    () => splitMarkdownPreview(state.standardsMarkdown),
    [state.standardsMarkdown],
  );

  // Aggregate skills strictly from Routine instructions (and Standards) — compact chips with hover tooltips
  const aggregatedSkills = useMemo<AggregatedSkillChip[]>(() => {
    const standardsSet = new Set(extractReferencedSkillSlugs(state.standardsMarkdown));
    const routineMap = new Map<string, string[]>();

    for (const routine of state.routines) {
      for (const slug of extractReferencedSkillSlugs(routine.instructions)) {
        const list = routineMap.get(slug) ?? [];
        list.push(routine.title);
        routineMap.set(slug, list);
      }
    }

    const orderedSlugs = new Set<string>([
      ...Array.from(routineMap.keys()),
      ...Array.from(standardsSet),
    ]);

    return Array.from(orderedSlugs).map((slug) => {
      const catalogItem = companySkillCatalog.find((entry) => entry.slug === slug);
      const routinesUsing = routineMap.get(slug) ?? [];
      const inStandards = standardsSet.has(slug);

      const whereParts: string[] = [];
      if (routinesUsing.length > 0) {
        whereParts.push(`Used in: ${routinesUsing.join(", ")}`);
      }
      if (inStandards) {
        whereParts.push("Referenced in Standards");
      }

      const tagline = catalogItem?.tagline ?? "Workspace agent skill";
      return {
        slug,
        tooltip: whereParts.length > 0 ? `${tagline} · ${whereParts.join(" · ")}` : tagline,
      };
    });
  }, [state.routines, state.standardsMarkdown]);

  const handleSendToPrimary = (message: PrimaryAgentChatMessage) => {
    setChatMessages((current) => [...current, message]);
  };

  const updateRequirementEverywhere = (requirementId: string, patch: Partial<ReusableRequirementItem>) => {
    setRequirementsCatalog((current) =>
      current[requirementId]
        ? { ...current, [requirementId]: { ...current[requirementId]!, ...patch } }
        : current,
    );
    setState((current) => ({
      ...current,
      requirements: current.requirements.map((req) => (req.id === requirementId ? { ...req, ...patch } : req)),
    }));
  };

  const updateRoutine = (routineId: string, patch: Partial<ResponsibilityRoutineItem>) => {
    setState((current) => ({
      ...current,
      routines: current.routines.map((entry) => (entry.id === routineId ? { ...entry, ...patch } : entry)),
    }));
  };

  const ensureRecordLoadedAndOpen = (
    database: LinkedDatabaseItem,
    row: DatabaseRowPreview,
    returnToDatabaseId?: string | null,
  ) => {
    const targetRecordId = row.fullRecordId ?? row.id;
    if (!recordsMap[targetRecordId]) {
      const dbReqs = state.requirements.filter((req) => req.databaseId === database.id);
      const synthesized = synthesizeRecordFixtureFromRow(database, row, dbReqs);
      setRecordsMap((current) => ({ ...current, [targetRecordId]: synthesized }));
    }
    setActiveDrawer({ kind: "record", recordId: targetRecordId, returnToDatabaseId });
  };

  const handleResolveReview = (review: PendingHumanReviewItem, decision: "approved" | "changes_requested") => {
    setState((current) => ({
      ...current,
      pendingReviews: current.pendingReviews.filter((item) => item.id !== review.id),
      tasks:
        decision === "approved"
          ? current.tasks.map((task) =>
              review.unblocksTaskIds.includes(task.id) || task.blockedByReviewId === review.id
                ? { ...task, waitingReason: undefined, blockedByReviewId: undefined }
                : task,
            )
          : current.tasks,
    }));
    if (recordsMap[review.recordId]) {
      setRecordsMap((current) => {
        const rec = current[review.recordId];
        if (!rec) return current;
        return {
          ...current,
          [review.recordId]: {
            ...rec,
            checklist: rec.checklist.map((item) =>
              item.requirementId === review.requirementId
                ? {
                    ...item,
                    outcome: decision === "approved" ? "met" : "unmet",
                    reviewPhase: decision,
                    approvedRevision: decision === "approved" ? rec.bodyRevision : item.approvedRevision,
                  }
                : item,
            ),
            linkedTasks: rec.linkedTasks.map((task) =>
              decision === "approved" && task.blockedByReviewId === review.id
                ? { ...task, waitingReason: undefined, blockedByReviewId: undefined }
                : task,
            ),
          },
        };
      });
    }
    setActionNotice(
      decision === "approved"
        ? review.unblocksTaskIds.length > 0
          ? `Approved “${review.requirementTitle}” — ${review.unblocksTaskIds.length} waiting tasks are now ready.`
          : `Approved “${review.requirementTitle}”.`
        : `Requested changes on “${review.requirementTitle}” — agent notified to revise.`,
    );
  };

  const headerActions = (
    <div className="flex items-center gap-1">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="More responsibility actions">
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() =>
              setState((current) => ({
                ...current,
                accessMode: current.accessMode === "company_open" ? "restricted" : "company_open",
                sharedSummary: current.accessMode === "company_open" ? "Restricted" : "Company-wide",
              }))
            }
          >
            {state.accessMode === "company_open" ? <Lock /> : <Globe />}
            {state.accessMode === "company_open"
              ? "Access: Company-wide (Restrict…)"
              : "Access: Restricted (Make company-wide)"}
          </DropdownMenuItem>
          <DropdownMenuItem>
            <History />
            Standards history
          </DropdownMenuItem>
          <DropdownMenuItem>
            <ScrollText />
            Audit log
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setState((current) => ({ ...current, active: !current.active }))}>
            {state.active ? "Pause responsibility" : "Resume responsibility"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  const openRoutineInDrawer =
    activeDrawer?.kind === "routine"
      ? state.routines.find((entry) => entry.id === activeDrawer.routineId) ?? null
      : null;

  const openDatabaseInDrawer =
    activeDrawer?.kind === "database"
      ? state.databases.find((entry) => entry.id === activeDrawer.databaseId) ?? null
      : null;

  const openRecordInDrawer =
    activeDrawer?.kind === "record" ? recordsMap[activeDrawer.recordId] ?? null : null;

  const drawerMeta = useMemo(() => {
    if (openRoutineInDrawer) {
      return {
        title: openRoutineInDrawer.title,
        subtitle: "Routine",
        expandLabel: "Open full routine page",
        onExpand: () => {
          const routineId = openRoutineInDrawer.id;
          setActiveDrawer(null);
          setFullPageView({ kind: "routine", routineId });
        },
        onBack: undefined,
        backLabel: undefined,
      };
    }
    if (openDatabaseInDrawer) {
      return {
        title: openDatabaseInDrawer.name,
        subtitle: openDatabaseInDrawer.path,
        expandLabel: "Open full database page",
        onExpand: () => {
          const databaseId = openDatabaseInDrawer.id;
          setActiveDrawer(null);
          setFullPageView({ kind: "database", databaseId });
        },
        onBack: undefined,
        backLabel: undefined,
      };
    }
    if (openRecordInDrawer) {
      const returnDbId = activeDrawer?.kind === "record" ? activeDrawer.returnToDatabaseId : null;
      const returnDb = returnDbId ? state.databases.find((db) => db.id === returnDbId) : null;
      return {
        title: openRecordInDrawer.title,
        subtitle: `${openRecordInDrawer.databasePath} / ${openRecordInDrawer.recordKey} · Doc rev ${openRecordInDrawer.bodyRevision}`,
        expandLabel: "Open full record page",
        onExpand: () => {
          const recordId = openRecordInDrawer.id;
          setActiveDrawer(null);
          setFullPageView({ kind: "record", recordId });
        },
        onBack: returnDbId ? () => setActiveDrawer({ kind: "database", databaseId: returnDbId }) : undefined,
        backLabel: returnDb ? `Back to ${returnDb.name}` : undefined,
      };
    }
    return null;
  }, [activeDrawer, openDatabaseInDrawer, openRecordInDrawer, openRoutineInDrawer, state.databases]);

  const responsibilityGrid = (
    <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-x-12 gap-y-10 px-4 py-8 md:px-8 lg:grid-cols-5">
      {/* Left rail */}
      <div className="flex min-w-0 flex-col gap-6 lg:col-span-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs text-muted-foreground">{state.areaTitle}</span>
          <h1 className="text-xl font-semibold text-balance">{state.title}</h1>
        </div>

        {/* Single-line Status toggle */}
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">Status</span>
          <div className="flex items-center gap-2">
            <ToggleSwitch
              checked={state.active}
              onCheckedChange={(checked) => setState((current) => ({ ...current, active: checked }))}
              aria-label={state.active ? "Pause this responsibility" : "Turn this responsibility on"}
            />
            <span className={cn("text-sm font-medium", !state.active && "text-muted-foreground")}>
              {state.active ? "Active" : "Paused"}
            </span>
          </div>
        </div>

        {state.evaluation ? (
          <Field label="Evaluation">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1 py-0.5">
              <span className="text-lg font-semibold tabular-nums">{state.evaluation.valueLabel}</span>
              <span className="text-sm font-medium">{state.evaluation.name}</span>
              <span className="text-xs text-muted-foreground">
                {state.evaluation.targetLabel} · {state.evaluation.updatedAgo}
              </span>
            </div>
          </Field>
        ) : null}

        <Field label={`Routines (${state.routines.length})`}>
          <div className="flex min-w-0 flex-col">
            {state.routines.map((routine) => {
              const agent = getCoordinationAgent(routine.agentId);
              const dimmed = !routine.active || !state.active;
              return (
                <button
                  key={routine.id}
                  type="button"
                  onClick={() => setActiveDrawer({ kind: "routine", routineId: routine.id })}
                  className={cn(
                    rowButtonClass,
                    activeDrawer?.kind === "routine" && activeDrawer.routineId === routine.id && "bg-accent/50",
                  )}
                  aria-label={`Inspect routine: ${routine.title}`}
                >
                  <AgentAvatar agent={agent} size={20} className="mt-0.5 shrink-0" />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className={cn("truncate font-medium", dimmed && "text-muted-foreground")}>
                      {routine.title}
                    </span>
                    <span className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                      <TriggerGlyph kind={routine.triggerKind} />
                      <span className="truncate">{routine.triggerSummary}</span>
                    </span>
                  </div>
                  <span className="mt-0.5 shrink-0 text-xs text-muted-foreground">
                    {!state.active ? "Paused" : routine.active ? "On" : "Paused"}
                  </span>
                </button>
              );
            })}
          </div>
        </Field>

        {state.databases.length > 0 ? (
          <Field label="Databases">
            <div className="flex min-w-0 flex-col">
              {state.databases.map((db) => (
                <button
                  key={db.id}
                  type="button"
                  onClick={() => setActiveDrawer({ kind: "database", databaseId: db.id })}
                  className={cn(
                    rowButtonClass,
                    activeDrawer?.kind === "database" && activeDrawer.databaseId === db.id && "bg-accent/50",
                  )}
                  aria-label={`Open database: ${db.name}`}
                >
                  <Database className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate font-medium">{db.name}</span>
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {db.path}
                      {db.sharedWith ? ` · ${db.sharedWith}` : ""}
                    </span>
                  </div>
                  <span className="mt-0.5 shrink-0 text-xs text-muted-foreground">{db.activeCountLabel}</span>
                </button>
              ))}
            </div>
          </Field>
        ) : null}

        {state.requirements.length > 0 ? (
          <Field label="Requirements">
            <div className="flex min-w-0 flex-col">
              {state.requirements.map((req) => (
                <RequirementQuickPopover
                  key={req.id}
                  requirement={req}
                  defaultOpen={defaultOpenRequirementId === req.id}
                  onUpdate={(patch) => updateRequirementEverywhere(req.id, patch)}
                  onOpenFullPage={() => {
                    setActiveDrawer(null);
                    setFullPageView({ kind: "requirement", requirementId: req.id });
                  }}
                  onOpenDatabase={(databaseId) => {
                    if (state.databases.some((db) => db.id === databaseId)) {
                      setActiveDrawer({ kind: "database", databaseId });
                    }
                  }}
                  onSendToPrimaryChat={handleSendToPrimary}
                  trigger={
                    <button type="button" className={rowButtonClass} aria-label={`Inspect requirement: ${req.title}`}>
                      <ListChecks className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate font-medium">{req.title}</span>
                        <span className="truncate text-xs text-muted-foreground">
                          On {req.databaseName} · {req.humanRuleSummary}
                        </span>
                      </div>
                      <span className="mt-0.5 shrink-0 text-xs capitalize text-muted-foreground">{req.strength}</span>
                    </button>
                  }
                />
              ))}
            </div>
          </Field>
        ) : null}

        {aggregatedSkills.length > 0 ? (
          <Field label="Skills">
            <div className="flex flex-wrap gap-1.5 py-0.5">
              {aggregatedSkills.map((skill) => (
                <SkillNameChip key={skill.slug} slug={skill.slug} tooltip={skill.tooltip} />
              ))}
            </div>
          </Field>
        ) : null}
      </div>

      {/* Right main column */}
      <div className="flex min-w-0 flex-col gap-8 lg:col-span-3">
        <AskPrimaryAgentInput
          placeholder="Ask Maia to add a routine, link a database, or update requirement rules…"
          ariaLabel="Ask Primary Agent to update this responsibility"
          target={{
            targetBadge: `responsibility:${state.responsibilityId}`,
            contextLines: [
              `target_type: responsibility`,
              `responsibility_id: ${state.responsibilityId}`,
              `title: "${state.title}" (area: ${state.areaTitle})`,
              `routines: ${state.routines.map((r) => r.id).join(", ") || "none"}`,
              `databases: ${state.databases.map((d) => d.path).join(", ") || "none"}`,
              `requirements: ${state.requirements.map((r) => r.id).join(", ") || "none"}`,
            ],
          }}
          onSendToPrimaryChat={handleSendToPrimary}
        />

        {chatMessages.length > 0 ? (
          <div className="-mt-4">
            <PrimaryAgentChatBanner
              latestMessage={chatMessages[chatMessages.length - 1] ?? null}
              onOpenChat={() => setChatDrawerOpen(true)}
              onDismiss={() => setChatMessages([])}
            />
          </div>
        ) : null}

        {actionNotice ? (
          <div
            role="status"
            className="-mt-4 flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
          >
            <span>{actionNotice}</span>
            <Button type="button" variant="ghost" size="xs" onClick={() => setActionNotice(null)}>
              Dismiss
            </Button>
          </div>
        ) : null}

        {state.pendingReviews.length > 0 ? (
          <Field label={`Needs your review (${state.pendingReviews.length})`}>
            <div className="flex flex-col gap-2.5">
              {state.pendingReviews.map((review) => {
                const requester = getCoordinationAgent(review.requestedByAgentId);
                return (
                  <div
                    key={review.id}
                    data-testid={`pending-review-${review.id}`}
                    className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold">{review.requirementTitle}</span>
                          {review.revisionLabel ? (
                            <span className="font-mono text-xs text-muted-foreground">{review.revisionLabel}</span>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <button
                            type="button"
                            onClick={() => setActiveDrawer({ kind: "record", recordId: review.recordId })}
                            className="font-medium text-foreground underline-offset-4 hover:underline"
                          >
                            {review.recordTitle}
                          </button>
                          <span>·</span>
                          <span className="font-mono">{review.databasePath}</span>
                          <span>·</span>
                          <span>{review.blastRadiusLabel}</span>
                        </div>
                      </div>
                      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <AgentAvatar agent={requester} size={16} />
                        <span>{review.requestedAgo}</span>
                      </span>
                    </div>

                    <p className="text-sm text-muted-foreground">{review.summary}</p>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="-mx-2 text-muted-foreground"
                        onClick={() => setActiveDrawer({ kind: "record", recordId: review.recordId })}
                      >
                        Inspect record & plan
                      </Button>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-muted-foreground"
                          onClick={() => handleResolveReview(review, "changes_requested")}
                        >
                          {review.kind === "waiver" ? "Keep required" : "Request changes"}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          onClick={() => handleResolveReview(review, "approved")}
                        >
                          <Check className="h-3 w-3" />
                          {review.kind === "waiver" ? "Approve waiver" : "Approve"}
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </Field>
        ) : null}

        <Field
          label="Standards"
          action={
            editingStandards ? null : (
              <div className="flex items-center gap-1">
                {state.standardsCommentCount ? (
                  <span className="inline-flex items-center gap-1 px-1.5 text-xs text-muted-foreground">
                    <MessageSquare className="h-3 w-3" aria-hidden="true" />
                    {state.standardsCommentCount}
                  </span>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  onClick={() => setEditingStandards(true)}
                >
                  <Pencil className="h-3 w-3" />
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="text-muted-foreground"
                  aria-label={copiedStandards ? "Standards copied" : "Copy standards"}
                  onClick={async () => {
                    await copyTextToClipboard(state.standardsMarkdown);
                    setCopiedStandards(true);
                    window.setTimeout(() => setCopiedStandards(false), 1500);
                  }}
                >
                  {copiedStandards ? <Check /> : <Copy />}
                </Button>
              </div>
            )
          }
        >
          <ProductionMarkdownEditorSection
            value={state.standardsMarkdown}
            ariaLabel="Responsibility standards Markdown"
            saveLabel="Save standards"
            editing={editingStandards}
            onEditingChange={setEditingStandards}
            onSave={(nextMarkdown) =>
              setState((current) => ({ ...current, standardsMarkdown: nextMarkdown }))
            }
            renderDisplay={(markdown) => (
              <div className="flex flex-col gap-2">
                <MarkdownBody className="text-sm text-foreground" linkIssueReferences>
                  {standardsExpanded || !standardsTruncated ? markdown : standardsPreview}
                </MarkdownBody>
                {standardsTruncated ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="-mx-2 w-fit"
                    aria-expanded={standardsExpanded}
                    onClick={() => setStandardsExpanded((current) => !current)}
                  >
                    {standardsExpanded ? "Show less" : "Show all"}
                    <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", standardsExpanded && "rotate-180")} />
                  </Button>
                ) : null}
              </div>
            )}
          />
        </Field>

        <Field label="Work">
          {openTasks.length === 0 && completedTasks.length === 0 ? (
            <p className="py-1.5 text-sm text-muted-foreground">No tasks yet.</p>
          ) : (
            <div className="flex flex-col gap-1">
              {openTasks.map((task) => {
                const agent = getCoordinationAgent(task.assigneeAgentId);
                return (
                  <div
                    key={task.id}
                    data-testid={`work-task-${task.identifier}`}
                    className="-mx-2 flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent/40"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">{task.identifier}</span>
                      <IssueStatusBadge status={task.status} />
                      <span className="min-w-0 truncate font-medium">{task.title}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2.5">
                      {task.waitingReason ? (
                        <Badge variant="secondary" className="text-xs font-normal text-muted-foreground">
                          {task.waitingReason}
                        </Badge>
                      ) : (
                        <span className="text-xs text-muted-foreground">{task.updatedAgo}</span>
                      )}
                      <AgentAvatar agent={agent} size={16} />
                    </div>
                  </div>
                );
              })}

              {showCompletedTasks
                ? completedTasks.map((task) => {
                    const agent = getCoordinationAgent(task.assigneeAgentId);
                    return (
                      <div
                        key={task.id}
                        className="-mx-2 flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent/30"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="shrink-0 font-mono text-xs">{task.identifier}</span>
                          <IssueStatusBadge status={task.status} />
                          <span className="min-w-0 truncate">{task.title}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2.5">
                          <span className="text-xs">{task.updatedAgo}</span>
                          <AgentAvatar agent={agent} size={16} />
                        </div>
                      </div>
                    );
                  })
                : null}

              {completedTasks.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-mx-2 w-fit text-muted-foreground"
                  onClick={() => setShowCompletedTasks((current) => !current)}
                >
                  {showCompletedTasks ? "Hide completed" : `Show ${completedTasks.length} completed`}
                </Button>
              ) : null}
            </div>
          )}
        </Field>
      </div>

      {/* Single persistent ResizableSlideOverDrawer across Routines, Databases, and Records */}
      <ResizableSlideOverDrawer
        open={Boolean(drawerMeta)}
        onOpenChange={(open) => {
          if (!open) setActiveDrawer(null);
        }}
        title={drawerMeta?.title ?? "Inspector"}
        subtitle={drawerMeta?.subtitle}
        width={drawerWidth}
        onWidthChange={setDrawerWidth}
        onBack={drawerMeta?.onBack}
        backLabel={drawerMeta?.backLabel}
        onExpandFullPage={drawerMeta?.onExpand}
        expandLabel={drawerMeta?.expandLabel}
      >
        {openRoutineInDrawer ? (
          <RoutineInspectorPane
            routine={openRoutineInDrawer}
            responsibilityId={state.responsibilityId}
            responsibilityTitle={state.title}
            areaTitle={state.areaTitle}
            responsibilityActive={state.active}
            mode="drawer"
            onUpdate={(patch) => updateRoutine(openRoutineInDrawer.id, patch)}
            onRunNow={() =>
              setActionNotice(
                `Started “${openRoutineInDrawer.title}” with ${getCoordinationAgent(openRoutineInDrawer.agentId).name}.`,
              )
            }
            onSendToPrimaryChat={handleSendToPrimary}
          />
        ) : openDatabaseInDrawer ? (
          <DatabaseInspectorPane
            database={openDatabaseInDrawer}
            recordsMap={recordsMap}
            databaseRequirements={state.requirements.filter((req) => req.databaseId === openDatabaseInDrawer.id)}
            mode="drawer"
            onSelectRecordRow={(row) => ensureRecordLoadedAndOpen(openDatabaseInDrawer, row, openDatabaseInDrawer.id)}
            onUpdateRequirement={updateRequirementEverywhere}
            onOpenRequirementPage={(requirementId) => {
              setActiveDrawer(null);
              setFullPageView({ kind: "requirement", requirementId });
            }}
            onSendToPrimaryChat={handleSendToPrimary}
          />
        ) : openRecordInDrawer ? (
          <RecordCoordinationPane
            mode="drawer"
            record={openRecordInDrawer}
            onUpdateRecord={(updater) =>
              setRecordsMap((current) => ({
                ...current,
                [openRecordInDrawer.id]: updater(current[openRecordInDrawer.id]!),
              }))
            }
            onSelectRelatedRecord={(nextId) => {
              if (recordsMap[nextId]) {
                setActiveDrawer({
                  kind: "record",
                  recordId: nextId,
                  returnToDatabaseId: activeDrawer?.kind === "record" ? activeDrawer.returnToDatabaseId : null,
                });
              }
            }}
            onApproveRequirement={(attachmentId) => {
              const attached = openRecordInDrawer.checklist.find((entry) => entry.id === attachmentId);
              if (!attached) return;
              const matchingReview = state.pendingReviews.find(
                (rev) => rev.recordId === openRecordInDrawer.id && rev.requirementId === attached.requirementId,
              );
              if (matchingReview) handleResolveReview(matchingReview, "approved");
            }}
            onOpenRequirementFullPage={(reqId, fallback) => {
              if (!requirementsCatalog[reqId]) {
                setRequirementsCatalog((current) => ({
                  ...current,
                  [reqId]: {
                    id: reqId,
                    key: reqId.replace(/^req-/, ""),
                    title: fallback.title,
                    kind: fallback.kind,
                    strength: fallback.strength,
                    databaseId: openRecordInDrawer.databaseId,
                    databaseName: fallback.databaseName,
                    databasePath: fallback.databasePath,
                    attachmentModeLabel: `Attached on ${fallback.databasePath}`,
                    ownerResponsibilityTitle: fallback.sourceResponsibility,
                    reviewerLabel: fallback.reviewerLabel,
                    humanRuleSummary: fallback.humanCondition,
                    structuredRule: fallback.structuredRule,
                    guidanceMarkdown: fallback.guidanceMarkdown,
                    activeRecordCount: 1,
                    metRecordCount: fallback.outcome === "met" ? 1 : 0,
                  },
                }));
              }
              setActiveDrawer(null);
              setFullPageView({ kind: "requirement", requirementId: reqId });
            }}
            onSendToPrimaryChat={handleSendToPrimary}
          />
        ) : null}
      </ResizableSlideOverDrawer>
    </div>
  );

  const fullPageContent = useMemo(() => {
    if (!fullPageView) return null;

    if (fullPageView.kind === "requirement") {
      const req =
        requirementsCatalog[fullPageView.requirementId] ??
        state.requirements.find((entry) => entry.id === fullPageView.requirementId);
      if (!req) return null;
      return (
        <RequirementPageBody
          requirement={req}
          backLabel={`Back to ${state.title}`}
          onBack={() => setFullPageView(null)}
          onOpenDatabase={(databaseId) => {
            if (state.databases.some((db) => db.id === databaseId)) {
              setFullPageView({ kind: "database", databaseId });
            }
          }}
          onUpdate={(patch) => updateRequirementEverywhere(req.id, patch)}
          onSendToPrimaryChat={handleSendToPrimary}
        />
      );
    }

    if (fullPageView.kind === "routine") {
      const routine = state.routines.find((entry) => entry.id === fullPageView.routineId);
      if (!routine) return null;
      return (
        <RoutineInspectorPane
          routine={routine}
          responsibilityId={state.responsibilityId}
          responsibilityTitle={state.title}
          areaTitle={state.areaTitle}
          responsibilityActive={state.active}
          mode="page"
          onBack={() => setFullPageView(null)}
          onUpdate={(patch) => updateRoutine(routine.id, patch)}
          onRunNow={() =>
            setActionNotice(`Started “${routine.title}” with ${getCoordinationAgent(routine.agentId).name}.`)
          }
          onSendToPrimaryChat={handleSendToPrimary}
        />
      );
    }

    if (fullPageView.kind === "database") {
      const db = state.databases.find((entry) => entry.id === fullPageView.databaseId);
      if (!db) return null;
      return (
        <DatabaseInspectorPane
          database={db}
          recordsMap={recordsMap}
          databaseRequirements={state.requirements.filter((req) => req.databaseId === db.id)}
          mode="page"
          onBack={() => setFullPageView(null)}
          onSelectRecordRow={(row) => {
            const targetId = row.fullRecordId ?? row.id;
            if (!recordsMap[targetId]) {
              const dbReqs = state.requirements.filter((req) => req.databaseId === db.id);
              const synthesized = synthesizeRecordFixtureFromRow(db, row, dbReqs);
              setRecordsMap((current) => ({ ...current, [targetId]: synthesized }));
            }
            setFullPageView({ kind: "record", recordId: targetId });
          }}
          onUpdateRequirement={updateRequirementEverywhere}
          onOpenRequirementPage={(requirementId) => setFullPageView({ kind: "requirement", requirementId })}
          onSendToPrimaryChat={handleSendToPrimary}
        />
      );
    }

    const record = recordsMap[fullPageView.recordId];
    if (!record) return null;
    return (
      <RecordCoordinationPane
        mode="page"
        record={record}
        backLabel={`Back to ${state.title}`}
        onBack={() => setFullPageView(null)}
        onUpdateRecord={(updater) =>
          setRecordsMap((current) => ({
            ...current,
            [record.id]: updater(current[record.id]!),
          }))
        }
        onSelectRelatedRecord={(nextId) => {
          if (recordsMap[nextId]) setFullPageView({ kind: "record", recordId: nextId });
        }}
        onOpenRequirementFullPage={(reqId) => setFullPageView({ kind: "requirement", requirementId: reqId })}
        onSendToPrimaryChat={handleSendToPrimary}
      />
    );
  }, [fullPageView, recordsMap, requirementsCatalog, state]);

  const shellTitle =
    fullPageView?.kind === "requirement"
      ? "Requirements"
      : fullPageView?.kind === "routine"
        ? "Routines"
        : fullPageView?.kind === "database" || fullPageView?.kind === "record"
          ? "Databases"
          : "Responsibilities";

  const mainView = (
    <>
      {fullPageView && chatMessages.length > 0 ? (
        <div className="mx-auto w-full max-w-6xl px-4 pt-6 md:px-8">
          <PrimaryAgentChatBanner
            latestMessage={chatMessages[chatMessages.length - 1] ?? null}
            onOpenChat={() => setChatDrawerOpen(true)}
            onDismiss={() => setChatMessages([])}
          />
        </div>
      ) : null}
      {fullPageContent ?? responsibilityGrid}
      <PrimaryAgentChatDrawer
        open={chatDrawerOpen}
        onOpenChange={setChatDrawerOpen}
        messages={chatMessages}
        onSendFollowUp={(text) =>
          handleSendToPrimary({
            id: `chat-followup-${Date.now()}`,
            sentAt: "Just now",
            targetBadge: `responsibility:${state.responsibilityId}`,
            contextHeader: `target_type: responsibility\nresponsibility_id: ${state.responsibilityId} ("${state.title}")`,
            userRequest: text,
            agentReply: "Applied your update and refreshed the coordination rules.",
          })
        }
      />
    </>
  );

  return (
    <DesignProposalAccess>
      {shell ? (
        <DesignPageShell
          title={shellTitle}
          headerActions={
            fullPageView ? undefined : (
              <FlyoutAppearanceProvider appearance="default">{headerActions}</FlyoutAppearanceProvider>
            )
          }
          sidebar={<DesignSidebar recentTasks={recentTasks.map((item) => item.issue)} onNewTask={() => {}} />}
        >
          <FlyoutAppearanceProvider appearance="default">{mainView}</FlyoutAppearanceProvider>
        </DesignPageShell>
      ) : (
        <div className="min-h-dvh bg-background text-foreground">
          <header className="flex h-12 items-center justify-between gap-2 border-b border-border px-4">
            <span className="text-sm font-medium">{shellTitle}</span>
            {fullPageView ? null : headerActions}
          </header>
          {mainView}
        </div>
      )}
    </DesignProposalAccess>
  );
}

const meta = {
  id: "design-responsibility-coordination",
  title: "Design proposals/Pages/Responsibilities/Single-page coordination",
  component: ResponsibilityCoordinationPreview,
  excludeStories: ["ResponsibilityCoordinationPreview"],
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/responsibilities/feature-launches"],
    docs: {
      description: {
        component:
          "Single-page multiplayer Responsibility design modeled on RoutinePage. Header omits the pencil action and moves company-wide/restricted access into the kebab menu. Left rail shows a single-line Status toggle (no stats summary or owner block), optional numeric Evaluation, cooperating Routines (opening a drag-resizable single-column RoutinePage slide-over drawer with 'When this runs', extracted Skills, MarkdownEditor instructions, and full-page expand), linked Record Databases (opening a drag-resizable Database drawer with Table/Board views of records rather than a single record), reusable Requirements (with dedicated 'On database' row, structured visual rule tokens, and full-page Requirement editor), and aggregated Skills with per-routine provenance. Right column pairs a context-tagged Primary Agent (Maia) prompt with Needs your review, MarkdownEditor Standards, and active/waiting Work.",
      },
    },
    paperclip: {
      capabilities: [
        "routines/definition",
        "routines/triggers",
        "records/record-documents-and-tasks",
        "steering/approval-queue",
      ],
      home: "design-proposals",
      status: "proposed",
      exception:
        "Requested single-page Responsibility, Routine drawer, Database drawer, Requirement page, and Primary Agent chat coordination exploration before production implementation.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses DesignPageShell, DesignSidebar, AgentAvatar, ToggleSwitch, MarkdownEditor, MarkdownBody, StatusGlyph, IssueStatusBadge, Popover, Sheet, Input, and SelectPopover. All slide-over drawers support pointer/keyboard drag-resizing and full-page expansion next to Close.",
    },
  },
} satisfies Meta<typeof ResponsibilityCoordinationPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FeatureLaunchesMultiRoutine: Story = {};

export const OrganicDiscoveryWithEvaluation: Story = {
  args: { scenario: "organicDiscovery" },
};

export const SingleRoutineSupportRestricted: Story = {
  args: { scenario: "supportInbox" },
};

export const RoutineDrawerOpen: Story = {
  args: { defaultOpenRoutineId: "rtn-film-script" },
};

export const DatabaseDrawerOpen: Story = {
  args: { defaultOpenDatabaseId: "db-campaigns" },
};

export const LinkedRecordDrawerOpen: Story = {
  args: { defaultOpenRecordId: "rec-github-review-bots" },
};

export const RequirementPopoverOpen: Story = {
  args: { defaultOpenRequirementId: "req-visuals-approved" },
};

export const RequirementFullPageExpanded: Story = {
  args: { defaultFullPageRequirementId: "req-visuals-approved" },
};

export const EditingStandardsInline: Story = {
  args: { defaultEditingStandards: true },
};

export const Light: Story = {
  globals: { theme: "light" },
};

export const Phone: Story = {
  args: { shell: false },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const ApproveUnblocksWaitingTasksJourney: Story = {
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);

    await step("Clean header/rail invariants: no top-right pencil, no Owner field, no stats clutter, zero raw CEL", async () => {
      await expect(await canvas.findByRole("heading", { name: "Feature Launches" })).toBeVisible();
      await expect(canvas.queryByRole("button", { name: "Edit standards" })).not.toBeInTheDocument();
      await expect(canvas.queryByText("Owner & access")).not.toBeInTheDocument();
      await expect(canvasElement.textContent).not.toContain("reviews waiting");
      await expect(canvasElement.textContent).not.toContain("r.props.");
      await expect(canvasElement.textContent).not.toContain("rows.all(");
    });

    await step("Clicking Campaigns opens the Campaigns Database table in a resizable drawer, not a single record", async () => {
      await userEvent.click(canvas.getByRole("button", { name: "Open database: Campaigns" }));
      const body = within(canvasElement.ownerDocument.body);
      await expect(await body.findByRole("table", { name: "Campaigns records table" })).toBeVisible();
      await expect(body.getByText("Slack Two-Way Thread Sync")).toBeVisible();
      await expect(body.getByRole("separator", { name: "Resize drawer" })).toBeInTheDocument();
      await userEvent.click(body.getByRole("button", { name: "Close drawer" }));
    });

    await step("Editing Standards mounts Paperclip's production MarkdownEditor", async () => {
      await userEvent.click(canvas.getByRole("button", { name: /^Edit$/i }));
      const editor = await canvas.findByRole("textbox", { name: "Responsibility standards Markdown" });
      await expect(editor).toBeVisible();
      await expect(canvasElement.querySelector(".paperclip-mdxeditor")).not.toBeNull();
      await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    });

    await step("Approving Messaging Brief clears the review and unblocks waiting Wave 1 tasks", async () => {
      const task412 = canvas.getByTestId("work-task-PAP-412");
      await expect(task412).toHaveTextContent("Waiting on Messaging brief sign-off");

      const reviewCard = canvas.getByTestId("pending-review-rev-msg-1");
      await userEvent.click(within(reviewCard).getByRole("button", { name: "Approve" }));

      await expect(canvas.queryByTestId("pending-review-rev-msg-1")).not.toBeInTheDocument();
      await expect(canvas.getByTestId("work-task-PAP-412")).not.toHaveTextContent(
        "Waiting on Messaging brief sign-off",
      );
      await expect(await canvas.findByRole("status")).toHaveTextContent("2 waiting tasks are now ready");
    });
  },
};

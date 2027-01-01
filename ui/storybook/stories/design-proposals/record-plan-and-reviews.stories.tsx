import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Check,
  Circle,
  Database,
  ExternalLink,
  FileText,
  Link2,
  ListChecks,
  ListTodo,
  Maximize2,
  Pencil,
  Tag,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { DesignPageShell } from "../../support/DesignPageShell";
import { DesignSidebar } from "@/components/DesignSidebar";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FlyoutAppearanceProvider } from "@/components/ui/flyout-appearance";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SelectPopover } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { DesignProposalAccess } from "../../support/design-proposals/DesignProposalAccess";
import { recentTasks } from "../../support/design-proposals/task-page-data";
import {
  coordinatedRecords,
  getCoordinationAgent,
  reusableRequirementsCatalog,
  type CoordinatedRecordFixture,
  type PrimaryAgentChatMessage,
  type RecordChecklistAttachment,
  type RequirementStrength,
  type ReusableRequirementItem,
} from "../../support/design-proposals/workflow-coordination/coordination-data";
import {
  AskPrimaryAgentInput,
  ChecklistStatusGlyph,
  PrimaryAgentChatBanner,
  PrimaryAgentChatDrawer,
  ProductionMarkdownEditorSection,
  ResizableSlideOverDrawer,
  VisualRuleCard,
} from "../../support/design-proposals/workflow-coordination/coordination-shared";
import { RequirementPageBody } from "./requirement-page.stories";

const STRENGTH_LABELS: Record<RequirementStrength, string> = {
  required: "Required",
  expected: "Expected",
  optional: "Optional",
};

function PropertyKindIcon({ kind }: { kind: CoordinatedRecordFixture["properties"][number]["kind"] }) {
  if (kind === "date") return <Calendar className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  if (kind === "relation") return <Link2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  if (kind === "url") return <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  if (kind === "select") return <Tag className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  return <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

interface ChecklistRowPopoverProps {
  record: CoordinatedRecordFixture;
  item: RecordChecklistAttachment;
  defaultOpen?: boolean;
  onSaveItem: (patch: Partial<RecordChecklistAttachment>) => void;
  onMarkNotApplicable: (reason: string) => void;
  onOpenRequirementFullPage: () => void;
  onSendToPrimaryChat: (message: PrimaryAgentChatMessage) => void;
}

function ChecklistRowPopover({
  record,
  item,
  defaultOpen = false,
  onSaveItem,
  onMarkNotApplicable,
  onOpenRequirementFullPage,
  onSendToPrimaryChat,
}: ChecklistRowPopoverProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [title, setTitle] = useState(item.title);
  const [strength, setStrength] = useState<RequirementStrength>(item.strength);
  const [naMode, setNaMode] = useState(false);
  const [naReason, setNaReason] = useState(item.resolutionReason ?? "");

  const resetDraft = () => {
    setTitle(item.title);
    setStrength(item.strength);
    setNaMode(false);
    setNaReason(item.resolutionReason ?? "");
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) resetDraft();
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground opacity-100 sm:opacity-0 sm:group-hover/req:opacity-100 focus-visible:opacity-100"
          aria-label={`Edit requirement: ${item.title}`}
        >
          <Pencil className="h-3 w-3" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={16}
        style={{ maxHeight: "min(620px, calc(100dvh - 32px))" }}
        className="flex w-96 max-w-(--sz-calc-4) flex-col gap-3 overflow-y-auto"
      >
        {naMode ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!naReason.trim()) return;
              onMarkNotApplicable(naReason.trim());
              setOpen(false);
            }}
          >
            <div className="flex flex-col gap-1">
              <span className="text-sm font-medium">Mark not applicable</span>
              <span className="text-xs text-muted-foreground">
                Record a short reason so teammates and agents know why this was skipped.
              </span>
            </div>
            <Input
              value={naReason}
              onChange={(event) => setNaReason(event.target.value)}
              placeholder="e.g. Internal runner refactor with no UI changes"
              aria-label="Reason requirement is not applicable"
              autoFocus
              className="text-base md:text-sm"
            />
            <div className="flex items-center justify-between gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setNaMode(false)}>
                Back
              </Button>
              <Button type="submit" size="sm" disabled={!naReason.trim()}>
                Save exception
              </Button>
            </div>
          </form>
        ) : (
          <>
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <label htmlFor={`req-title-${item.id}`} className="text-xs text-muted-foreground">
                  Requirement
                </label>
                <Input
                  id={`req-title-${item.id}`}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  className="h-8 text-base md:text-sm"
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Open requirement page"
                title="Open full requirement page"
                onClick={() => {
                  setOpen(false);
                  onOpenRequirementFullPage();
                }}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </Button>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs">
              <span className="text-muted-foreground">On database</span>
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Database className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                <span>{item.databaseName}</span>
                <span className="font-mono text-muted-foreground">({item.databasePath})</span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">Policy level</span>
              <SelectPopover
                aria-label="Policy level"
                value={strength}
                onValueChange={(val) => setStrength(val as RequirementStrength)}
                options={[
                  { value: "required", label: "Required" },
                  { value: "expected", label: "Expected (skippable)" },
                  { value: "optional", label: "Optional" },
                ]}
                className="h-7 w-auto px-2.5 py-1 text-xs"
              />
            </div>

            <VisualRuleCard rule={item.structuredRule}>
              <AskPrimaryAgentInput
                compact
                placeholder="Ask Maia to change this rule…"
                ariaLabel="Ask Primary Agent to change requirement rule"
                target={{
                  targetBadge: `record:${record.id} · req:${item.requirementId}`,
                  contextLines: [
                    `target_type: record_requirement`,
                    `record_id: ${record.id} (${record.databasePath}:${record.recordKey})`,
                    `record_title: "${record.title}" (doc_rev: ${record.bodyRevision})`,
                    `record_requirement_id: ${item.id}`,
                    `requirement_id: ${item.requirementId}`,
                    `current_condition: ${item.humanCondition}`,
                  ],
                }}
                onSendToPrimaryChat={(msg) => {
                  onSendToPrimaryChat(msg);
                  setOpen(false);
                }}
              />
            </VisualRuleCard>

            <div className="flex items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-1">
                <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                {strength !== "required" && item.outcome === "unmet" ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    onClick={() => setNaMode(true)}
                  >
                    Mark N/A…
                  </Button>
                ) : null}
              </div>
              <Button
                type="button"
                size="sm"
                disabled={!title.trim()}
                onClick={() => {
                  onSaveItem({ title: title.trim(), strength });
                  setOpen(false);
                }}
              >
                Save
              </Button>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

export interface RecordCoordinationPaneProps {
  record: CoordinatedRecordFixture;
  mode?: "page" | "drawer";
  defaultEditingBody?: boolean;
  defaultOpenRequirementId?: string | null;
  backLabel?: string;
  onBack?: () => void;
  onUpdateRecord: (updater: (current: CoordinatedRecordFixture) => CoordinatedRecordFixture) => void;
  onSelectRelatedRecord?: (recordId: string) => void;
  onApproveRequirement?: (requirementAttachmentId: string) => void;
  onOpenRequirementFullPage?: (requirementId: string, fallbackItem: RecordChecklistAttachment) => void;
  onSendToPrimaryChat: (message: PrimaryAgentChatMessage) => void;
}

export function RecordCoordinationPane({
  record,
  mode = "page",
  defaultEditingBody = false,
  defaultOpenRequirementId = null,
  backLabel,
  onBack,
  onUpdateRecord,
  onSelectRelatedRecord,
  onApproveRequirement,
  onOpenRequirementFullPage,
  onSendToPrimaryChat,
}: RecordCoordinationPaneProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(record.title);
  const [editingBody, setEditingBody] = useState(defaultEditingBody);
  const [blockedNotice, setBlockedNotice] = useState<string | null>(null);

  const resolvedCount = useMemo(
    () =>
      record.checklist.filter(
        (item) => item.outcome === "met" || item.outcome === "waived" || item.outcome === "not_applicable",
      ).length,
    [record.checklist],
  );

  const distinctSources = useMemo(() => {
    const set = new Set(record.checklist.map((item) => item.sourceResponsibility).filter(Boolean));
    return set.size;
  }, [record.checklist]);

  const currentStatusOption =
    record.statusOptions.find((opt) => opt.key === record.status) ?? record.statusOptions[0]!;

  const handleStatusChange = (nextStatusKey: string) => {
    const blocking = record.checklist.filter(
      (item) =>
        item.blocksStatusValue === nextStatusKey &&
        item.outcome === "unmet" &&
        (item.strength === "required" || item.strength === "expected"),
    );
    if (blocking.length > 0) {
      const nextLabel = record.statusOptions.find((opt) => opt.key === nextStatusKey)?.label ?? nextStatusKey;
      const reasons = blocking.map((item) => item.title).join(" and ");
      setBlockedNotice(`Can’t move to ${nextLabel} yet — waiting on ${reasons}.`);
      return;
    }
    setBlockedNotice(null);
    onUpdateRecord((current) => ({ ...current, status: nextStatusKey }));
  };

  const handleApproveItem = (attachmentId: string) => {
    setBlockedNotice(null);
    onUpdateRecord((current) => ({
      ...current,
      checklist: current.checklist.map((item) =>
        item.id === attachmentId
          ? {
              ...item,
              outcome: "met",
              reviewPhase: "approved",
              approvedRevision: current.bodyRevision,
              humanCondition: `Approved by Maya on revision ${current.bodyRevision}.`,
            }
          : item,
      ),
      linkedTasks: current.linkedTasks.map((task) =>
        task.waitingReason ? { ...task, waitingReason: undefined } : task,
      ),
    }));
    onApproveRequirement?.(attachmentId);
  };

  const handleRequestChangesItem = (attachmentId: string) => {
    onUpdateRecord((current) => ({
      ...current,
      checklist: current.checklist.map((item) =>
        item.id === attachmentId
          ? {
              ...item,
              outcome: "unmet",
              reviewPhase: "changes_requested",
              humanCondition: "Changes requested by Maya — agent queued a revision pass.",
            }
          : item,
      ),
    }));
  };

  const handleSaveMarkdown = (nextMarkdown: string) => {
    const changed = nextMarkdown.trim() !== record.markdownBody.trim();
    if (!changed) return;
    onUpdateRecord((current) => {
      const nextRev = current.bodyRevision + 1;
      return {
        ...current,
        bodyRevision: nextRev,
        markdownBody: nextMarkdown,
        checklist: current.checklist.map((item) => {
          if (item.watchesBody && item.outcome === "met" && item.reviewPhase === "approved") {
            return {
              ...item,
              outcome: "unmet",
              reviewPhase: "stale",
              humanCondition: `Draft changed in revision ${nextRev} after your revision ${item.approvedRevision ?? current.bodyRevision} sign-off.`,
            };
          }
          return item;
        }),
      };
    });
  };

  return (
    <div className={cn("mx-auto flex w-full flex-col gap-6", mode === "page" ? "max-w-4xl px-4 py-8 md:px-8" : "")}>
      <div className="flex flex-col gap-2">
        {onBack && mode === "page" ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="-ml-2 w-fit text-muted-foreground"
            onClick={onBack}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{backLabel ?? "Back"}</span>
          </Button>
        ) : null}

        {mode === "page" ? (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Database className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="font-mono">{record.databasePath}</span>
            <span>·</span>
            <span className="font-mono">{record.recordKey}</span>
            <span>·</span>
            <span className="font-mono">Doc rev {record.bodyRevision}</span>
          </div>
        ) : null}

        {editingTitle ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (titleDraft.trim()) {
                onUpdateRecord((current) => ({ ...current, title: titleDraft.trim() }));
              }
              setEditingTitle(false);
            }}
          >
            <Input
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              aria-label="Record title"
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
              setTitleDraft(record.title);
              setEditingTitle(true);
            }}
            className="-mx-1.5 flex w-fit max-w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xl font-semibold hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="truncate">{record.title}</span>
            <Pencil className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-60" aria-hidden="true" />
          </button>
        )}
      </div>

      {blockedNotice ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{blockedNotice}</span>
          </div>
          <Button type="button" variant="ghost" size="xs" onClick={() => setBlockedNotice(null)}>
            Dismiss
          </Button>
        </div>
      ) : null}

      <section aria-label="Record properties" className="flex flex-col gap-0.5">
        <div className="flex flex-col gap-0.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted/20 sm:flex-row sm:items-center sm:gap-3">
          <div className="flex w-full shrink-0 items-center gap-2 text-xs text-muted-foreground sm:h-7 sm:w-44">
            <Circle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>Status</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 py-0.5 sm:flex-1">
            <SelectPopover
              aria-label="Record status"
              value={currentStatusOption.key}
              onValueChange={handleStatusChange}
              options={record.statusOptions.map((option) => ({
                value: option.key,
                label: option.label,
              }))}
              className="h-7 w-auto px-2.5 py-1 text-xs font-medium"
            />
          </div>
        </div>

        {record.properties.map((prop) => (
          <div
            key={prop.key}
            className="flex flex-col gap-0.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted/20 sm:flex-row sm:items-start sm:gap-3"
          >
            <div className="flex w-full shrink-0 items-center gap-2 text-xs text-muted-foreground sm:h-7 sm:w-44">
              <PropertyKindIcon kind={prop.kind} />
              <span className="truncate">{prop.label}</span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 py-1 text-sm sm:flex-1">
              {prop.chips ? (
                prop.chips.map((chip) =>
                  chip.targetRecordId && onSelectRelatedRecord ? (
                    <button
                      key={chip.label}
                      type="button"
                      onClick={() => onSelectRelatedRecord(chip.targetRecordId!)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-accent"
                    >
                      <span className="truncate font-medium">{chip.label}</span>
                      {chip.meta ? <span className="text-muted-foreground">· {chip.meta}</span> : null}
                    </button>
                  ) : (
                    <span
                      key={chip.label}
                      className="inline-flex items-center gap-1.5 rounded-md bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                    >
                      <span className="truncate">{chip.label}</span>
                      {chip.meta ? <span className="text-muted-foreground">· {chip.meta}</span> : null}
                    </span>
                  ),
                )
              ) : (
                <span className={cn("truncate text-sm", prop.kind === "url" && "font-mono text-xs text-muted-foreground")}>
                  {prop.displayValue}
                </span>
              )}
            </div>
          </div>
        ))}

        {record.linkedTasks.length > 0 ? (
          <div className="flex flex-col gap-0.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted/20 sm:flex-row sm:items-start sm:gap-3">
            <div className="flex w-full shrink-0 items-center gap-2 text-xs text-muted-foreground sm:h-7 sm:w-44">
              <ListTodo className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>Tasks</span>
            </div>
            <ul className="flex w-full min-w-0 flex-col gap-1 py-0.5 sm:flex-1">
              {record.linkedTasks.map((task) => {
                const agent = getCoordinationAgent(task.assigneeAgentId);
                return (
                  <li
                    key={task.id}
                    className="flex flex-col gap-0.5 rounded px-1.5 py-1 text-xs hover:bg-muted/40"
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="shrink-0 font-mono text-muted-foreground">{task.identifier}</span>
                        <span className="shrink-0">
                          <IssueStatusBadge status={task.status} />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-foreground">{task.title}</span>
                      </div>
                      <AgentAvatar agent={agent} size={16} className="shrink-0" />
                    </div>
                    {task.waitingReason ? (
                      <span className="truncate text-xs text-muted-foreground">{task.waitingReason}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </section>

      <section aria-label="Plan and requirements" className="flex flex-col gap-2.5 border-t border-border/60 pt-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ListChecks className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <h2 className="text-sm font-medium text-foreground">Plan & requirements</h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              {resolvedCount} of {record.checklist.length} met
            </span>
          </div>
        </div>

        <ul className="flex flex-col gap-1">
          {record.checklist.map((item) => {
            const dimmed = item.outcome === "waived" || item.outcome === "not_applicable";
            return (
              <li
                key={item.id}
                data-testid={`checklist-item-${item.id}`}
                className="group/req -mx-2 flex flex-col gap-1 rounded-md px-2 py-2 transition-colors hover:bg-accent/40"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <ChecklistStatusGlyph item={item} className="mt-0.5" />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className={cn("text-sm font-medium", dimmed && "line-through text-muted-foreground")}>
                          {item.title}
                        </span>
                        {item.strength !== "required" ? (
                          <span className="text-xs text-muted-foreground">{STRENGTH_LABELS[item.strength]}</span>
                        ) : null}
                        {distinctSources > 1 && item.sourceResponsibility ? (
                          <Badge variant="secondary" className="text-xs font-normal">
                            {item.sourceResponsibility}
                          </Badge>
                        ) : null}
                        {item.reviewPhase === "stale" ? (
                          <Badge variant="outline" className="border-destructive/40 text-xs font-normal text-destructive">
                            Stale after edit
                          </Badge>
                        ) : null}
                      </div>

                      <p className="text-xs text-muted-foreground">
                        {item.outcome === "not_applicable" && item.resolutionReason
                          ? `Not applicable — ${item.resolutionReason}`
                          : item.outcome === "waived" && item.resolutionReason
                            ? `Waived — ${item.resolutionReason}`
                            : item.progressLabel
                              ? `${item.progressLabel} · ${item.humanCondition}`
                              : item.horizonLabel
                                ? item.horizonLabel
                                : item.humanCondition}
                      </p>

                      {item.linkedTaskIdentifier && item.outcome === "unmet" ? (
                        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="font-mono">{item.linkedTaskIdentifier}</span>
                          <span>·</span>
                          <span className="truncate">{item.linkedTaskTitle}</span>
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {item.kind === "quality" &&
                    item.outcome === "unmet" &&
                    (item.reviewPhase === "pending_review" || item.reviewPhase === "stale") ? (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-muted-foreground"
                          onClick={() => handleRequestChangesItem(item.id)}
                        >
                          Request changes
                        </Button>
                        <Button type="button" size="xs" onClick={() => handleApproveItem(item.id)}>
                          <Check className="h-3 w-3" />
                          {item.reviewPhase === "stale" ? `Re-approve rev ${record.bodyRevision}` : "Approve"}
                        </Button>
                      </>
                    ) : null}

                    {item.kind !== "quality" && item.outcome === "unmet" && item.strength !== "required" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="text-muted-foreground"
                        onClick={() =>
                          onUpdateRecord((current) => ({
                            ...current,
                            checklist: current.checklist.map((entry) =>
                              entry.id === item.id
                                ? {
                                    ...entry,
                                    outcome: "not_applicable",
                                    resolutionReason: "Marked not applicable for this item.",
                                  }
                                : entry,
                            ),
                          }))
                        }
                      >
                        Skip
                      </Button>
                    ) : null}

                    <ChecklistRowPopover
                      record={record}
                      item={item}
                      defaultOpen={defaultOpenRequirementId === item.id}
                      onSaveItem={(patch) =>
                        onUpdateRecord((current) => ({
                          ...current,
                          checklist: current.checklist.map((entry) =>
                            entry.id === item.id ? { ...entry, ...patch } : entry,
                          ),
                        }))
                      }
                      onMarkNotApplicable={(reason) =>
                        onUpdateRecord((current) => ({
                          ...current,
                          checklist: current.checklist.map((entry) =>
                            entry.id === item.id
                              ? { ...entry, outcome: "not_applicable", resolutionReason: reason }
                              : entry,
                          ),
                        }))
                      }
                      onOpenRequirementFullPage={() =>
                        onOpenRequirementFullPage?.(item.requirementId, item)
                      }
                      onSendToPrimaryChat={onSendToPrimaryChat}
                    />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-label="Record document" className="flex flex-col gap-3 border-t border-border/60 pt-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-foreground">Page</h2>
          {!editingBody ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={() => setEditingBody(true)}
            >
              <Pencil className="h-3 w-3" />
              Edit page
            </Button>
          ) : null}
        </div>

        <ProductionMarkdownEditorSection
          value={record.markdownBody}
          ariaLabel="Record document Markdown body"
          saveLabel="Save page"
          editing={editingBody}
          onEditingChange={setEditingBody}
          onSave={handleSaveMarkdown}
        />
      </section>
    </div>
  );
}

export interface RecordPlanChecklistPreviewProps {
  recordId?: "rec-github-review-bots" | "rec-launch-blog" | "rec-pillar-guide";
  presentation?: "full_page" | "drawer_over_table";
  defaultEditingBody?: boolean;
  defaultOpenRequirementId?: string | null;
  shell?: boolean;
}

export function RecordPlanChecklistPreview({
  recordId = "rec-github-review-bots",
  presentation = "full_page",
  defaultEditingBody = false,
  defaultOpenRequirementId = null,
  shell = true,
}: RecordPlanChecklistPreviewProps) {
  const [recordsMap, setRecordsMap] = useState<Record<string, CoordinatedRecordFixture>>(() =>
    structuredClone(coordinatedRecords),
  );
  const [requirementsCatalog, setRequirementsCatalog] = useState<Record<string, ReusableRequirementItem>>(() =>
    structuredClone(reusableRequirementsCatalog),
  );
  const [activeRecordId, setActiveRecordId] = useState<string>(recordId);
  const [viewMode, setViewMode] = useState<"full_page" | "drawer_over_table">(presentation);
  const [drawerOpen, setDrawerOpen] = useState(presentation === "drawer_over_table");
  const [openFullRequirementId, setOpenFullRequirementId] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<PrimaryAgentChatMessage[]>([]);
  const [chatOpen, setChatOpen] = useState(false);

  const activeRecord = recordsMap[activeRecordId] ?? recordsMap["rec-github-review-bots"]!;

  const updateActiveRecord = (updater: (current: CoordinatedRecordFixture) => CoordinatedRecordFixture) => {
    setRecordsMap((current) => ({
      ...current,
      [activeRecord.id]: updater(current[activeRecord.id]!),
    }));
  };

  const handleSendToPrimary = (msg: PrimaryAgentChatMessage) => {
    setChatMessages((current) => [...current, msg]);
  };

  const handleOpenRequirementPage = (reqId: string, fallback: RecordChecklistAttachment) => {
    if (!requirementsCatalog[reqId]) {
      setRequirementsCatalog((current) => ({
        ...current,
        [reqId]: {
          id: reqId,
          key: reqId.replace(/^req-/, ""),
          title: fallback.title,
          kind: fallback.kind,
          strength: fallback.strength,
          databaseId: activeRecord.databaseId,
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
    setDrawerOpen(false);
    setOpenFullRequirementId(reqId);
  };

  const fullRequirement = openFullRequirementId ? requirementsCatalog[openFullRequirementId] ?? null : null;

  const content = fullRequirement ? (
    <RequirementPageBody
      requirement={fullRequirement}
      backLabel={`Back to ${activeRecord.title}`}
      onBack={() => setOpenFullRequirementId(null)}
      onUpdate={(patch) =>
        setRequirementsCatalog((current) => ({
          ...current,
          [fullRequirement.id]: { ...current[fullRequirement.id]!, ...patch },
        }))
      }
      onSendToPrimaryChat={handleSendToPrimary}
    />
  ) : viewMode === "drawer_over_table" ? (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-6 md:px-8">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="font-mono text-xs text-muted-foreground">marketing/*</p>
          <h1 className="text-xl font-semibold">Campaigns & Deliverables</h1>
        </div>
      </div>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Record</th>
              <th className="px-3 py-2 font-medium">Database</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Plan & requirements</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {Object.values(recordsMap).map((row) => {
              const met = row.checklist.filter(
                (item) => item.outcome === "met" || item.outcome === "waived" || item.outcome === "not_applicable",
              ).length;
              const statusLabel = row.statusOptions.find((opt) => opt.key === row.status)?.label ?? row.status;
              return (
                <tr
                  key={row.id}
                  className={cn(
                    "cursor-pointer transition-colors hover:bg-accent/40",
                    drawerOpen && activeRecord.id === row.id && "bg-accent/30",
                  )}
                  onClick={() => {
                    setActiveRecordId(row.id);
                    setDrawerOpen(true);
                  }}
                >
                  <td className="px-3 py-2.5 font-medium">{row.title}</td>
                  <td className="px-3 py-2.5 font-mono text-xs text-muted-foreground">{row.databasePath}</td>
                  <td className="px-3 py-2.5 text-xs">{statusLabel}</td>
                  <td className="px-3 py-2.5 text-xs text-muted-foreground tabular-nums">
                    {met} of {row.checklist.length} met
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <ResizableSlideOverDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={activeRecord.title}
        subtitle={`${activeRecord.databasePath} / ${activeRecord.recordKey}`}
        defaultWidth={640}
        onExpandFullPage={() => {
          setDrawerOpen(false);
          setViewMode("full_page");
        }}
        expandLabel="Open full record page"
      >
        <RecordCoordinationPane
          mode="drawer"
          record={activeRecord}
          defaultEditingBody={defaultEditingBody}
          defaultOpenRequirementId={defaultOpenRequirementId}
          onUpdateRecord={updateActiveRecord}
          onSelectRelatedRecord={(nextId) => {
            if (recordsMap[nextId]) setActiveRecordId(nextId);
          }}
          onOpenRequirementFullPage={handleOpenRequirementPage}
          onSendToPrimaryChat={handleSendToPrimary}
        />
      </ResizableSlideOverDrawer>
    </div>
  ) : (
    <RecordCoordinationPane
      mode="page"
      record={activeRecord}
      defaultEditingBody={defaultEditingBody}
      defaultOpenRequirementId={defaultOpenRequirementId}
      backLabel={presentation === "drawer_over_table" ? "Back to table" : undefined}
      onBack={
        presentation === "drawer_over_table"
          ? () => {
              setViewMode("drawer_over_table");
              setDrawerOpen(true);
            }
          : undefined
      }
      onUpdateRecord={updateActiveRecord}
      onSelectRelatedRecord={(nextId) => {
        if (recordsMap[nextId]) setActiveRecordId(nextId);
      }}
      onOpenRequirementFullPage={handleOpenRequirementPage}
      onSendToPrimaryChat={handleSendToPrimary}
    />
  );

  return (
    <DesignProposalAccess>
      {shell ? (
        <DesignPageShell
          title={fullRequirement ? "Requirements" : "Databases"}
          sidebar={<DesignSidebar recentTasks={recentTasks.map((item) => item.issue)} onNewTask={() => {}} />}
        >
          <FlyoutAppearanceProvider appearance="default">
            {chatMessages.length > 0 ? (
              <div className="mx-auto w-full max-w-6xl px-4 pt-6 md:px-8">
                <PrimaryAgentChatBanner
                  latestMessage={chatMessages[chatMessages.length - 1] ?? null}
                  onOpenChat={() => setChatOpen(true)}
                  onDismiss={() => setChatMessages([])}
                />
              </div>
            ) : null}
            {content}
            <PrimaryAgentChatDrawer
              open={chatOpen}
              onOpenChange={setChatOpen}
              messages={chatMessages}
              onSendFollowUp={(text) =>
                handleSendToPrimary({
                  id: `chat-followup-${Date.now()}`,
                  sentAt: "Just now",
                  targetBadge: `record:${activeRecord.id}`,
                  contextHeader: `target_type: record\nrecord_id: ${activeRecord.id} (${activeRecord.databasePath}:${activeRecord.recordKey})`,
                  userRequest: text,
                  agentReply: "Applied the update on this record.",
                })
              }
            />
          </FlyoutAppearanceProvider>
        </DesignPageShell>
      ) : (
        <div className="min-h-dvh bg-background text-foreground">{content}</div>
      )}
    </DesignProposalAccess>
  );
}

const meta = {
  id: "design-record-plan-and-reviews",
  title: "Design proposals/Pages/Records/Plan checklist and reviews",
  component: RecordPlanChecklistPreview,
  excludeStories: ["RecordPlanChecklistPreview", "RecordCoordinationPane"],
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/records/item/rec-github-review-bots"],
    docs: {
      description: {
        component:
          "Lightweight Plan & requirements checklist and inline snapshot-bound reviews on Record pages and drag-resizable slide-over drawers. Uses colored semantic StatusGlyph tokens for finished, waiting-on-review, in-progress, and stale items; Paperclip's production MarkdownEditor for editing the Record page; an Open full record page button directly beside Close on drawers; structured visual rule cards with a dedicated On database row; and context-tagged Primary Agent (Maia) prompts.",
      },
    },
    paperclip: {
      capabilities: [
        "records/record-documents-and-tasks",
        "records/schema-and-relations",
        "steering/approval-queue",
      ],
      home: "design-proposals",
      status: "proposed",
      exception:
        "Requested Record Plan Checklist, snapshot-bound review staleness, resizable drawer with full-page expand, and MarkdownEditor integration before production implementation.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses DesignPageShell, DesignSidebar, AgentAvatar, MarkdownEditor, MarkdownBody, StatusGlyph, IssueStatusBadge, Badge, Popover, Sheet, Input, and SelectPopover. Zero raw CEL is exposed to users.",
    },
  },
} satisfies Meta<typeof RecordPlanChecklistPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CampaignPlanChecklist: Story = {
  args: { recordId: "rec-github-review-bots" },
};

export const DeliverableAssetFanInGate: Story = {
  args: { recordId: "rec-launch-blog" },
};

export const SharedBlogPostTwoResponsibilities: Story = {
  args: { recordId: "rec-pillar-guide" },
};

export const SlideOverDrawerOverDatabaseTable: Story = {
  args: { recordId: "rec-github-review-bots", presentation: "drawer_over_table" },
};

export const RequirementEditPopoverOpen: Story = {
  args: { recordId: "rec-github-review-bots", defaultOpenRequirementId: "rreq-docs" },
};

export const EditingMarkdownBrief: Story = {
  args: { recordId: "rec-launch-blog", defaultEditingBody: true },
};

export const Light: Story = {
  args: { recordId: "rec-pillar-guide" },
  globals: { theme: "light" },
};

export const Phone: Story = {
  args: { recordId: "rec-github-review-bots", shell: false },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const BlockedTransitionAndStaleEditJourney: Story = {
  args: { recordId: "rec-launch-blog" },
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);

    await step("Attempting to move to Published while required assets are incomplete explains the blocker", async () => {
      const statusTrigger = await canvas.findByRole("button", { name: "Record status" });
      await userEvent.click(statusTrigger);
      const publishedOption = await within(canvasElement.ownerDocument.body).findByRole("option", {
        name: "Published",
      });
      await userEvent.click(publishedOption);
      await expect(await canvas.findByRole("alert")).toHaveTextContent(
        "Can’t move to Published yet — waiting on All committed visual assets uploaded & approved",
      );
    });

    await step("Editing an approved Markdown page uses Paperclip's MarkdownEditor and marks sign-off Stale", async () => {
      const founderRow = canvas.getByTestId("checklist-item-rreq-blog-founder");
      await expect(founderRow).toHaveTextContent("Approved on revision 3");

      await userEvent.click(canvas.getByRole("button", { name: /Edit page/i }));
      const editor = await canvas.findByRole("textbox", { name: "Record document Markdown body" });
      await expect(canvasElement.querySelector(".paperclip-mdxeditor")).not.toBeNull();
      await userEvent.click(editor);
      await userEvent.type(editor, " Updated positioning claim.");
      await userEvent.click(canvas.getByRole("button", { name: "Save page" }));

      await expect(await canvas.findByText("Doc rev 4")).toBeVisible();
      await expect(canvas.getByTestId("checklist-item-rreq-blog-founder")).toHaveTextContent("Stale after edit");
      await expect(
        within(canvas.getByTestId("checklist-item-rreq-blog-founder")).getByRole("button", {
          name: "Re-approve rev 4",
        }),
      ).toBeVisible();
    });
  },
};

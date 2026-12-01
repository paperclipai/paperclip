import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlignLeft,
  ArrowUp,
  AudioLines,
  Bot,
  ChevronDown,
  ChevronUp,
  FileText,
  Flag,
  Hash,
  ListTodo,
  Maximize2,
  Minus,
  Plus,
  SlidersHorizontal,
  Tag,
  X,
  type LucideIcon,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { HotkeyTooltip } from "@/components/HotkeyTooltip";
import { Kbd } from "@/components/Kbd";
import { RambleCapture } from "@/components/ramble/RambleCapture";
import type { RambleCard } from "@/components/ramble/ramble-parse";
import { newTaskChipClassName } from "@/components/NewTaskComposerChips";
import { cn } from "@/lib/utils";
import { useCompany } from "@/context/CompanyContext";
import { useDialogActions, useDialogState, type QuickAddOptions } from "@/context/DialogContext";
import { useToastActions } from "@/context/ToastContext";
import { issuesApi } from "@/api/issues";
import { agentsApi } from "@/api/agents";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { isAgentTaskTarget } from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";
import { getLastProjectId, trackRecentProject } from "@/lib/recent-projects";
import { trackRecentAssignee } from "@/lib/recent-assignees";
import {
  QUICK_ADD_FIELDS,
  moveQuickAddField,
  useQuickAddPrefs,
  writeQuickAddPrefs,
  type QuickAddField,
  type QuickAddPrefs,
} from "@/lib/quick-add-prefs";
import { QUICK_ADD_ANYWHERE_KEYS, QUICK_RAMBLE_ANYWHERE_KEYS, QUICK_RAMBLE_KEYS, modKeyLabel } from "@/lib/nav-shortcuts";
import {
  parseQuickAdd,
  splitQuickAddLines,
  stripQuickAddToken,
  type QuickAddNamed,
  type QuickAddPriority,
} from "./quick-add-parse";

const PRIORITIES: Array<{ value: QuickAddPriority; label: string; bars: number }> = [
  { value: "critical", label: "Critical", bars: 4 },
  { value: "high", label: "High", bars: 3 },
  { value: "medium", label: "Medium", bars: 2 },
  { value: "low", label: "Low", bars: 1 },
];

const FIELD_META: Record<QuickAddField, { icon: LucideIcon; token: string; hint: string }> = {
  Assignee: { icon: Bot, token: "+", hint: "Type +name in the task name" },
  Priority: { icon: Flag, token: "p1", hint: "Type p1 to p4 in the task name" },
  Labels: { icon: Tag, token: "@", hint: "Type @label in the task name" },
};

export interface QuickAddLabel extends QuickAddNamed {
  color?: string | null;
}

export interface QuickAddProject extends QuickAddNamed {
  private?: boolean;
}

export interface QuickAddDraft {
  title: string;
  description: string | null;
  priority: QuickAddPriority | null;
  agentId: string | null;
  projectId: string | null;
  labelIds: string[];
}

/** The four-step bars from the prototype: filled up to the priority. */
function PriorityBars({ filled }: { filled: number }) {
  return (
    <span aria-hidden className="flex h-3 items-end gap-0.5">
      {[1, 2, 3, 4].map((step) => (
        <span
          key={step}
          data-on={filled >= step}
          data-hot={filled === 4}
          className={cn(
            "w-0.5 rounded-xs bg-border data-[on=true]:bg-muted-foreground data-[on=true]:data-[hot=true]:bg-destructive",
            step === 1 ? "h-1" : step === 2 ? "h-1.5" : step === 3 ? "h-2" : "h-3",
          )}
        />
      ))}
    </span>
  );
}

function Chip({
  name,
  lead,
  value,
  set,
  showLead,
  open,
  onOpenChange,
  onClear,
  hint,
  children,
}: {
  name: string;
  lead: ReactNode;
  value: string;
  set: boolean;
  showLead: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onClear?: () => void;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="inline-flex shrink-0 items-center">
      <DropdownMenu open={open} onOpenChange={onOpenChange} modal={false}>
        <HotkeyTooltip label={hint ?? name} side="bottom">
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`${name}: ${set ? value : "none"}`}
              data-testid={`quick-add-chip-${name.toLowerCase()}`}
              className={cn(newTaskChipClassName, "h-8 px-2.5", onClear && set && "rounded-r-none border-r-0")}
            >
              {showLead || !set ? <span className="text-(--rf-ink-3)">{lead}</span> : null}
              {showLead || set ? <span className={cn("truncate", set && "text-foreground")}>{value}</span> : null}
            </button>
          </DropdownMenuTrigger>
        </HotkeyTooltip>
        <DropdownMenuContent align="start" className="max-h-80 min-w-44 overflow-y-auto">
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
      {onClear && set ? (
        <button
          type="button"
          aria-label={`Clear ${name.toLowerCase()}`}
          onClick={onClear}
          className="inline-flex h-8 items-center rounded-r-md border border-l-0 border-input pr-2 pl-1 text-(--rf-ink-3) transition-colors hover:bg-(--rf-hover) hover:text-foreground"
        >
          <X className="size-3" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

export interface QuickAddComposerProps {
  agents: QuickAddNamed[];
  projects: QuickAddProject[];
  labels: QuickAddLabel[];
  defaultProjectId: string | null;
  /** Compact one-line form for the anywhere shortcut. */
  compact?: boolean;
  prefs: QuickAddPrefs;
  /** Creates the tasks; resolves true when they were all created. */
  onSubmit: (drafts: QuickAddDraft[]) => Promise<boolean>;
  onClose: () => void;
  onRamble: () => void;
  onOpenFullForm: (draft: QuickAddDraft) => void;
  onCustomize: () => void;
  /** The dialog owns Escape; this returns true when the composer used it (leaving Extract tasks). */
  escapeHandlerRef?: MutableRefObject<(() => boolean) | null>;
}

/**
 * The quick add composer from the prototype: a task name that reads shorthand
 * (p1, #project, +agent, @label), a row of chips, a + menu with the rest, and
 * one primary button that adds the task, or starts Ramble while the name is empty.
 */
export function QuickAddComposer({
  agents,
  projects,
  labels,
  defaultProjectId,
  compact,
  prefs,
  onSubmit,
  onClose,
  onRamble,
  onOpenFullForm,
  onCustomize,
  escapeHandlerRef,
}: QuickAddComposerProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [notes, setNotes] = useState("");
  const [priority, setPriority] = useState<QuickAddPriority | null>(null);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(defaultProjectId);
  const [chipLabels, setChipLabels] = useState<string[]>([]);
  const [openChip, setOpenChip] = useState<QuickAddField | "Project" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);

  const ctx = useMemo(() => ({ agents, projects, labels }), [agents, labels, projects]);
  const parsed = useMemo(() => parseQuickAdd(name, ctx), [ctx, name]);
  const effective = {
    priority: parsed.priority ?? priority,
    agentId: parsed.agentId ?? agentId,
    projectId: parsed.projectId ?? projectId,
    labelIds: Array.from(new Set([...parsed.labelIds, ...chipLabels])),
  };
  const lines = useMemo(() => (extracting ? splitQuickAddLines(notes) : []), [extracting, notes]);
  const ready = extracting ? lines.length > 0 : parsed.title.length > 0;
  const showDescription = !extracting && !compact && (prefs.desc || descriptionOpen || description.length > 0);

  const focusName = () => nameRef.current?.focus();

  useEffect(() => {
    if (!escapeHandlerRef) return;
    escapeHandlerRef.current = () => {
      if (!extracting) return false;
      setExtracting(false);
      return true;
    };
    return () => {
      escapeHandlerRef.current = null;
    };
  }, [escapeHandlerRef, extracting]);

  const draftFor = (title: string): QuickAddDraft => ({
    title,
    description: description.trim() || null,
    priority: effective.priority,
    agentId: effective.agentId,
    projectId: effective.projectId,
    labelIds: effective.labelIds,
  });

  const submit = async () => {
    if (!ready || submitting) return;
    setSubmitting(true);
    const drafts = extracting
      ? lines.map((line) => ({ ...draftFor(line), description: null }))
      : [draftFor(parsed.title)];
    const ok = await onSubmit(drafts).finally(() => setSubmitting(false));
    if (ok) onClose();
  };

  const keys = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const mod = event.metaKey || event.ctrlKey;
    if (event.key === "Enter" && (mod || (!extracting && !event.shiftKey && event.currentTarget === nameRef.current))) {
      event.preventDefault();
      void submit();
      return;
    }
    if (event.key === "ArrowDown" && event.currentTarget === nameRef.current && !compact && !extracting) {
      event.preventDefault();
      if (descriptionRef.current) descriptionRef.current.focus();
      else setDescriptionOpen(true);
    }
    if (event.key === "ArrowUp" && event.currentTarget === descriptionRef.current && !description) {
      event.preventDefault();
      focusName();
    }
  };

  const agentName = (id: string | null) => agents.find((agent) => agent.id === id)?.name ?? null;
  const projectName = (id: string | null) => projects.find((project) => project.id === id)?.name ?? null;
  const priorityMeta = PRIORITIES.find((item) => item.value === effective.priority) ?? null;

  const chips: Record<QuickAddField, () => ReactNode> = {
    Assignee: () => (
      <Chip
        key="Assignee"
        name="Assignee"
        lead={prefs.labels ? "Assignee" : <Bot className="size-3.5" aria-hidden />}
        value={agentName(effective.agentId) ?? "Auto"}
        set={effective.agentId !== null}
        showLead={prefs.labels}
        hint={FIELD_META.Assignee.hint}
        open={openChip === "Assignee"}
        onOpenChange={(open) => setOpenChip(open ? "Assignee" : null)}
        onClear={() => {
          setAgentId(null);
          setName((value) => stripQuickAddToken(value, "agent"));
          focusName();
        }}
      >
        <DropdownMenuRadioGroup
          value={effective.agentId ?? ""}
          onValueChange={(value) => {
            setAgentId(value || null);
            setName((current) => stripQuickAddToken(current, "agent"));
            focusName();
          }}
        >
          <DropdownMenuRadioItem value="">Auto</DropdownMenuRadioItem>
          {agents.map((agent) => (
            <DropdownMenuRadioItem key={agent.id} value={agent.id}>
              {agent.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </Chip>
    ),
    Priority: () => (
      <Chip
        key="Priority"
        name="Priority"
        lead={<PriorityBars filled={priorityMeta?.bars ?? 0} />}
        value={priorityMeta?.label ?? "Priority"}
        set={priorityMeta !== null}
        showLead
        hint={FIELD_META.Priority.hint}
        open={openChip === "Priority"}
        onOpenChange={(open) => setOpenChip(open ? "Priority" : null)}
        onClear={() => {
          setPriority(null);
          setName((value) => stripQuickAddToken(value, "priority"));
          focusName();
        }}
      >
        <DropdownMenuRadioGroup
          value={effective.priority ?? ""}
          onValueChange={(value) => {
            setPriority(value as QuickAddPriority);
            setName((current) => stripQuickAddToken(current, "priority"));
            focusName();
          }}
        >
          {PRIORITIES.map((item) => (
            <DropdownMenuRadioItem key={item.value} value={item.value} className="gap-2">
              <PriorityBars filled={item.bars} />
              {item.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </Chip>
    ),
    Labels: () => {
      const names = effective.labelIds.map((id) => labels.find((label) => label.id === id)?.name).filter(Boolean);
      return (
        <Chip
          key="Labels"
          name="Labels"
          lead={prefs.labels ? "Labels" : <Tag className="size-3.5" aria-hidden />}
          value={names.length ? names.map((label) => `@${label}`).join(" ") : "None"}
          set={names.length > 0}
          showLead={prefs.labels}
          hint={FIELD_META.Labels.hint}
          open={openChip === "Labels"}
          onOpenChange={(open) => setOpenChip(open ? "Labels" : null)}
        >
          {labels.length === 0 ? (
            <DropdownMenuItem disabled>No labels yet</DropdownMenuItem>
          ) : (
            labels.map((label) => (
              <DropdownMenuCheckboxItem
                key={label.id}
                checked={effective.labelIds.includes(label.id)}
                onSelect={(event) => event.preventDefault()}
                onCheckedChange={(checked) =>
                  setChipLabels((current) =>
                    checked ? [...current, label.id] : current.filter((id) => id !== label.id),
                  )
                }
              >
                {label.name}
              </DropdownMenuCheckboxItem>
            ))
          )}
        </Chip>
      );
    },
  };

  const isSet: Record<QuickAddField, boolean> = {
    Assignee: effective.agentId !== null,
    Priority: effective.priority !== null,
    Labels: effective.labelIds.length > 0,
  };
  const inRow = prefs.shown;
  const extraChips = QUICK_ADD_FIELDS.filter((field) => !inRow.includes(field) && (isSet[field] || openChip === field));
  const menuFields = QUICK_ADD_FIELDS.filter((field) => !inRow.includes(field));

  const projectChip = (
    <Chip
      key="Project"
      name="Project"
      lead={<Hash className="size-3.5" aria-hidden />}
      value={projectName(effective.projectId) ?? "No project"}
      set={effective.projectId !== null}
      showLead
      hint="Type #project in the task name"
      open={openChip === "Project"}
      onOpenChange={(open) => setOpenChip(open ? "Project" : null)}
    >
      <DropdownMenuRadioGroup
        value={effective.projectId ?? ""}
        onValueChange={(value) => {
          setProjectId(value || null);
          setName((current) => stripQuickAddToken(current, "project"));
          focusName();
        }}
      >
        <DropdownMenuRadioItem value="">No project</DropdownMenuRadioItem>
        {projects.map((project) => (
          <DropdownMenuRadioItem key={project.id} value={project.id}>
            {project.name}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </Chip>
  );

  const plusMenu = (
    <DropdownMenu modal={false}>
      <HotkeyTooltip label="More options" side="bottom">
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="More options"
            data-testid="quick-add-more"
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-(--rf-hover) text-muted-foreground transition-[color,scale] hover:text-foreground active:scale-97 aria-expanded:text-foreground"
          >
            <Plus className="size-4" aria-hidden />
          </button>
        </DropdownMenuTrigger>
      </HotkeyTooltip>
      <DropdownMenuContent align="start" className="min-w-56">
        {extracting ? (
          <DropdownMenuItem onSelect={() => setExtracting(false)}>
            <AlignLeft /> One task instead
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={() => setExtracting(true)}>
            <FileText /> Extract tasks…
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        {!extracting && !compact && !showDescription ? (
          <DropdownMenuItem
            onSelect={() => {
              setDescriptionOpen(true);
            }}
          >
            <AlignLeft /> Description
            <DropdownMenuShortcut>↓</DropdownMenuShortcut>
          </DropdownMenuItem>
        ) : null}
        {menuFields.map((field) => {
          const Icon = FIELD_META[field].icon;
          return (
            <DropdownMenuItem key={field} onSelect={() => window.setTimeout(() => setOpenChip(field), 0)}>
              <Icon /> {field}
              <DropdownMenuShortcut>{FIELD_META[field].token}</DropdownMenuShortcut>
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onOpenFullForm(draftFor(parsed.title))}>
          <Maximize2 /> Open the full form
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onCustomize}>
          <SlidersHorizontal /> Customize quick add…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const nameInput = (
    <input
      ref={nameRef}
      autoFocus
      value={name}
      onChange={(event) => setName(event.target.value)}
      onKeyDown={keys}
      aria-label="Task name"
      autoComplete="off"
      spellCheck={false}
      placeholder={compact ? "Fix the login bug p1 #project +agent" : "Task name"}
      data-testid="quick-add-name"
      className={cn(
        "h-8 w-full min-w-0 bg-transparent text-foreground outline-none placeholder:text-(--rf-ink-3)",
        compact ? "flex-1 text-base" : "text-lg font-medium",
      )}
    />
  );

  return (
    <div
      className="flex flex-col rounded-xl bg-(--rf-raised) shadow-(--rf-overlay-shadow)"
      data-testid="quick-add"
      onKeyDown={(event) => {
        // Typing stays in the composer: bare keys never reach page shortcuts underneath.
        if (event.key !== "Tab" && event.key !== "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.stopPropagation();
        }
      }}
    >
      {extracting ? (
        <div className="flex flex-col gap-2 px-4 pt-3.5">
          <span className="text-xs font-medium text-muted-foreground">Extract tasks</span>
          <textarea
            autoFocus
            rows={3}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            onKeyDown={keys}
            aria-label="Notes to turn into tasks"
            placeholder="Paste notes or a list. Each line becomes a task."
            className="w-full resize-none bg-transparent text-base leading-normal text-foreground outline-none placeholder:text-(--rf-ink-3)"
          />
          {lines.length > 0 ? (
            <span className="text-xs text-muted-foreground">
              {lines.length} {lines.length === 1 ? "task" : "tasks"} · {modKeyLabel()}↵ adds them
            </span>
          ) : null}
        </div>
      ) : !compact ? (
        <div className="flex flex-col gap-0.5 px-4 pt-3.5">
          {nameInput}
          {showDescription ? (
            <textarea
              ref={descriptionRef}
              autoFocus={descriptionOpen && !prefs.desc}
              rows={1}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              onKeyDown={keys}
              aria-label="Description"
              placeholder="Description"
              className="field-sizing-content w-full resize-none bg-transparent text-sm leading-5 text-muted-foreground outline-none placeholder:text-(--rf-ink-3)"
            />
          ) : null}
        </div>
      ) : null}

      <div className={cn("flex gap-1.5 px-3 pt-3 pb-3", compact ? "items-center py-2.5" : "items-start")}>
        {plusMenu}
        {compact && !extracting ? nameInput : null}
        <div className={cn("flex min-w-0 flex-1 flex-wrap items-center gap-1.5", compact && "hidden")}>
          {inRow.map((field) => chips[field]())}
          {extraChips.map((field) => chips[field]())}
          {parsed.unmatched.map((token) => (
            <HotkeyTooltip key={token} label={`Nothing is called ${token.slice(1)}. It won't be set.`} side="bottom">
              <span className="inline-flex h-8 items-center rounded-md border border-dashed border-destructive/50 px-2.5 text-xs text-destructive">
                {token}
              </span>
            </HotkeyTooltip>
          ))}
          {projectChip}
        </div>
        <HotkeyTooltip label="Close" keys={["esc"]} side="bottom">
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="ml-auto flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[background-color,color,scale] hover:bg-(--rf-hover) hover:text-foreground active:scale-97"
          >
            <X className="size-4" aria-hidden />
          </button>
        </HotkeyTooltip>
        <HotkeyTooltip
          label={ready ? (extracting ? `Add ${lines.length} ${lines.length === 1 ? "task" : "tasks"}` : "Add task") : "Ramble"}
          keys={ready ? (extracting ? [modKeyLabel(), "↵"] : ["↵"]) : QUICK_RAMBLE_KEYS}
          side="bottom"
        >
          <button
            type="button"
            aria-label={ready ? "Add task" : extracting ? "Add tasks" : "Ramble"}
            data-testid="quick-add-primary"
            disabled={submitting || (extracting && !ready)}
            onClick={ready ? () => void submit() : onRamble}
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground transition-[opacity,scale] hover:opacity-90 active:scale-97 disabled:opacity-50"
          >
            {ready || extracting ? <ArrowUp className="size-4" aria-hidden /> : <AudioLines className="size-4" aria-hidden />}
          </button>
        </HotkeyTooltip>
      </div>
    </div>
  );
}

/**
 * Customize quick add: which chips sit in the composer's row and which wait in
 * its + menu, and whether chips name what they set. Changes apply to the
 * composer above it as you make them, so it is its own preview.
 */
export function QuickAddCustomize({ prefs, onDone }: { prefs: QuickAddPrefs; onDone: () => void }) {
  const hidden = QUICK_ADD_FIELDS.filter((field) => !prefs.shown.includes(field));
  const row = (field: QuickAddField, content: ReactNode) => {
    const Icon = FIELD_META[field].icon;
    return (
      <div key={field} className="flex h-11 items-center gap-3 border-b border-border px-4 last:border-b-0">
        {content}
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="flex-1 text-sm text-foreground">{field}</span>
      </div>
    );
  };
  const roundButton = "relative flex size-4.5 shrink-0 items-center justify-center rounded-full text-background after:absolute after:-inset-2 active:scale-97";
  return (
    <div className="mt-3 flex flex-col gap-4 rounded-xl bg-(--rf-raised) p-4 shadow-(--rf-overlay-shadow)" data-testid="quick-add-customize">
      <div className="flex items-start gap-3">
        <p className="flex-1 text-sm text-pretty text-muted-foreground">
          Choose what sits in the composer's row and what waits in its + menu. Project is always in the row, last.
        </p>
        <button
          type="button"
          onClick={onDone}
          className="h-7 shrink-0 rounded-md border border-input px-2.5 text-xs text-foreground transition-colors hover:bg-(--rf-hover)"
        >
          Done
        </button>
      </div>
      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">In the row</h3>
        <div className="rounded-lg border border-border">
          {prefs.shown.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Only Project. Add a chip from the list below.</p>
          ) : (
            prefs.shown.map((field, index) =>
              row(
                field,
                <>
                  <button
                    type="button"
                    aria-label={`Move ${field} to the + menu`}
                    onClick={() => writeQuickAddPrefs({ shown: prefs.shown.filter((item) => item !== field) })}
                    className={cn(roundButton, "bg-destructive")}
                  >
                    <Minus className="size-3" aria-hidden />
                  </button>
                  <span className="order-last flex items-center">
                    <button
                      type="button"
                      aria-label={`Move ${field} up`}
                      disabled={index === 0}
                      onClick={() => writeQuickAddPrefs({ shown: moveQuickAddField(prefs.shown, field, -1) })}
                      className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground disabled:opacity-30"
                    >
                      <ChevronUp className="size-4" aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label={`Move ${field} down`}
                      disabled={index === prefs.shown.length - 1}
                      onClick={() => writeQuickAddPrefs({ shown: moveQuickAddField(prefs.shown, field, 1) })}
                      className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground disabled:opacity-30"
                    >
                      <ChevronDown className="size-4" aria-hidden />
                    </button>
                  </span>
                </>,
              ),
            )
          )}
        </div>
      </section>
      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">In the + menu</h3>
        <div className="rounded-lg border border-border">
          {hidden.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Everything is in the row. Extract tasks stays in the + menu.</p>
          ) : (
            hidden.map((field) =>
              row(
                field,
                <>
                  <button
                    type="button"
                    aria-label={`Show ${field} in the row`}
                    onClick={() => writeQuickAddPrefs({ shown: [...prefs.shown, field] })}
                    className={cn(roundButton, "bg-(--status-task-done)")}
                  >
                    <Plus className="size-3" aria-hidden />
                  </button>
                  <Kbd keys={FIELD_META[field].token} className="order-last ml-0" />
                </>,
              ),
            )
          )}
        </div>
      </section>
      <section className="flex flex-col rounded-lg border border-border">
        {(
          [
            ["labels", "Show action labels", "Chips name what they set, like “Assignee Auto”. Off, they show only the value or the icon."],
            ["desc", "Show description", "Keep the Description line under the task name. Off, it waits in the + menu, or press ↓ from the name."],
          ] as const
        ).map(([key, title, sub]) => (
          <label key={key} className="flex items-center gap-4 border-b border-border px-4 py-3 last:border-b-0">
            <span className="flex flex-1 flex-col gap-0.5">
              <span className="text-sm text-foreground">{title}</span>
              <span className="text-xs text-muted-foreground">{sub}</span>
            </span>
            <ToggleSwitch
              checked={prefs[key]}
              aria-label={title}
              onCheckedChange={(checked) => writeQuickAddPrefs({ [key]: checked })}
            />
          </label>
        ))}
      </section>
    </div>
  );
}

/** The Ramble face of the quick add: the prototype's warm panel around Hex dictation. */
function RamblePanel(props: ComponentProps<typeof RambleCapture>) {
  return (
    <div className="relative overflow-hidden rounded-xl bg-(--rf-raised) shadow-(--rf-overlay-shadow)" data-testid="quick-ramble">
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-linear-to-t from-primary/10 to-transparent" />
      <div className="relative">
        <RambleCapture {...props} />
      </div>
    </div>
  );
}

function useQuickAddData(companyId: string | null, enabled: boolean) {
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId ?? "__none__"),
    queryFn: () => agentsApi.list(companyId!),
    enabled: enabled && !!companyId,
  });
  const projectsQuery = useQuery({ ...companyProjectsQuery(companyId ?? "__none__"), enabled: enabled && !!companyId });
  const labelsQuery = useQuery({
    queryKey: queryKeys.issues.labels(companyId ?? "__none__"),
    queryFn: () => issuesApi.listLabels(companyId!),
    enabled: enabled && !!companyId,
  });
  const agents = useMemo(
    () => (agentsQuery.data ?? []).filter(isAgentTaskTarget).map((agent) => ({ id: agent.id, name: agent.name })),
    [agentsQuery.data],
  );
  const projects = useMemo(
    () =>
      (projectsQuery.data ?? [])
        .filter((project) => !project.archivedAt)
        .map((project) => ({ id: project.id, name: project.name, private: project.visibility === "private" })),
    [projectsQuery.data],
  );
  const labels = useMemo(
    () => (labelsQuery.data ?? []).map((label) => ({ id: label.id, name: label.name, color: label.color })),
    [labelsQuery.data],
  );
  return { agents, projects, labels };
}

/**
 * The quick add dialog, mounted once for the whole board. Opens from Q (or N,
 * C), ⇧Q for Ramble, the rail's New task, the command menu, and from anywhere
 * in Paperclip with ⌥Space and ⌥⇧R.
 */
export function QuickAddDialog() {
  const { quickAdd } = useDialogState();
  const { closeQuickAdd } = useDialogActions();
  return (
    <Dialog open={quickAdd !== null} onOpenChange={(open) => (open ? undefined : closeQuickAdd())}>
      {quickAdd ? <QuickAddSurface key={`${quickAdd.mode}-${quickAdd.anywhere ? 1 : 0}`} options={quickAdd} /> : null}
    </Dialog>
  );
}

function QuickAddSurface({ options }: { options: QuickAddOptions }) {
  const { selectedCompanyId, selectedCompany } = useCompany();
  const { closeQuickAdd, openNewIssue } = useDialogActions();
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const prefs = useQuickAddPrefs();
  const { agents, projects, labels } = useQuickAddData(selectedCompanyId, true);
  const [mode, setMode] = useState(options.mode ?? "type");
  const [customizing, setCustomizing] = useState(false);
  const escapeRef = useRef<(() => boolean) | null>(null);
  const rambleKeys = useRef(new Map<string, string>());

  const defaultProjectId = useMemo(() => {
    if (options.projectId) return options.projectId;
    const last = selectedCompanyId ? getLastProjectId(selectedCompanyId) : undefined;
    return last && projects.some((project) => project.id === last) ? last : null;
  }, [options.projectId, projects, selectedCompanyId]);

  const create = useCallback(
    async (drafts: Array<QuickAddDraft & { idempotencyKey?: string }>) => {
      const companyId = selectedCompanyId;
      if (!companyId) return { created: [] as Array<{ ref: string }>, failed: drafts };
      const created: Array<{ ref: string }> = [];
      const failed: typeof drafts = [];
      for (const draft of drafts) {
        const project = projects.find((item) => item.id === draft.projectId);
        try {
          const issue = await issuesApi.create(companyId, {
            title: draft.title.trim(),
            ...(draft.description ? { description: draft.description } : {}),
            status: "todo",
            priority: draft.priority ?? "medium",
            ...(draft.agentId ? { assigneeAgentId: draft.agentId } : {}),
            ...(draft.projectId ? { projectId: draft.projectId } : {}),
            ...(draft.labelIds.length ? { labelIds: draft.labelIds } : {}),
            ...(project?.private ? { visibility: "private" } : {}),
            idempotencyKey: draft.idempotencyKey ?? createUuid(),
          });
          created.push({ ref: issue.identifier ?? issue.id });
          if (issue.projectId) trackRecentProject(issue.projectId, companyId);
          if (issue.assigneeAgentId) trackRecentAssignee(issue.assigneeAgentId, companyId);
        } catch {
          failed.push(draft);
        }
      }
      if (created.length > 0) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.listMineByMe(companyId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.listTouchedByMe(companyId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
        const prefix = selectedCompany?.issuePrefix?.trim();
        const first = created[0]!.ref;
        pushToast({
          title: created.length === 1 ? `Added ${first}` : `Added ${created.length} tasks`,
          ...(failed.length > 0
            ? { body: `${failed.length} more couldn't be added.`, tone: "warn" as const }
            : { tone: "success" as const }),
          action: created.length === 1 && prefix ? { label: `Open ${first}`, href: `/${prefix}/issues/${first}` } : undefined,
        });
      } else if (failed.length > 0) {
        pushToast({ title: failed.length === 1 ? "Couldn't add the task" : "Couldn't add the tasks", body: "Nothing was added. Try again.", tone: "error" });
      }
      return { created, failed };
    },
    [projects, pushToast, queryClient, selectedCompany?.issuePrefix, selectedCompanyId],
  );

  const fileRamble = useCallback(
    async (cards: RambleCard[]): Promise<RambleCard[]> => {
      const drafts = cards.map((card) => {
        let idempotencyKey = rambleKeys.current.get(card.key);
        if (!idempotencyKey) {
          idempotencyKey = createUuid();
          rambleKeys.current.set(card.key, idempotencyKey);
        }
        return {
          title: card.title,
          description: null,
          priority: card.priority,
          agentId: card.agentId,
          projectId: card.projectId,
          labelIds: [],
          idempotencyKey,
          card,
        };
      });
      const { failed } = await create(drafts);
      const failedKeys = new Set(failed.map((draft) => (draft as (typeof drafts)[number]).card.key));
      for (const card of cards) if (!failedKeys.has(card.key)) rambleKeys.current.delete(card.key);
      const remaining = cards.filter((card) => failedKeys.has(card.key));
      if (remaining.length === 0) closeQuickAdd();
      return remaining;
    },
    [closeQuickAdd, create],
  );

  const anywhere = options.anywhere === true;
  const keys = mode === "ramble" ? QUICK_RAMBLE_ANYWHERE_KEYS : QUICK_ADD_ANYWHERE_KEYS;

  return (
    <DialogContent
      showCloseButton={false}
      data-testid="quick-add-dialog"
      onEscapeKeyDown={(event) => {
        if (escapeRef.current?.()) event.preventDefault();
        else if (customizing) {
          event.preventDefault();
          setCustomizing(false);
        }
      }}
      className={cn(
        "gap-0 border-0 bg-transparent p-0 shadow-none sm:max-w-(--sz-680px) md:translate-y-0",
        anywhere ? "md:top-(--sz-96px)" : "md:top-(--sz-140px)",
      )}
    >
      <DialogTitle className="sr-only">{mode === "ramble" ? "Ramble" : "Quick add"}</DialogTitle>
      <DialogDescription className="sr-only">
        Type a task name. p1 to p4 sets priority, #project, +agent and @label set the rest. Enter adds it.
      </DialogDescription>
      {anywhere ? (
        <p className="mb-3 text-center text-xs text-muted-foreground">
          {mode === "ramble" ? "Quick Ramble" : "Quick add"} from anywhere in Paperclip · {keys.join(" ")} · Esc closes
        </p>
      ) : null}
      {mode === "ramble" ? (
        <RamblePanel
          agents={agents}
          projects={projects}
          defaultProjectId={defaultProjectId}
          onFile={fileRamble}
          onExit={() => setMode("type")}
          escapeHandlerRef={escapeRef}
        />
      ) : (
        <>
          <QuickAddComposer
            agents={agents}
            projects={projects}
            labels={labels}
            defaultProjectId={defaultProjectId}
            compact={anywhere}
            prefs={prefs}
            escapeHandlerRef={escapeRef}
            onSubmit={async (drafts) => (await create(drafts)).failed.length === 0}
            onClose={closeQuickAdd}
            onRamble={() => setMode("ramble")}
            onCustomize={() => setCustomizing(true)}
            onOpenFullForm={(draft) => {
              closeQuickAdd();
              openNewIssue({
                ...(draft.title ? { title: draft.title } : {}),
                ...(draft.description ? { description: draft.description } : {}),
                ...(draft.priority ? { priority: draft.priority } : {}),
                ...(draft.projectId ? { projectId: draft.projectId } : {}),
                ...(draft.agentId ? { assigneeAgentId: draft.agentId } : {}),
              });
            }}
          />
          {customizing ? <QuickAddCustomize prefs={prefs} onDone={() => setCustomizing(false)} /> : null}
        </>
      )}
    </DialogContent>
  );
}

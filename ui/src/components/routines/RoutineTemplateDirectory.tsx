import { useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  Plus,
} from "lucide-react";
import type {
  InstallRoutineTemplateInput,
  InstallRoutineTemplateResult,
  RoutineTemplateCategory,
  RoutineTemplateDetail,
  RoutineTemplateSummary,
} from "@paperclipai/shared";
import { CatalogTile } from "@/components/CatalogTile";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { TemplateIcon } from "./TemplateIcon";
import {
  RoutineTemplateInspectorBody,
  type RoutineTemplateInspectorBodyProps,
} from "./RoutineTemplateInspector";
import {
  buildAppsConnectHref,
  formatServiceLabel,
  localTimeZone,
  resolveRequiredConnections,
  ROUTINE_TEMPLATE_CATEGORY_OPTIONS,
  type RoutineTemplateAgentOption,
  type RoutineTemplateProjectOption,
} from "./routine-template-helpers";

export type {
  RoutineTemplateAgentOption,
  RoutineTemplateProjectOption,
  RoutineTemplateInspectorBodyProps,
};
export { RoutineTemplateInspectorBody };

/** Single tile in the Routines Directory — reuses Paperclip's shared CatalogTile. */
export function RoutineTemplateTile({
  template,
  onOpen,
  onQuickInstall,
}: {
  template: RoutineTemplateSummary;
  onOpen: (template: RoutineTemplateSummary) => void;
  onQuickInstall?: (template: RoutineTemplateSummary) => void;
}) {
  const isInstalled = template.alreadyInstalled || template.installedRoutines.length > 0;
  const requiredConnections = template.connections.filter((conn) => conn.required);
  const missing = requiredConnections.filter((conn) => conn.status === "missing");
  const connected = requiredConnections.filter((conn) => conn.status === "connected");

  const readinessLabel =
    missing.length > 0
      ? `Needs ${missing.map((c) => formatServiceLabel(c.service)).join(", ")}`
      : connected.length > 0
        ? connected.map((c) => formatServiceLabel(c.service)).join(", ")
        : "Ready";

  return (
    <CatalogTile
      data-template-slug={template.slug}
      name={template.name}
      icon={<TemplateIcon icon={template.icon} />}
      description={template.tagline}
      onOpen={() => onOpen(template)}
      actions={
        <div className="relative z-10 flex shrink-0 items-center gap-1">
          {onQuickInstall && !isInstalled ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-8 rounded-lg bg-foreground/5 opacity-0 transition-opacity hover:bg-foreground/10 group-hover:opacity-100 focus-visible:opacity-100"
              title={`Inspect & install ${template.name}`}
              aria-label={`Inspect and install ${template.name}`}
              onClick={(event) => {
                event.stopPropagation();
                onQuickInstall(template);
              }}
            >
              <Plus className="size-4" aria-hidden="true" />
            </Button>
          ) : null}
          {isInstalled ? (
            <span
              className="grid size-8 shrink-0 place-items-center rounded-lg bg-success-surface text-success"
              title="Installed"
            >
              <Check className="size-4" aria-hidden="true" />
              <span className="sr-only">Installed</span>
            </span>
          ) : null}
        </div>
      }
    >
      <div className="mt-auto flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          <CalendarClock className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{template.defaultCadenceLabel}</span>
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1",
            missing.length > 0
              ? "text-warning"
              : requiredConnections.length === 0
                ? "text-success"
                : "text-muted-foreground",
          )}
        >
          {missing.length > 0 ? (
            <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
          ) : requiredConnections.length === 0 ? (
            <Check className="size-3 shrink-0" aria-hidden="true" />
          ) : null}
          <span>{readinessLabel}</span>
        </span>
      </div>
    </CatalogTile>
  );
}



export interface RoutineTemplateDirectoryProps {
  templates: readonly (RoutineTemplateSummary | RoutineTemplateDetail)[];
  agents?: readonly RoutineTemplateAgentOption[];
  projects?: readonly RoutineTemplateProjectOption[];
  timezone?: string;
  initialCategory?: RoutineTemplateCategory | null;
  initialQuery?: string;
  initialSelectedSlug?: string | null;
  /** Controlled selection for pages fetching `GET /routine-templates/:ref` on demand. */
  selectedSlug?: string | null;
  onSelectedSlugChange?: (slug: string | null) => void;
  selectedDetail?: RoutineTemplateDetail | null;
  selectedDetailLoading?: boolean;
  selectedDetailError?: string | null;
  onRetrySelectedDetail?: () => void;
  onInstall: (
    template: RoutineTemplateSummary,
    input: InstallRoutineTemplateInput,
  ) => Promise<InstallRoutineTemplateResult>;
  onOpenRoutine?: (routineId: string) => void;
  onRunRoutine?: (routineId: string) => void;
  onConnectService?: (service: string) => void;
  connectHrefForService?: (service: string) => string;
  routineHref?: (routineId: string) => string;
}

/** Main directory grid surface with search, category pills, ready filter, and right-side Sheet Inspector. */
export function RoutineTemplateDirectory({
  templates,
  agents = [],
  projects = [],
  timezone = localTimeZone(),
  initialCategory = null,
  initialQuery = "",
  initialSelectedSlug = null,
  selectedSlug: controlledSlug,
  onSelectedSlugChange,
  selectedDetail,
  selectedDetailLoading = false,
  selectedDetailError = null,
  onRetrySelectedDetail,
  onInstall,
  onOpenRoutine,
  onRunRoutine,
  onConnectService,
  connectHrefForService,
  routineHref,
}: RoutineTemplateDirectoryProps) {
  const [query, setQuery] = useState(initialQuery);
  const [category, setCategory] = useState<RoutineTemplateCategory | null>(initialCategory);
  const [readyOnly, setReadyOnly] = useState(false);
  const [internalSelectedSlug, setInternalSelectedSlug] = useState<string | null>(
    initialSelectedSlug,
  );

  const isControlledSelection = controlledSlug !== undefined;
  const activeSlug = isControlledSelection ? controlledSlug : internalSelectedSlug;

  function setActiveSlug(next: string | null) {
    if (!isControlledSelection) {
      setInternalSelectedSlug(next);
    }
    onSelectedSlugChange?.(next);
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return templates.filter((template) => {
      if (category && template.category !== category) return false;
      if (
        readyOnly &&
        template.connections.some((conn) => conn.required && conn.status === "missing")
      ) {
        return false;
      }
      if (!q) return true;
      return `${template.name} ${template.tagline} ${template.category} ${template.tags.join(" ")} ${template.connections
        .map((c) => formatServiceLabel(c.service))
        .join(" ")}`
        .toLowerCase()
        .includes(q);
    });
  }, [templates, category, readyOnly, query]);

  const selectedTemplate = useMemo(
    () => (activeSlug ? templates.find((t) => t.slug === activeSlug) ?? null : null),
    [activeSlug, templates],
  );

  return (
    <div className="space-y-5">
      {/* Search + filter controls */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setCategory(null)}
            className={cn(
              "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
              category === null
                ? "bg-selected text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            All
          </button>
          {ROUTINE_TEMPLATE_CATEGORY_OPTIONS.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setCategory(cat.id)}
              className={cn(
                "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                category === cat.id
                  ? "bg-selected text-foreground"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              {cat.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="w-full sm:w-60">
            <ToolbarSearch
              query={query}
              onQueryChange={setQuery}
              label="Search routine templates"
              placeholder="Search templates…"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(
              "h-9 text-xs",
              readyOnly && "border-foreground/30 bg-selected text-foreground",
            )}
            aria-pressed={readyOnly}
            onClick={() => setReadyOnly((prev) => !prev)}
          >
            <Check className="size-3.5" aria-hidden="true" />
            Ready now
          </Button>
        </div>
      </div>

      {/* Results grid */}
      {filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
          <p className="text-sm font-medium text-foreground">No routine templates match</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Try clearing your search or category filter.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={() => {
              setQuery("");
              setCategory(null);
              setReadyOnly(false);
            }}
          >
            Reset filters
          </Button>
        </div>
      ) : (
        <div
          role="list"
          aria-label="Installable routine templates"
          className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3"
        >
          {filtered.map((template) => (
            <RoutineTemplateTile
              key={template.key}
              template={template}
              onOpen={(item) => setActiveSlug(item.slug)}
              onQuickInstall={(item) => setActiveSlug(item.slug)}
            />
          ))}
        </div>
      )}

      {/* Template Inspector Sheet */}
      <Sheet open={Boolean(selectedTemplate)} onOpenChange={(open) => !open && setActiveSlug(null)}>
        <SheetContent
          side="right"
          className="w-full gap-0 p-0 sm:max-w-xl"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{selectedTemplate?.name ?? "Routine template"}</SheetTitle>
            <SheetDescription>Inspect instructions and install as an editable routine.</SheetDescription>
          </SheetHeader>
          {selectedTemplate ? (
            <RoutineTemplateInspectorBody
              key={selectedTemplate.slug}
              template={selectedTemplate}
              detail={selectedDetail}
              detailLoading={selectedDetailLoading}
              detailError={selectedDetailError}
              onRetryDetail={onRetrySelectedDetail}
              agents={agents}
              projects={projects}
              timezone={timezone}
              onInstall={(input) => onInstall(selectedTemplate, input)}
              onCancel={() => setActiveSlug(null)}
              onOpenRoutine={
                onOpenRoutine
                  ? (id) => {
                      setActiveSlug(null);
                      onOpenRoutine(id);
                    }
                  : undefined
              }
              onRunRoutine={onRunRoutine}
              onConnectService={onConnectService}
              connectHrefForService={connectHrefForService}
              routineHref={routineHref}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}

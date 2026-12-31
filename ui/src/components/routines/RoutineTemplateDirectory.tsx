import { useMemo, useState, type ReactNode } from "react";
import { Check, Filter, Plus } from "lucide-react";
import type {
  InstallRoutineTemplateInput,
  InstallRoutineTemplateResult,
  RoutineTemplateCreator,
  RoutineTemplateDetail,
  RoutineTemplateInstaller,
  RoutineTemplateSummary,
} from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { CatalogTile } from "@/components/CatalogTile";
import { deriveInitials } from "@/components/Identity";
import { PaperclipMark } from "@/components/PaperclipLockup";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FlyoutHeader } from "@/components/ui/flyout";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { TemplateIcon } from "./TemplateIcon";
import {
  RoutineTemplateInspectorBody,
  type RoutineTemplateInspectorBodyProps,
} from "./RoutineTemplateInspector";
import {
  formatCategoryLabel,
  formatServiceLabel,
  groupRoutineTemplatesBySection,
  localTimeZone,
  resolveTemplateCreator,
  type RoutineTemplateAgentOption,
  type RoutineTemplateProjectOption,
} from "./routine-template-helpers";

export type {
  RoutineTemplateAgentOption,
  RoutineTemplateProjectOption,
  RoutineTemplateInspectorBodyProps,
};
export { RoutineTemplateInspectorBody };

function CreatorAvatar({ creator }: { creator: RoutineTemplateCreator }) {
  if (creator.kind === "paperclip") {
    return (
      <span
        aria-hidden="true"
        className="grid size-4 shrink-0 place-items-center rounded-full bg-foreground text-background"
      >
        <PaperclipMark decorative className="size-2.5" />
      </span>
    );
  }
  if (creator.kind === "agent") {
    return (
      <AgentAvatar
        agent={{
          id: creator.id,
          name: creator.name,
          appearance: creator.appearance,
          avatarUrl: creator.avatarUrl,
        }}
        name={creator.name}
        size={16}
        className="shrink-0"
      />
    );
  }
  return (
    <Avatar size="xs" aria-hidden="true" className="size-4 shrink-0">
      {creator.avatarUrl ? <AvatarImage src={creator.avatarUrl} alt="" /> : null}
      <AvatarFallback className="text-xs">{deriveInitials(creator.name)}</AvatarFallback>
    </Avatar>
  );
}

const MAX_VISIBLE_INSTALLER_AVATARS = 3;

function InstalledByAvatars({ installers }: { installers: readonly RoutineTemplateInstaller[] }) {
  if (installers.length === 0) return null;
  const visible = installers.slice(0, MAX_VISIBLE_INSTALLER_AVATARS);
  const overflow = installers.length - visible.length;
  const names = installers.map((person) => person.name).join(", ");

  return (
    <div
      className="flex shrink-0 items-center gap-1.5"
      title={`Installed by ${names}`}
      aria-label={`Installed by ${names}`}
      data-testid="template-installed-by"
    >
      <span className="text-xs text-muted-foreground">Installed by</span>
      <div className="flex items-center -space-x-1.5">
        {visible.map((installer) =>
          installer.kind === "agent" ? (
            <span
              key={`${installer.kind}:${installer.id}`}
              className="rounded-full ring-2 ring-background"
            >
              <AgentAvatar
                agent={{
                  id: installer.id,
                  name: installer.name,
                  appearance: installer.appearance,
                  avatarUrl: installer.avatarUrl,
                }}
                name={installer.name}
                size={20}
              />
            </span>
          ) : (
            <Avatar
              key={`${installer.kind}:${installer.id}`}
              size="xs"
              className="size-4.5 ring-2 ring-background"
            >
              {installer.avatarUrl ? (
                <AvatarImage src={installer.avatarUrl} alt={installer.name} />
              ) : null}
              <AvatarFallback className="text-xs">
                {deriveInitials(installer.name)}
              </AvatarFallback>
            </Avatar>
          ),
        )}
        {overflow > 0 ? (
          <span className="grid size-4.5 place-items-center rounded-full bg-muted text-xs font-medium text-muted-foreground ring-2 ring-background">
            +{overflow}
          </span>
        ) : null}
      </div>
    </div>
  );
}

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
  const creator = resolveTemplateCreator(template);
  const installedBy = template.installedBy ?? [];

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
              title={`Install ${template.name}`}
              aria-label={`Install ${template.name}`}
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
        <span
          className="inline-flex min-w-0 items-center gap-1.5 truncate"
          data-testid="template-creator"
        >
          <CreatorAvatar creator={creator} />
          <span className="truncate">{creator.name}</span>
        </span>
        <InstalledByAvatars installers={installedBy} />
      </div>
    </CatalogTile>
  );
}

export interface RoutineTemplateDirectoryProps {
  scope?: ReactNode;
  templates: readonly (RoutineTemplateSummary | RoutineTemplateDetail)[];
  agents?: readonly RoutineTemplateAgentOption[];
  projects?: readonly RoutineTemplateProjectOption[];
  primaryAgentId?: string | null;
  timezone?: string;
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

const ROUTINE_DIRECTORY_GRID = "grid gap-3 sm:grid-cols-2 xl:grid-cols-3";

function RoutineTemplateShelf({
  id,
  title,
  count,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex scroll-mt-6 flex-col gap-3">
      <div className="flex min-h-8 items-center justify-between gap-4">
        <h2 id={`${id}-title`} className="text-base font-semibold text-foreground">
          {title}
          {count === undefined ? null : (
            <span className="font-normal text-muted-foreground tabular-nums">
              {" "}
              ({count.toLocaleString()})
            </span>
          )}
        </h2>
      </div>
      <div role="list" aria-label={title} className={ROUTINE_DIRECTORY_GRID}>
        {children}
      </div>
    </section>
  );
}

export function RoutineTemplateDirectory({
  scope,
  templates,
  agents = [],
  projects = [],
  primaryAgentId = null,
  timezone = localTimeZone(),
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
  const [creatorFilter, setCreatorFilter] = useState<string | null>(null);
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

  const creatorOptions = useMemo(() => {
    const byId = new Map<string, RoutineTemplateCreator>();
    for (const template of templates) {
      const creator = resolveTemplateCreator(template);
      if (!byId.has(creator.id)) {
        byId.set(creator.id, creator);
      }
    }
    return Array.from(byId.values());
  }, [templates]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return templates.filter((template) => {
      const creator = resolveTemplateCreator(template);
      if (creatorFilter && creator.id !== creatorFilter) return false;
      if (!q) return true;
      return `${template.name} ${template.tagline} ${creator.name} ${template.category} ${formatCategoryLabel(template.category)} ${template.tags.join(" ")} ${template.connections
        .map((c) => formatServiceLabel(c.service))
        .join(" ")}`
        .toLowerCase()
        .includes(q);
    });
  }, [templates, creatorFilter, query]);

  const showCategorizedShelves = query.trim().length === 0 && creatorFilter === null;
  const sections = useMemo(
    () => (showCategorizedShelves ? groupRoutineTemplatesBySection(filtered) : null),
    [filtered, showCategorizedShelves],
  );

  const selectedTemplate = useMemo(
    () => (activeSlug ? templates.find((t) => t.slug === activeSlug) ?? null : null),
    [activeSlug, templates],
  );

  const activeFilterCount = creatorFilter ? 1 : 0;

  return (
    <div className="space-y-6">
      <header
        data-canonical-toolbar="routine-directory"
        role="toolbar"
        aria-label="Routine template controls"
        className="design-page-toolbar"
      >
        {scope ? <div className="shrink-0">{scope}</div> : null}
        <div
          data-testid="routine-directory-controls"
          className="ml-auto flex w-full min-w-0 items-center justify-end gap-1.5 sm:w-auto"
        >
          <div className="min-w-0 flex-1 sm:w-72 sm:flex-none [&_.design-task-search]:w-full!">
            <ToolbarSearch
              query={query}
              onQueryChange={setQuery}
              label="Search routine templates"
              placeholder="Search templates…"
              inputType="search"
            />
          </div>
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="shrink-0"
                title="Filter"
                aria-label={
                  activeFilterCount > 0
                    ? `Filter templates (${activeFilterCount})`
                    : "Filter templates"
                }
                data-active={activeFilterCount > 0 || undefined}
              >
                <Filter className="size-4" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-56 p-0">
              <FlyoutHeader className="flex items-center justify-between">
                <span>Creator</span>
                {creatorFilter ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setCreatorFilter(null)}
                  >
                    Clear
                  </Button>
                ) : null}
              </FlyoutHeader>
              <div className="space-y-0.5 p-2">
                <button
                  type="button"
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors",
                    creatorFilter === null
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                  onClick={() => setCreatorFilter(null)}
                >
                  <span>All creators</span>
                  {creatorFilter === null ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : null}
                </button>
                {creatorOptions.map((creator) => (
                  <button
                    key={creator.id}
                    type="button"
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors",
                      creatorFilter === creator.id
                        ? "bg-selected font-medium text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                    onClick={() =>
                      setCreatorFilter((current) => (current === creator.id ? null : creator.id))
                    }
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <CreatorAvatar creator={creator} />
                      <span className="truncate">{creator.name}</span>
                    </span>
                    {creatorFilter === creator.id ? (
                      <Check className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : null}
                  </button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </header>

      {/* Results grid */}
      {filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
          <p className="text-sm font-medium text-foreground">No routine templates match</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Try clearing your search or creator filter.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={() => {
              setQuery("");
              setCreatorFilter(null);
            }}
          >
            Reset filters
          </Button>
        </div>
      ) : sections ? (
        <div className="flex flex-col gap-10" data-testid="routine-directory-sections">
          {sections.mostUsed.length > 0 ? (
            <RoutineTemplateShelf id="routines-most-used" title="Most Used">
              {sections.mostUsed.map((template) => (
                <RoutineTemplateTile
                  key={`most-used:${template.key}`}
                  template={template}
                  onOpen={(item) => setActiveSlug(item.slug)}
                  onQuickInstall={(item) => setActiveSlug(item.slug)}
                />
              ))}
            </RoutineTemplateShelf>
          ) : null}
          {sections.categories.map((group) => (
            <RoutineTemplateShelf
              key={group.id}
              id={`routines-category-${group.id}`}
              title={group.label}
              count={group.templates.length}
            >
              {group.templates.map((template) => (
                <RoutineTemplateTile
                  key={`${group.id}:${template.key}`}
                  template={template}
                  onOpen={(item) => setActiveSlug(item.slug)}
                  onQuickInstall={(item) => setActiveSlug(item.slug)}
                />
              ))}
            </RoutineTemplateShelf>
          ))}
        </div>
      ) : (
        <div
          role="list"
          aria-label="Installable routine templates"
          className={ROUTINE_DIRECTORY_GRID}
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

      {/* Centered Install Modal */}
      <Dialog open={Boolean(selectedTemplate)} onOpenChange={(open) => !open && setActiveSlug(null)}>
        <DialogContent
          className="flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl lg:max-w-5xl"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>{selectedTemplate?.name ?? "Routine template"}</DialogTitle>
            <DialogDescription>Configure and install this routine template.</DialogDescription>
          </DialogHeader>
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
              primaryAgentId={primaryAgentId}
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
        </DialogContent>
      </Dialog>
    </div>
  );
}

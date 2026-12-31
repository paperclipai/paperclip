import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  ExternalLink,
  ListTodo,
  Lock,
  Maximize2,
  MoreHorizontal,
  Plus,
  X,
} from "lucide-react";
import {
  RECORD_ISSUE_LINK_RELATIONSHIPS,
  type CompanyRecord,
  type CompanyRecordDetail,
  type RecordAttachmentMetadata,
  type RecordColumn,
  type RecordDatabase,
  type RecordHydratedAttachment,
  type RecordIssueLinkRelationship,
  type RecordLinkedIssueSummary,
} from "@paperclipai/shared";
import { recordsApi, useRecordDetailMutations } from "@/api/records";
import type { MentionOption } from "@/components/MarkdownEditor";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { detailTitleClassName } from "@/lib/detailTypography";
import { NativeSelect } from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation } from "@/lib/router";
import { MinichatTrigger } from "@/components/minichat/MinichatTrigger";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { RecordDocumentSection, type RecordDocumentDiffRequest } from "./RecordDocumentSection";
import { RecordHistorySection } from "./RecordHistorySection";
import { RecordRequirementsSection } from "@/components/coordination/RecordRequirementsSection";
import { RecordColumnIcon } from "./RecordPrimitives";
import { RecordPropertyCell } from "./RecordPropertyCell";
import { RecordRelationTableSection } from "./RecordRelationTableSection";
import type { RecordMarkdownImageCandidate } from "./record-markdown-images";
import {
  buildColumnOptionsIndex,
  getRecordRelationItems,
  safeExternalHref,
} from "./record-utils";

const RELATIONSHIP_LABELS: Record<RecordIssueLinkRelationship, string> = {
  related: "Related",
  work: "Work",
  origin: "Origin",
  output: "Output",
};

interface RecordLinkedTasksSectionProps {
  linkedTasks: readonly RecordLinkedIssueSummary[];
  pending?: boolean;
  readOnly?: boolean;
  onLinkTask: (taskIdentifierOrId: string, relationship: RecordIssueLinkRelationship) => void;
  onUnlinkTask: (taskId: string) => void;
}

export function RecordLinkedTasksSection({
  linkedTasks,
  pending = false,
  readOnly = false,
  onLinkTask,
  onUnlinkTask,
}: RecordLinkedTasksSectionProps) {
  const [adding, setAdding] = useState(false);
  const [taskRef, setTaskRef] = useState("");
  const [relationship, setRelationship] = useState<RecordIssueLinkRelationship>("related");

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = taskRef.trim();
    if (!trimmed) return;
    onLinkTask(trimmed, relationship);
    setTaskRef("");
    setAdding(false);
  };

  return (
    <div className="-mx-1.5 flex flex-col gap-0.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted/20 sm:flex-row sm:items-start sm:gap-3">
      <div className="flex w-full shrink-0 items-center gap-2 text-xs text-muted-foreground sm:h-7 sm:w-44">
        <ListTodo className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate">Tasks</span>
      </div>

      <div className="w-full min-w-0 space-y-1 sm:flex-1">
        {linkedTasks.length > 0 ? (
          <ul className="space-y-0.5">
            {linkedTasks.map((task) => {
              const displayId = task.identifier ?? task.issueId.slice(0, 8);
              const taskHref = `/issues/${task.identifier ?? task.issueId}`;
              return (
                <li
                  key={task.linkId}
                  className="group/task flex items-center justify-between gap-2 rounded px-1.5 py-1 text-xs transition-colors hover:bg-muted/50"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Link
                      to={taskHref}
                      disableIssueQuicklook
                      className="shrink-0 font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
                    >
                      {displayId}
                    </Link>
                    <IssueStatusBadge status={task.status} />
                    <Link
                      to={taskHref}
                      disableIssueQuicklook
                      className="min-w-0 flex-1 truncate text-foreground hover:underline"
                    >
                      {task.title}
                    </Link>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {task.relationship !== "related" ? (
                      <span className="text-xs text-muted-foreground">
                        {RELATIONSHIP_LABELS[task.relationship]}
                      </span>
                    ) : null}
                    {!readOnly ? (
                      <button
                        type="button"
                        disabled={pending}
                        aria-label={`Unlink task ${displayId}`}
                        onClick={() => onUnlinkTask(task.issueId)}
                        className="inline-flex size-4 items-center justify-center rounded text-muted-foreground opacity-100 transition-opacity sm:opacity-0 sm:group-hover/task:opacity-100 focus-visible:opacity-100 hover:bg-accent hover:text-foreground disabled:opacity-50"
                      >
                        <X className="size-3" />
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}

        {readOnly ? (
          linkedTasks.length === 0 ? (
            <span className="px-1.5 text-xs text-muted-foreground/50">Empty</span>
          ) : null
        ) : adding ? (
          <form
            onSubmit={handleSubmit}
            className="flex flex-wrap items-center gap-1.5"
          >
            <Input
              value={taskRef}
              onChange={(e) => setTaskRef(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setTaskRef("");
                  setAdding(false);
                }
              }}
              placeholder="PAP-142"
              aria-label="Task identifier to link"
              autoFocus
              className="h-7 w-32 font-mono text-base md:text-xs"
            />
            <NativeSelect
              aria-label="Task link relationship"
              value={relationship}
              onChange={(e) =>
                setRelationship(e.target.value as RecordIssueLinkRelationship)
              }
              className="h-7 w-auto shrink-0 py-0.5 text-base whitespace-nowrap md:text-xs"
            >
              {RECORD_ISSUE_LINK_RELATIONSHIPS.map((rel) => (
                <option key={rel} value={rel}>
                  {RELATIONSHIP_LABELS[rel]}
                </option>
              ))}
            </NativeSelect>
            <Button
              type="submit"
              size="xs"
              disabled={pending || !taskRef.trim()}
            >
              Link
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                setTaskRef("");
                setAdding(false);
              }}
            >
              Cancel
            </Button>
          </form>
        ) : (
          <button
            type="button"
            disabled={pending}
            onClick={() => setAdding(true)}
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 text-xs text-muted-foreground/70 transition-colors hover:bg-muted/50 hover:text-foreground disabled:opacity-50"
          >
            <Plus className="size-3" />
            <span>Link task</span>
          </button>
        )}
      </div>
    </div>
  );
}

export interface RecordDetailContentProps {
  mode: "drawer" | "page";
  companyId: string;
  record: CompanyRecordDetail;
  database?:
    | (Pick<RecordDatabase, "id" | "path" | "name"> &
        Partial<Pick<RecordDatabase, "accessMode" | "effectivePermissions">>)
    | null;
  databaseLoading?: boolean;
  columns: readonly RecordColumn[];
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  mentions?: MentionOption[];
  pending?: boolean;
  uploadingFiles?: boolean;
  error?: string | null;
  conflictError?: boolean;
  onReloadConflict?: () => void;
  onUpdateTitle: (nextTitle: string) => void;
  onUpdateRecordKey?: (nextKey: string | null) => void;
  onUpdateProperty: (record: CompanyRecord, columnKey: string, nextValue: unknown) => void;
  onUploadPropertyFiles?: (
    record: CompanyRecord,
    columnKey: string,
    files: File[],
  ) => void | Promise<void>;
  onRemovePropertyAttachment?: (
    record: CompanyRecord,
    columnKey: string,
    assetId: string,
  ) => void | Promise<void>;
  onUpdatePropertyAttachmentMetadata?: (
    record: CompanyRecord,
    columnKey: string,
    attachmentId: string,
    metadata: RecordAttachmentMetadata,
    expectedGeneration?: number,
  ) => void | Promise<void>;
  onUploadInlineAttachment?: (file: File) => Promise<RecordHydratedAttachment>;
  onRemoveInlineAttachment?: (assetId: string) => void | Promise<void>;
  onLinkRelation: (columnKey: string, targetRecordId: string) => void;
  onUnlinkRelation?: (columnKey: string, targetRecordId: string) => void;
  onLinkTask: (taskIdentifierOrId: string, relationship: RecordIssueLinkRelationship) => void;
  onUnlinkTask: (taskId: string) => void;
  onSaveDocumentBody: (body: string, changeSummary: string | null) => void | Promise<void>;
  onRestoreDocumentRevision?: (revisionId: string) => void | Promise<void>;
  onToggleArchive: (archived: boolean) => void;
}

export function RecordDetailContent({
  mode,
  companyId,
  record,
  database,
  databaseLoading = false,
  columns,
  userLabels,
  agentLabels,
  mentions,
  pending = false,
  uploadingFiles = false,
  error = null,
  conflictError = false,
  onReloadConflict,
  onUpdateTitle,
  onUpdateProperty,
  onUploadPropertyFiles,
  onRemovePropertyAttachment,
  onUpdatePropertyAttachmentMetadata,
  onUploadInlineAttachment,
  onRemoveInlineAttachment,
  onLinkRelation,
  onLinkTask,
  onUnlinkTask,
  onSaveDocumentBody,
  onRestoreDocumentRevision,
  onToggleArchive,
}: RecordDetailContentProps) {
  usePageContentReady(Boolean(database) || !databaseLoading, null, { enabled: mode === "page" });

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(record.title);
  const [diffRequest, setDiffRequest] = useState<RecordDocumentDiffRequest | null>(null);
  const [relatedImageState, setRelatedImageState] = useState<{
    recordId: string;
    byColumn: Record<string, readonly RecordMarkdownImageCandidate[]>;
  }>(() => ({ recordId: record.id, byColumn: {} }));

  useEffect(() => {
    setTitleDraft(record.title);
    setEditingTitle(false);
  }, [record.id, record.title]);

  const handleRelatedImageCandidatesChange = useCallback(
    (columnId: string, candidates: readonly RecordMarkdownImageCandidate[]) => {
      setRelatedImageState((prev) => {
        const baseByColumn = prev.recordId === record.id ? prev.byColumn : {};
        const existing = baseByColumn[columnId];
        if (prev.recordId === record.id && existing === candidates) return prev;
        if (
          prev.recordId === record.id &&
          existing &&
          existing.length === candidates.length &&
          existing.every(
            (item, idx) =>
              item.attachment.assetId === candidates[idx]?.attachment.assetId &&
              item.contextText === candidates[idx]?.contextText,
          )
        ) {
          return prev;
        }
        return {
          recordId: record.id,
          byColumn: { ...baseByColumn, [columnId]: candidates },
        };
      });
    },
    [record.id],
  );

  const relatedImageCandidates = useMemo(
    () =>
      relatedImageState.recordId === record.id
        ? Object.values(relatedImageState.byColumn).flat()
        : [],
    [record.id, relatedImageState],
  );

  const activeColumns = useMemo(
    () =>
      columns
        .filter((c) => c.archivedAt == null)
        .slice()
        .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key)),
    [columns],
  );

  const scalarColumns = useMemo(
    () => activeColumns.filter((c) => c.kind !== "relation"),
    [activeColumns],
  );

  const relationColumns = useMemo(
    () => activeColumns.filter((c) => c.kind === "relation"),
    [activeColumns],
  );

  const optionsByColumnId = useMemo(
    () => buildColumnOptionsIndex(activeColumns),
    [activeColumns],
  );

  const databasePath = database?.path ?? record.databasePath ?? null;
  const databaseLabel = database?.name ?? databasePath;
  const externalUrl = safeExternalHref(record.externalRef?.url);
  const isArchived = record.archivedAt != null;
  const isPrivateDatabase =
    (database?.accessMode ?? record.databaseAccessMode) === "restricted";
  const canUpdate =
    (database?.effectivePermissions?.update ??
      record.effectivePermissions?.update) !== false;
  const canDelete =
    (database?.effectivePermissions?.delete ??
      record.effectivePermissions?.delete) !== false;

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === record.title) {
      setTitleDraft(record.title);
      return;
    }
    onUpdateTitle(trimmed);
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setTitleDraft(record.title);
      setEditingTitle(false);
    } else if (event.key === "Enter") {
      event.preventDefault();
      commitTitle();
    }
  };

  const actionsMenu = canDelete ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Record actions"
          disabled={pending}
          className="text-muted-foreground hover:text-foreground"
        >
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={ANALYTICS_WORK_CONTENT_CLASS}>
        <DropdownMenuItem onClick={() => onToggleArchive(!isArchived)}>
          {isArchived ? (
            <>
              <ArchiveRestore className="size-3.5" />
              Restore record
            </>
          ) : (
            <>
              <Archive className="size-3.5" />
              Archive record
            </>
          )}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const location = useLocation();
  const minichatContext = useMemo(() => {
    const params: Array<{ label: string; value: string; mono?: boolean }> = [];
    if (databasePath) {
      params.push({ label: "Database", value: databasePath, mono: true });
    }
    params.push({ label: "Record", value: record.title });
    params.push({ label: "Record ID", value: record.id, mono: true });
    for (const column of columns) {
      if (params.length >= 6) break;
      const raw = record.properties?.[column.key];
      if (raw === null || raw === undefined || raw === "") continue;
      if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
        params.push({ label: column.name, value: String(raw) });
      }
    }
    return {
      kind: "record" as const,
      kindLabel: "Record",
      entityTitle: record.title,
      entityId: record.id,
      pageUrl: `${location.pathname}${location.search}`,
      params,
    };
  }, [columns, databasePath, location.pathname, location.search, record.id, record.properties, record.title]);

  return (
    <div className={cn("space-y-5", mode === "page" && "record-page-layout", ANALYTICS_WORK_CONTENT_CLASS)}>
      {mode === "drawer" ? (
        <div className="flex items-center justify-between gap-2 pr-8">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <Button asChild variant="ghost" size="xs" className="text-muted-foreground hover:text-foreground">
              <Link to={`/databases/item/${record.id}`} aria-label="Open full page">
                <Maximize2 className="size-3.5" />
                <span>Open full page</span>
              </Link>
            </Button>
            {databasePath && databaseLabel ? (
              <Link
                to={`/databases/${databasePath}`}
                className="truncate rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              >
                {databaseLabel}
              </Link>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <MinichatTrigger context={minichatContext} />
            {actionsMenu}
          </div>
        </div>
      ) : null}

      <div className="record-page-column space-y-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {!canUpdate ? (
              mode === "page" ? (
                <h1 className={cn("py-0.5", detailTitleClassName("page"))}>
                  {record.title}
                </h1>
              ) : (
                <h2 className={cn("py-0.5", detailTitleClassName("drawer"))}>
                  {record.title}
                </h2>
              )
            ) : editingTitle ? (
              <div className="-mx-1.5">
                <Input
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={commitTitle}
                  onKeyDown={handleTitleKeyDown}
                  aria-label="Edit record title"
                  autoFocus
                  className={cn(
                    "px-1.5 py-0.5",
                    mode === "page" ? "h-10" : "h-9",
                    detailTitleClassName(mode, { input: true }),
                  )}
                />
              </div>
            ) : (
              <div className="-mx-1.5">
                <button
                  type="button"
                  onClick={() => setEditingTitle(true)}
                  className={cn(
                    "block w-full rounded-md border border-transparent px-1.5 py-0.5 text-left transition-colors hover:bg-muted/40",
                    mode === "page" ? "min-h-10" : "min-h-9",
                    detailTitleClassName(mode),
                  )}
                >
                  {record.title}
                </button>
              </div>
            )}
          </div>

          {mode === "page" ? (
            <div className="flex shrink-0 items-center gap-1 pt-1">
              <MinichatTrigger context={minichatContext} />
              {actionsMenu}
            </div>
          ) : null}
        </div>

        {isPrivateDatabase || isArchived || record.externalRef ? (
          <div className="flex flex-wrap items-center gap-2">
            {isPrivateDatabase ? (
              <span className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs text-muted-foreground">
                <Lock className="size-3" aria-hidden="true" />
                <span>Private database</span>
              </span>
            ) : null}

            {isArchived ? (
              <Badge variant="secondary" className="text-xs font-normal">
                Archived
              </Badge>
            ) : null}

            {record.externalRef ? (
              externalUrl ? (
                <a
                  href={externalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <span>
                    {record.externalRef.provider}:{record.externalRef.externalId}
                  </span>
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              ) : (
                <span className="rounded border border-border px-2 py-0.5 text-xs text-muted-foreground">
                  {record.externalRef.provider}:{record.externalRef.externalId}
                </span>
              )
            ) : null}
          </div>
        ) : null}
      </div>

      {error ? (
        <div className="record-page-column flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          <span>{error}</span>
          {conflictError && onReloadConflict ? (
            <Button type="button" variant="outline" size="xs" onClick={onReloadConflict}>
              Reload latest
            </Button>
          ) : null}
        </div>
      ) : null}

      <section aria-label="Record properties" className="record-page-column space-y-0.5">
        {scalarColumns.map((col) => (
          <div
            key={col.id}
            className="-mx-1.5 flex flex-col gap-0.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted/20 sm:flex-row sm:items-start sm:gap-3"
          >
            <div className="flex w-full shrink-0 items-center gap-2 text-xs text-muted-foreground sm:h-7 sm:w-44">
              <RecordColumnIcon kind={col.kind} />
              <span className="truncate">
                {col.name}
                {col.required ? " *" : ""}
              </span>
            </div>

            <div className="w-full min-w-0 sm:flex-1">
              <RecordPropertyCell
                record={record}
                column={col}
                wrapContent
                alignNumbersStart
                showEmptyPlaceholder
                filesVariant="detail"
                columnOptions={optionsByColumnId.get(col.id)}
                userLabels={userLabels}
                agentLabels={agentLabels}
                disabled={pending || !canUpdate}
                uploading={uploadingFiles}
                onCommit={onUpdateProperty}
                onUploadFiles={onUploadPropertyFiles}
                onRemoveAttachment={onRemovePropertyAttachment}
                onUpdateAttachmentMetadata={onUpdatePropertyAttachmentMetadata}
              />
            </div>
          </div>
        ))}

        <RecordLinkedTasksSection
          linkedTasks={record.linkedIssues ?? []}
          pending={pending}
          readOnly={!canUpdate}
          onLinkTask={onLinkTask}
          onUnlinkTask={onUnlinkTask}
        />
      </section>

      <RecordRequirementsSection
        companyId={companyId}
        recordId={record.id}
        recordGeneration={record.generation}
        documentRevision={record.document?.latestRevisionNumber ?? null}
        readOnly={!canUpdate}
        className="record-page-column"
      />

      {relationColumns.length > 0 ? (
        <section aria-label="Related records">
          <div aria-hidden="true" className="record-page-column border-t border-border/60" />
          <div className="space-y-5 pt-4">
            {relationColumns.map((col) => (
              <RecordRelationTableSection
                key={col.id}
                companyId={companyId}
                record={record}
                column={col}
                items={getRecordRelationItems(record, col)}
                userLabels={userLabels}
                agentLabels={agentLabels}
                disabled={pending || !canUpdate}
                fullBleed={mode === "page"}
                onLink={onLinkRelation}
                onRelatedImageCandidatesChange={handleRelatedImageCandidatesChange}
              />
            ))}
          </div>
        </section>
      ) : null}

      <div className="record-page-column border-t border-border/60 pt-4">
        <RecordDocumentSection
          companyId={companyId}
          recordId={record.id}
          body={record.body}
          document={record.document}
          attachments={record.attachments}
          relatedImageCandidates={relatedImageCandidates}
          userLabels={userLabels}
          agentLabels={agentLabels}
          mentions={mentions}
          pending={pending}
          readOnly={!canUpdate}
          externalDiffRequest={diffRequest}
          onSaveBody={onSaveDocumentBody}
          onRestoreRevision={canUpdate ? onRestoreDocumentRevision : undefined}
          onUploadInlineAttachment={canUpdate ? onUploadInlineAttachment : undefined}
          onRemoveInlineAttachment={canUpdate ? onRemoveInlineAttachment : undefined}
        />
      </div>

      <div className="record-page-column border-t border-border/60 pt-3">
        <RecordHistorySection
          companyId={companyId}
          recordId={record.id}
          columns={columns}
          userLabels={userLabels}
          agentLabels={agentLabels}
          onOpenDocumentDiff={(fromRev, toRev) =>
            setDiffRequest({
              leftRevisionNumber: fromRev,
              rightRevisionNumber: toRev,
              nonce: Date.now(),
            })
          }
        />
      </div>
    </div>
  );
}

export interface RecordDetailDrawerProps {
  companyId: string;
  recordId: string | null;
  database: Pick<RecordDatabase, "id" | "path" | "name"> &
    Partial<Pick<RecordDatabase, "accessMode" | "effectivePermissions">>;
  columns: readonly RecordColumn[];
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  mentions?: MentionOption[];
  onClose: () => void;
}

const RECORD_DRAWER_WIDTH_STORAGE_KEY = DEVICE_STORAGE_KEYS.recordDetailDrawerWidth;
const RECORD_DRAWER_DEFAULT_WIDTH_TOKEN = "--sz-record-drawer-default";
const RECORD_DRAWER_MIN_WIDTH_TOKEN = "--sz-record-drawer-min";
const RECORD_DRAWER_VIEWPORT_MARGIN_TOKEN = "--sz-record-drawer-viewport-margin";
const DEFAULT_RECORD_DRAWER_WIDTH_FALLBACK = 672;
const MIN_RECORD_DRAWER_WIDTH_FALLBACK = 400;
const RECORD_DRAWER_VIEWPORT_MARGIN_FALLBACK = 48;
const KEYBOARD_RESIZE_STEP = 24;
const KEYBOARD_RESIZE_LARGE_STEP = 64;

let fallbackDrawerWidth: number | null = null;

function readCssPxToken(tokenName: string, fallback: number): number {
  if (typeof window === "undefined") return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getDefaultRecordDrawerWidth(): number {
  return readCssPxToken(RECORD_DRAWER_DEFAULT_WIDTH_TOKEN, DEFAULT_RECORD_DRAWER_WIDTH_FALLBACK);
}

function getMinRecordDrawerWidth(): number {
  return readCssPxToken(RECORD_DRAWER_MIN_WIDTH_TOKEN, MIN_RECORD_DRAWER_WIDTH_FALLBACK);
}

function getRecordDrawerViewportMargin(): number {
  return readCssPxToken(
    RECORD_DRAWER_VIEWPORT_MARGIN_TOKEN,
    RECORD_DRAWER_VIEWPORT_MARGIN_FALLBACK,
  );
}

function readViewportWidth(): number {
  if (typeof window === "undefined") return 1440;
  return window.innerWidth;
}

function getMaxRecordDrawerWidth(viewportWidth: number): number {
  const minWidth = getMinRecordDrawerWidth();
  const margin = getRecordDrawerViewportMargin();
  return Math.max(minWidth, Math.floor(viewportWidth - margin));
}

function clampRecordDrawerWidth(width: number, viewportWidth: number): number {
  const minWidth = getMinRecordDrawerWidth();
  const max = getMaxRecordDrawerWidth(viewportWidth);
  return Math.min(Math.max(Math.round(width), minWidth), max);
}

function readStoredRecordDrawerWidth(): number {
  if (fallbackDrawerWidth !== null) return fallbackDrawerWidth;
  const defaultWidth = getDefaultRecordDrawerWidth();
  if (typeof window === "undefined") return defaultWidth;
  try {
    const raw = window.localStorage.getItem(RECORD_DRAWER_WIDTH_STORAGE_KEY);
    if (raw === null) return defaultWidth;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : defaultWidth;
  } catch {
    return defaultWidth;
  }
}

function persistRecordDrawerWidth(width: number) {
  const rounded = Math.round(width);
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RECORD_DRAWER_WIDTH_STORAGE_KEY, String(rounded));
    fallbackDrawerWidth = null;
  } catch {
    fallbackDrawerWidth = rounded;
  }
}

function clearStoredRecordDrawerWidth() {
  fallbackDrawerWidth = null;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(RECORD_DRAWER_WIDTH_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export function RecordDetailDrawer({
  companyId,
  recordId,
  database,
  columns,
  userLabels,
  agentLabels,
  mentions,
  onClose,
}: RecordDetailDrawerProps) {
  const open = Boolean(recordId);
  const [preferredWidth, setPreferredWidth] = useState<number>(() => readStoredRecordDrawerWidth());
  const [viewportWidth, setViewportWidth] = useState<number>(() => readViewportWidth());
  const [dragging, setDragging] = useState(false);

  const minDrawerWidth = getMinRecordDrawerWidth();
  const maxDrawerWidth = getMaxRecordDrawerWidth(viewportWidth);
  const displayedWidth = clampRecordDrawerWidth(preferredWidth, viewportWidth);
  const displayedWidthRef = useRef(displayedWidth);
  displayedWidthRef.current = displayedWidth;
  const preferredWidthRef = useRef(preferredWidth);
  preferredWidthRef.current = preferredWidth;
  const viewportWidthRef = useRef(viewportWidth);
  viewportWidthRef.current = viewportWidth;

  const dragStateRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const previousBodyStylesRef = useRef<{ userSelect: string; cursor: string }>({
    userSelect: "",
    cursor: "",
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const restoreBodyStyles = useCallback(() => {
    if (typeof document === "undefined") return;
    document.body.style.userSelect = previousBodyStylesRef.current.userSelect;
    document.body.style.cursor = previousBodyStylesRef.current.cursor;
  }, []);

  const endResizeDrag = useCallback(
    (persist: boolean) => {
      if (dragStateRef.current === null) return;
      dragStateRef.current = null;
      setDragging(false);
      restoreBodyStyles();
      if (persist) {
        persistRecordDrawerWidth(preferredWidthRef.current);
      }
    },
    [restoreBodyStyles],
  );

  useEffect(() => {
    if (open) {
      setPreferredWidth(readStoredRecordDrawerWidth());
    } else if (dragStateRef.current !== null) {
      endResizeDrag(true);
    }
  }, [open, endResizeDrag]);

  useEffect(
    () => () => {
      if (dragStateRef.current !== null) {
        dragStateRef.current = null;
        restoreBodyStyles();
      }
    },
    [restoreBodyStyles],
  );

  const handleResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (dragStateRef.current !== null) return;
    event.preventDefault();
    if (typeof event.currentTarget.setPointerCapture === "function") {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture errors on synthetic events.
      }
    }
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: displayedWidthRef.current,
    };
    previousBodyStylesRef.current = {
      userSelect: document.body.style.userSelect,
      cursor: document.body.style.cursor,
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    setDragging(true);
  }, []);

  const handleResizePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    // The handle sits on the drawer's left edge: dragging left widens the drawer.
    const next = clampRecordDrawerWidth(
      drag.startWidth + (drag.startX - event.clientX),
      viewportWidthRef.current,
    );
    preferredWidthRef.current = next;
    setPreferredWidth(next);
  }, []);

  const handleResizePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      endResizeDrag(true);
    },
    [endResizeDrag],
  );

  const handleResizeLostPointerCapture = useCallback(() => {
    endResizeDrag(true);
  }, [endResizeDrag]);

  const handleResizeDoubleClick = useCallback(() => {
    const defaultWidth = getDefaultRecordDrawerWidth();
    preferredWidthRef.current = defaultWidth;
    setPreferredWidth(defaultWidth);
    clearStoredRecordDrawerWidth();
  }, []);

  const handleResizeKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? KEYBOARD_RESIZE_LARGE_STEP : KEYBOARD_RESIZE_STEP;
    let next: number | null = null;
    if (event.key === "ArrowLeft") {
      next = clampRecordDrawerWidth(displayedWidthRef.current + step, viewportWidthRef.current);
    } else if (event.key === "ArrowRight") {
      next = clampRecordDrawerWidth(displayedWidthRef.current - step, viewportWidthRef.current);
    } else if (event.key === "Home") {
      next = getMinRecordDrawerWidth();
    } else if (event.key === "End") {
      next = getMaxRecordDrawerWidth(viewportWidthRef.current);
    }
    if (next === null) return;
    event.preventDefault();
    preferredWidthRef.current = next;
    setPreferredWidth(next);
    persistRecordDrawerWidth(next);
  }, []);

  const recordQuery = useQuery({
    queryKey: queryKeys.records.detail(companyId, recordId ?? ""),
    queryFn: () => recordsApi.getRecord(companyId, recordId!),
    enabled: Boolean(companyId && recordId),
  });
  const queryView = useQueryView(recordQuery);

  const mutations = useRecordDetailMutations({
    companyId,
    record: recordQuery.data,
    onArchivedChange: (archived) => {
      if (archived) onClose();
    },
  });

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <SheetContent
        side="right"
        aria-describedby={undefined}
        className={cn(
          "w-full gap-0 p-0 sm:max-w-none",
          dragging && "transition-none",
          ANALYTICS_WORK_CONTENT_CLASS,
        )}
        style={{ width: `${displayedWidth}px`, maxWidth: "100vw" }}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize record drawer"
          aria-valuemin={minDrawerWidth}
          aria-valuemax={maxDrawerWidth}
          aria-valuenow={displayedWidth}
          tabIndex={0}
          data-dragging={dragging ? "" : undefined}
          className="pane-resize-handle group absolute inset-y-0 -left-1 z-20 hidden w-2 cursor-col-resize touch-none outline-none sm:block"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          onLostPointerCapture={handleResizeLostPointerCapture}
          onDoubleClick={handleResizeDoubleClick}
          onKeyDown={handleResizeKeyDown}
        >
          <div
            className={cn(
              "mx-auto h-full w-0.5 transition-colors",
              dragging
                ? "bg-ring"
                : "bg-transparent group-hover:bg-ring group-focus-visible:bg-ring",
            )}
          />
        </div>

        <SheetHeader className="sr-only">
          <SheetTitle>{recordQuery.data?.title ?? "Record"}</SheetTitle>
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3.5 pt-3 pb-(--sz-calc-19) sm:p-5 sm:pt-3.5">
          {recordQuery.isLoading || queryView.kind === "reconnecting" ? (
            <div className="space-y-4">
              <Skeleton className="h-8 w-2/3" />
              <Skeleton className="h-5 w-1/2" />
              <Skeleton className="h-32 w-full" />
              <Skeleton className="h-48 w-full" />
            </div>
          ) : queryView.kind === "error" ? (
            <QueryErrorState
              size="panel"
              error={recordQuery.error}
              action="load record details"
              onRetry={queryView.retry}
              retrying={queryView.isFetching}
            />
          ) : recordQuery.data ? (
            <RecordDetailContent
              mode="drawer"
              companyId={companyId}
              record={recordQuery.data}
              database={database}
              columns={columns}
              userLabels={userLabels}
              agentLabels={agentLabels}
              mentions={mentions}
              pending={mutations.pending}
              uploadingFiles={mutations.uploadingFiles}
              error={mutations.error}
              conflictError={mutations.conflictError}
              onReloadConflict={mutations.reloadConflict}
              onUpdateTitle={mutations.updateTitle}
              onUpdateRecordKey={mutations.updateRecordKey}
              onUpdateProperty={(_rec, colKey, val) =>
                mutations.updateProperty(colKey, val)
              }
              onUploadPropertyFiles={(_rec, colKey, files) =>
                mutations.uploadPropertyFiles(colKey, files)
              }
              onRemovePropertyAttachment={(_rec, colKey, assetId) =>
                mutations.removePropertyAttachment(colKey, assetId)
              }
              onUpdatePropertyAttachmentMetadata={(_rec, colKey, attachmentId, metadata, expectedGeneration) =>
                mutations.updatePropertyAttachmentMetadata(colKey, attachmentId, metadata, expectedGeneration)
              }
              onUploadInlineAttachment={mutations.uploadInlineAttachment}
              onRemoveInlineAttachment={mutations.removeInlineAttachment}
              onLinkRelation={mutations.linkRelation}
              onUnlinkRelation={mutations.unlinkRelation}
              onLinkTask={mutations.linkTask}
              onUnlinkTask={mutations.unlinkTask}
              onSaveDocumentBody={mutations.saveDocumentBody}
              onRestoreDocumentRevision={mutations.restoreDocumentRevision}
              onToggleArchive={mutations.toggleArchive}
            />
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

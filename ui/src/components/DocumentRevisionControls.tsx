import { useEffect, useState } from "react";
import { ChevronDown, Diff, RotateCcw } from "lucide-react";
import type { Agent, DocumentRevision, IssueDocument } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { AgentAvatar } from "@/components/AgentAvatar";
import type { DocumentFrameHeaderRevisionActor } from "@/components/DocumentFrameHeader";
import { deriveInitials } from "@/components/Identity";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { CompanyUserProfile } from "@/lib/company-members";
import { deriveDocumentRevisionState, editorIdsOf, groupDocumentRevisions, joinNames } from "@/lib/document-revisions";
import { uiStyle } from "@/lib/ui-refresh";
import { cn, relativeTime } from "@/lib/utils";

const INITIAL_VISIBLE_REVISIONS = 25;
const REVISIONS_PAGE_STEP = 25;

export type DocumentRevisionActorMaps = {
  agentMap?: ReadonlyMap<string, Pick<Agent, "id" | "name"> & Partial<Pick<Agent, "icon" | "appearance">>>;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile>;
};

function userName(userId: string, { userProfileMap }: DocumentRevisionActorMaps): string {
  return userProfileMap?.get(userId)?.label ?? (userId === "local-board" ? "Local user" : userId.slice(0, 8));
}

export function resolveDocumentRevisionActor(
  revision: DocumentRevision,
  maps: DocumentRevisionActorMaps = {},
): DocumentFrameHeaderRevisionActor {
  if (revision.createdByAgentId) {
    const agent = maps.agentMap?.get(revision.createdByAgentId);
    return {
      kind: "agent",
      name: agent?.name ?? revision.createdByAgentId.slice(0, 8),
      agentIcon: agent?.icon ?? null,
      agent: agent ?? { id: revision.createdByAgentId },
    };
  }
  const [editorId] = editorIdsOf([revision]);
  if (editorId) {
    return { kind: "user", name: userName(editorId, maps), imageUrl: maps.userProfileMap?.get(editorId)?.image ?? null };
  }
  return { kind: "system", name: "System" };
}

function RevisionActorAvatar({ actor }: { actor: DocumentFrameHeaderRevisionActor }) {
  if (actor.kind === "agent") return <AgentAvatar agent={actor.agent} name={actor.name} size={20} />;
  return (
    <Avatar size="xs" className="shrink-0">
      {actor.imageUrl ? <AvatarImage src={actor.imageUrl} alt={actor.name} /> : null}
      <AvatarFallback>{deriveInitials(actor.name)}</AvatarFallback>
    </Avatar>
  );
}

export interface DocumentRevisionPickerProps {
  currentDocument: IssueDocument;
  revisions: DocumentRevision[];
  loading: boolean;
  error?: unknown;
  onRetry?: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  displayedRevisionNumber: number;
  selectedRevisionId: string | null;
  historicalPreview: boolean;
  onSelectRevision: (revision: DocumentRevision, isCurrentRevision: boolean) => void;
  onOpenDiff?: () => void;
  askedAt?: readonly (Date | string)[];
  agentMap?: DocumentRevisionActorMaps["agentMap"];
  userProfileMap?: DocumentRevisionActorMaps["userProfileMap"];
}

export function DocumentRevisionPicker({
  currentDocument,
  revisions,
  loading,
  error = null,
  onRetry,
  open,
  onOpenChange,
  displayedRevisionNumber,
  selectedRevisionId,
  historicalPreview,
  onSelectRevision,
  onOpenDiff,
  askedAt,
  agentMap,
  userProfileMap,
}: DocumentRevisionPickerProps) {
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_REVISIONS);
  useEffect(() => {
    if (!open) setVisibleCount(INITIAL_VISIBLE_REVISIONS);
  }, [open]);

  const revisionState = deriveDocumentRevisionState(currentDocument, revisions);
  const currentRevisionId = revisionState.currentRevision.id;
  const groups = groupDocumentRevisions(revisionState.revisions, askedAt);
  const activeRevisionId = selectedRevisionId ?? currentRevisionId;
  const activeValue = groups.find(({ revisions }) => revisions.some(({ id }) => id === activeRevisionId))?.latest.id;
  const visibleGroups = groups.slice(0, visibleCount);
  const remainingCount = Math.max(0, groups.length - visibleGroups.length);
  const hasError = Boolean(error);
  const errorMessage = hasError ? describeError(error, { action: "load revision history" }).body : null;
  const canDiff = Boolean(
    !hasError && onOpenDiff && (currentDocument.latestRevisionNumber > 1 || revisionState.revisions.length > 1),
  );

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="document-revision-trigger"
          aria-label={`Revision ${displayedRevisionNumber}, view revision history`}
          className={cn(
            "-ml-1.5 h-auto gap-1 px-1.5 py-0.5 text-xs font-normal text-muted-foreground hover:text-foreground",
            historicalPreview &&
              uiStyle(
                "text-amber-700 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200",
                "text-warning hover:text-foreground",
              ),
          )}
        >
          <span>{`Revision ${displayedRevisionNumber}`}</span>
          <ChevronDown className="h-3 w-3 shrink-0" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel>Revision history</DropdownMenuLabel>
        {hasError ? (
          <div className="space-y-1.5 px-2 py-2 text-xs">
            <p className="text-destructive">{errorMessage ?? "Couldn't load revision history."}</p>
            {onRetry ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs"
                onClick={() => onRetry()}
                disabled={loading}
              >
                <RotateCcw className="h-3 w-3" aria-hidden />
                {loading ? "Retrying…" : "Retry"}
              </Button>
            ) : null}
          </div>
        ) : loading && revisionState.revisions.length <= 1 ? (
          <DropdownMenuItem disabled>Loading revisions…</DropdownMenuItem>
        ) : visibleGroups.length > 0 ? (
          <div className="max-h-72 overflow-y-auto">
            <DropdownMenuRadioGroup value={activeValue}>
              {visibleGroups.map(({ latest: revision, revisions: session }) => {
                const isCurrentRevision = revision.id === currentRevisionId;
                const actor = resolveDocumentRevisionActor(revision, { agentMap, userProfileMap });
                const names = actor.kind === "user"
                  ? editorIdsOf(session).map((userId) => userName(userId, { userProfileMap }))
                  : [actor.name];
                return (
                  <DropdownMenuRadioItem
                    key={revision.id}
                    value={revision.id}
                    onSelect={() => onSelectRevision(revision, isCurrentRevision)}
                    className="items-start"
                  >
                    <div className="flex min-w-0 flex-col">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{`Revision ${revision.revisionNumber}`}</span>
                        {isCurrentRevision ? (
                          <Badge
                            variant="outline"
                            className="border-border px-1.5 text-(length:--text-nano) uppercase tracking-(--tracking-eyebrow) text-muted-foreground"
                          >
                            Current
                          </Badge>
                        ) : null}
                      </div>
                      <div className="mt-1 flex min-w-0 items-center gap-1.5 text-(length:--text-micro) text-muted-foreground">
                        <RevisionActorAvatar actor={actor} />
                        <span className="truncate">
                          {relativeTime(revision.createdAt)} · {joinNames(names)}
                        </span>
                      </div>
                      {revision.changeSummary ? (
                        <p className="mt-1 line-clamp-2 text-(length:--text-micro) text-muted-foreground">
                          {revision.changeSummary}
                        </p>
                      ) : null}
                    </div>
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
            {remainingCount > 0 ? (
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  setVisibleCount((count) => count + REVISIONS_PAGE_STEP);
                }}
                className="justify-center text-xs text-muted-foreground"
              >
                {`Show more revisions (${remainingCount} remaining)`}
              </DropdownMenuItem>
            ) : null}
          </div>
        ) : (
          <DropdownMenuItem disabled>No revisions yet</DropdownMenuItem>
        )}
        {canDiff ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onOpenDiff?.()}>
              <Diff className="h-3.5 w-3.5" aria-hidden />
              View diff
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface DocumentHistoricalPreviewBannerProps {
  revisionNumber: number;
  openCommentCount?: number;
  onReturnToLatest: () => void;
  onRestore?: () => void;
  canRestore?: boolean;
  restoring?: boolean;
  restoreError?: string | null;
}

export function DocumentHistoricalPreviewBanner({
  revisionNumber,
  openCommentCount = 0,
  onReturnToLatest,
  onRestore,
  canRestore = false,
  restoring = false,
  restoreError = null,
}: DocumentHistoricalPreviewBannerProps) {
  return (
    <div
      data-testid="document-historical-preview-banner"
      className={cn(
        "rounded-md border px-3 py-3",
        uiStyle(
          "border-amber-500/30 bg-amber-500/5",
          "border-warning/30 bg-warning-surface",
        ),
      )}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <p
            className={uiStyle(
              "text-sm font-medium text-amber-800 dark:text-amber-200",
              "text-sm font-medium text-warning",
            )}
          >
            {`Viewing revision ${revisionNumber}`}
          </p>
          <p className="text-xs text-muted-foreground">
            This is a historical preview. Restoring it creates a new latest revision and keeps history append-only.
          </p>
          {openCommentCount > 0 ? (
            <p className="text-xs text-muted-foreground">
              {openCommentCount === 1 ? "1 open comment is" : `${openCommentCount} open comments are`} on the latest version.
            </p>
          ) : null}
          {restoreError ? <p className="text-xs text-destructive">{restoreError}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button type="button" variant="outline" size="sm" onClick={onReturnToLatest}>
            Return to latest
          </Button>
          {canRestore && onRestore ? (
            <Button type="button" size="sm" onClick={onRestore} disabled={restoring}>
              {restoring ? "Restoring…" : "Restore this revision"}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { FileDiff, History, RotateCcw } from "lucide-react";
import type { DocumentRevision, RecordDocumentRevisionSummary } from "@paperclipai/shared";
import { recordsApi } from "@/api/records";
import { DocumentDiffModal } from "@/components/DocumentDiffModal";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { editorIdsOf, groupDocumentRevisions, joinNames } from "@/lib/document-revisions";
import { queryKeys } from "@/lib/queryKeys";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn, relativeTime } from "@/lib/utils";

export interface RecordDocumentDiffRequest {
  leftRevisionNumber?: number | null;
  rightRevisionNumber?: number | null;
  nonce: number;
}

function resolveRevisionAuthor(
  revisions: readonly RecordDocumentRevisionSummary[],
  userLabels?: ReadonlyMap<string, string>,
  agentLabels?: ReadonlyMap<string, string>,
): string {
  const agentId = revisions[0]?.createdByAgentId;
  if (agentId) return agentLabels?.get(agentId) ?? "Agent";
  return joinNames(editorIdsOf(revisions).map((userId) => userLabels?.get(userId) ?? "User")) || "System";
}

function toDocumentDiffRevisions(
  companyId: string,
  revisions: readonly RecordDocumentRevisionSummary[],
): DocumentRevision[] {
  return revisions.map((rev) => ({
    id: rev.id,
    companyId,
    documentId: rev.documentId,
    issueId: rev.documentId,
    key: "notes",
    revisionNumber: rev.revisionNumber,
    title: rev.title,
    format: "markdown" as const,
    body: rev.body ?? "",
    changeSummary: rev.changeSummary,
    createdByAgentId: rev.createdByAgentId,
    createdByUserId: rev.createdByUserId,
    createdByRunId: rev.createdByRunId,
    contributorUserIds: rev.contributorUserIds,
    createdAt: new Date(rev.createdAt),
  }));
}

export interface RecordDocumentHistoryMenuProps {
  companyId: string;
  recordId: string;
  latestRevNumber: number;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  pending: boolean;
  readOnly: boolean;
  externalDiffRequest?: RecordDocumentDiffRequest | null;
  onRestoreRevision?: (revisionId: string) => void | Promise<void>;
}

export function RecordDocumentHistoryMenu({
  companyId,
  recordId,
  latestRevNumber,
  userLabels,
  agentLabels,
  pending,
  readOnly,
  externalDiffRequest,
  onRestoreRevision,
}: RecordDocumentHistoryMenuProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffSelection, setDiffSelection] = useState<{
    left?: number | null;
    right?: number | null;
  }>({});
  const [restoringRevisionId, setRestoringRevisionId] = useState<string | null>(null);

  const revisionsQuery = useInfiniteQuery({
    queryKey: queryKeys.records.documentRevisions(companyId, recordId, false),
    queryFn: ({ pageParam }) =>
      recordsApi.listDocumentRevisions(companyId, recordId, {
        includeBody: false,
        limit: 30,
        cursor: typeof pageParam === "string" ? pageParam : undefined,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: historyOpen,
  });

  const groups = useMemo(
    () => groupDocumentRevisions(revisionsQuery.data?.pages.flatMap((page) => page.revisions) ?? []),
    [revisionsQuery.data],
  );

  useEffect(() => {
    if (!externalDiffRequest) return;
    setDiffSelection({
      left: externalDiffRequest.leftRevisionNumber ?? null,
      right: externalDiffRequest.rightRevisionNumber ?? null,
    });
    setDiffOpen(true);
  }, [externalDiffRequest]);

  const handleOpenDiff = (leftRev?: number | null, rightRev?: number | null) => {
    setHistoryOpen(false);
    setDiffSelection({ left: leftRev ?? null, right: rightRev ?? null });
    setDiffOpen(true);
  };

  const handleRestore = async (revisionId: string) => {
    if (!onRestoreRevision || restoringRevisionId) return;
    setRestoringRevisionId(revisionId);
    try {
      await onRestoreRevision(revisionId);
      setHistoryOpen(false);
    } finally {
      setRestoringRevisionId(null);
    }
  };

  return (
    <>
      <DropdownMenu open={historyOpen} onOpenChange={setHistoryOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label="Document history"
            className="font-mono text-xs text-muted-foreground hover:text-foreground"
          >
            <History className="size-3.5" />
            <span>v{latestRevNumber}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={cn("w-80 p-1.5", ANALYTICS_WORK_CONTENT_CLASS)}>
          <div className="flex items-center justify-between border-b border-border/60 px-2 py-1.5">
            <span className="text-xs font-medium text-foreground">
              Document revisions
            </span>
            {latestRevNumber >= 2 ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => handleOpenDiff(latestRevNumber - 1, latestRevNumber)}
                className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <FileDiff className="size-3" />
                Compare
              </Button>
            ) : null}
          </div>

          <div className="max-h-72 overflow-y-auto py-1">
            {groups.length > 0 ? (
              <>
                <ul className="space-y-0.5">
                  {groups.map(({ latest: rev, revisions }) => {
                    const author = resolveRevisionAuthor(revisions, userLabels, agentLabels);
                    const beforeNumber = revisions.at(-1)!.revisionNumber - 1;
                    const isRestoringThis = restoringRevisionId === rev.id;
                    return (
                      <li
                        key={rev.id}
                        className="flex items-start justify-between gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/50"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-medium text-foreground">
                              v{rev.revisionNumber}
                            </span>
                            {rev.isLatest ? (
                              <span className="rounded bg-muted px-1 py-0.5 text-xs font-medium text-muted-foreground">
                                Latest
                              </span>
                            ) : null}
                            <span className="truncate text-muted-foreground">
                              {author}
                            </span>
                            <span className="shrink-0 text-muted-foreground">
                              · {relativeTime(rev.createdAt)}
                            </span>
                          </div>
                          {rev.changeSummary ? (
                            <p className="mt-0.5 truncate text-xs text-muted-foreground">
                              {rev.changeSummary}
                            </p>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {beforeNumber >= 1 ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              aria-label={`Diff revision v${rev.revisionNumber}`}
                              onClick={() =>
                                handleOpenDiff(beforeNumber, rev.revisionNumber)
                              }
                              className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                            >
                              Diff
                            </Button>
                          ) : null}
                          {!rev.isLatest && !readOnly && onRestoreRevision ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={pending || Boolean(restoringRevisionId)}
                              aria-label={`Restore revision v${rev.revisionNumber}`}
                              onClick={() => void handleRestore(rev.id)}
                              className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                            >
                              <RotateCcw className="size-3" />
                              {isRestoringThis ? "…" : "Restore"}
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {revisionsQuery.hasNextPage ? (
                  <div className="border-t border-border/60 px-2 pt-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={revisionsQuery.isFetchingNextPage}
                      onClick={() => void revisionsQuery.fetchNextPage()}
                      className="w-full text-xs text-muted-foreground hover:text-foreground"
                    >
                      {revisionsQuery.isFetchingNextPage
                        ? "Loading older revisions…"
                        : "Load older revisions"}
                    </Button>
                  </div>
                ) : null}
              </>
            ) : revisionsQuery.isLoading ? (
              <div className="px-2 py-4 text-center text-xs text-muted-foreground">
                Loading revisions…
              </div>
            ) : revisionsQuery.error ? (
              <div className="px-2 py-4 text-center text-xs text-destructive">
                Could not load revisions.
              </div>
            ) : (
              <div className="px-2 py-4 text-center text-xs text-muted-foreground">
                No revisions yet.
              </div>
            )}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <DocumentDiffModal
        documentKey="notes"
        latestRevisionNumber={latestRevNumber}
        open={diffOpen}
        onOpenChange={setDiffOpen}
        initialLeftRevisionNumber={diffSelection.left}
        initialRightRevisionNumber={diffSelection.right}
        revisionsQueryKey={[
          ...queryKeys.records.documentRevisions(companyId, recordId, true),
          diffSelection.left ?? null,
          diffSelection.right ?? null,
        ]}
        revisionsQueryFn={async () => {
          const collected: RecordDocumentRevisionSummary[] = [];
          let cursor: string | undefined;
          const targetMin =
            diffSelection.left != null && diffSelection.right != null
              ? Math.min(diffSelection.left, diffSelection.right)
              : diffSelection.left ?? diffSelection.right ?? null;

          for (let page = 0; page < 10; page += 1) {
            const res = await recordsApi.listDocumentRevisions(companyId, recordId, {
              includeBody: true,
              limit: 50,
              cursor,
            });
            collected.push(...res.revisions);
            if (!res.nextCursor) break;
            const loadedMin = collected.reduce(
              (min, r) => Math.min(min, r.revisionNumber),
              Number.POSITIVE_INFINITY,
            );
            if (targetMin === null || loadedMin <= targetMin) break;
            cursor = res.nextCursor;
          }
          return toDocumentDiffRevisions(companyId, collected);
        }}
      />
    </>
  );
}

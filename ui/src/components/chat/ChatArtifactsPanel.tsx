import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, ChevronRight, Layers, Package, PanelRightOpen } from "lucide-react";
import {
  isArtifactReviewDocumentKey,
  SYSTEM_ISSUE_DOCUMENT_KEYS,
  type CompanyArtifact,
  type CompanyArtifactGroup,
  type Issue,
  type IssueDocument,
} from "@paperclipai/shared";
import { artifactsApi, type ArtifactGroupBy, type ArtifactKindFilter } from "@/api/artifacts";
import { ArtifactsListView } from "@/components/artifacts/ArtifactsListView";
import { ArtifactLayoutToggle, ArtifactsToolbar, type ArtifactsLayout } from "@/components/artifacts/ArtifactsToolbar";
import { artifactDocumentKey } from "@/components/artifacts/ArtifactPreview";
import { ArtifactEmptyGraphic } from "@/components/artifacts/v1/ArtifactEmptyGraphic";
import {
  ArtifactSingleTile,
  ArtifactStackTile,
  ArtifactTileGrid,
  ArtifactsV1Filters,
  artifactsV1View,
  displayNameOf,
  EMPTY_GRAPHIC_KIND,
  sourceLabel,
  subjectFromCompanyArtifact,
  type ArtifactsV1View,
} from "@/components/artifacts/v1";
import { EmptyState } from "@/components/EmptyState";
import { PageSkeleton } from "@/components/PageSkeleton";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import type { TaskDocumentEditorOptions } from "@/components/issue-properties/IssuePropertiesArtifactsTab";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIssueDocuments } from "@/hooks/useIssueDocuments";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { ChatArtifactDetailView } from "./ChatArtifactDetailView";

const ARTIFACTS_PAGE_SIZE = 30;
const SEARCH_DEBOUNCE_MS = 250;
const LAYOUT_STORAGE_KEY = DEVICE_STORAGE_KEYS.artifactsLayout;
const LAYOUTS = new Set<ArtifactsLayout>(["grid", "compact", "list"]);
const SYSTEM_DOC_KEYS: ReadonlySet<string> = new Set(SYSTEM_ISSUE_DOCUMENT_KEYS);

function readStoredLayout(): ArtifactsLayout {
  try {
    const stored = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    return stored && LAYOUTS.has(stored as ArtifactsLayout) ? (stored as ArtifactsLayout) : "grid";
  } catch {
    return "grid";
  }
}

function artifactIdentityKey(artifact: CompanyArtifact): string {
  return `${artifact.source}:${artifact.id}`;
}

function toConversationDocumentArtifact(issue: Issue, doc: IssueDocument): CompanyArtifact {
  const issueRef = issue.identifier ?? issue.id;
  const updatedAt =
    typeof doc.updatedAt === "string"
      ? doc.updatedAt
      : new Date(doc.updatedAt).toISOString();
  return {
    id: doc.id,
    source: "document",
    mediaKind: "document",
    title: documentDisplayTitle(doc),
    previewText: doc.body ? doc.body.replace(/[#>*_`~\[\]()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 220) : null,
    contentType: "text/markdown",
    contentPath: null,
    openPath: null,
    downloadPath: null,
    issue: {
      id: issue.id,
      identifier: issue.identifier ?? issue.id,
      title: issue.title?.trim() || "This chat",
    },
    project: null,
    createdByAgent: null,
    updatedAt,
    href: `/issues/${encodeURIComponent(issueRef)}#document-${encodeURIComponent(doc.key)}`,
  };
}

export interface SelectedArtifactGroup {
  issueId: string;
  identifier: string;
  title: string;
}

/** Optional deterministic dataset for Storybook stories and offline tests. */
export interface ChatArtifactsPanelFixture {
  artifacts: CompanyArtifact[];
  groups?: CompanyArtifactGroup[];
  documentsByKey?: Record<string, IssueDocument>;
  textContentById?: Record<string, string>;
  initialView?: ArtifactsV1View;
  initialLayout?: ArtifactsLayout;
  initialQuery?: string;
  initialSelectedGroup?: SelectedArtifactGroup | null;
  initialSelectedArtifact?: CompanyArtifact | null;
}

export interface ChatArtifactsPanelProps {
  companyId: string;
  agentId: string;
  projectId?: string | null;
  conversationIssue?: Issue;
  documentEditor?: TaskDocumentEditorOptions;
  /** Optional escape hatch to open a document in its own dedicated right-panel tab. */
  onOpenDocumentInTab?: (doc: { issueId: string; documentKey: string; title: string }) => void;
  /** Optional fixture data for Storybook stories and deterministic tests. */
  fixture?: ChatArtifactsPanelFixture;
}

function filterFixtureArtifacts(
  artifacts: CompanyArtifact[],
  kind: ArtifactKindFilter,
  query: string,
  groupIssueId?: string,
): CompanyArtifact[] {
  const needle = query.trim().toLowerCase();
  return artifacts.filter((artifact) => {
    if (groupIssueId && artifact.issue.id !== groupIssueId) return false;
    if (kind !== "all") {
      if (kind === "upload") {
        if (artifact.source !== "attachment") return false;
      } else if (artifact.mediaKind !== kind) {
        return false;
      }
    }
    if (!needle) return true;
    return (
      artifact.title.toLowerCase().includes(needle) ||
      (artifact.previewText ?? "").toLowerCase().includes(needle) ||
      artifact.issue.identifier.toLowerCase().includes(needle) ||
      artifact.issue.title.toLowerCase().includes(needle)
    );
  });
}

function buildGroupsFromArtifacts(artifacts: CompanyArtifact[]): CompanyArtifactGroup[] {
  const byIssue = new Map<string, CompanyArtifact[]>();
  for (const artifact of artifacts) {
    const bucket = byIssue.get(artifact.issue.id) ?? [];
    bucket.push(artifact);
    byIssue.set(artifact.issue.id, bucket);
  }
  return [...byIssue.entries()]
    .map(([issueId, items]): CompanyArtifactGroup => {
      const sorted = [...items].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const newest = sorted[0]!;
      return {
        id: `task:${issueId}`,
        groupBy: "task",
        title: newest.issue.title,
        issue: newest.issue,
        count: sorted.length,
        mediaKinds: [...new Set(sorted.map((item) => item.mediaKind))],
        updatedAt: newest.updatedAt,
        href: `/issues/${encodeURIComponent(newest.issue.identifier)}`,
        previewArtifacts: sorted.slice(0, 3),
      };
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function ChatArtifactsPanel({
  companyId,
  agentId,
  projectId,
  conversationIssue,
  documentEditor,
  onOpenDocumentInTab,
  fixture,
}: ChatArtifactsPanelProps) {
  const [view, setView] = useState<ArtifactsV1View>(fixture?.initialView ?? "tasks");
  const [layout, setLayout] = useState<ArtifactsLayout>(fixture?.initialLayout ?? readStoredLayout);
  const [draftQuery, setDraftQuery] = useState(fixture?.initialQuery ?? "");
  const [query, setQuery] = useState((fixture?.initialQuery ?? "").trim());
  const [selectedGroup, setSelectedGroup] = useState<SelectedArtifactGroup | null>(
    fixture?.initialSelectedGroup ?? null,
  );
  const [selectedArtifact, setSelectedArtifact] = useState<CompanyArtifact | null>(
    fixture?.initialSelectedArtifact ?? null,
  );
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  const groupBy: ArtifactGroupBy = view === "tasks" ? "task" : "none";
  const kind: ArtifactKindFilter = view === "tasks" ? "all" : view;
  const viewingStackList = groupBy !== "none" && !selectedGroup;
  const viewingSelectedStack = groupBy !== "none" && Boolean(selectedGroup);
  const isFixture = Boolean(fixture);

  // Reset navigation when switching chats/projects.
  useEffect(() => {
    if (isFixture) return;
    setSelectedGroup(null);
    setSelectedArtifact(null);
  }, [agentId, projectId, conversationIssue?.id, isFixture]);

  useEffect(() => {
    const trimmed = draftQuery.trim();
    if (trimmed === query) return;
    const handle = window.setTimeout(() => setQuery(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [draftQuery, query]);

  const selectLayout = useCallback((next: ArtifactsLayout) => {
    setLayout(next);
    if (isFixture) return;
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, next);
    } catch {
      return;
    }
  }, [isFixture]);

  const selectView = useCallback((next: ArtifactsV1View) => {
    setView(next);
    setSelectedGroup(null);
    setSelectedArtifact(null);
  }, []);

  const selectGroupBy = useCallback((next: ArtifactGroupBy) => {
    setSelectedGroup(null);
    setSelectedArtifact(null);
    setView(next === "none" ? "all" : "tasks");
  }, []);

  const selectKind = useCallback((next: ArtifactKindFilter) => {
    setSelectedGroup(null);
    setSelectedArtifact(null);
    setView(next);
  }, []);

  const scopeParams = useMemo(
    () => (projectId ? { projectId } : { agentId }),
    [agentId, projectId],
  );

  const artifactsQuery = useInfiniteQuery({
    queryKey: [
      ...queryKeys.artifacts.list(companyId, kind, query, groupBy, selectedGroup?.issueId),
      "chat-panel",
      projectId ? `project:${projectId}` : `agent:${agentId}`,
    ],
    queryFn: ({ pageParam, signal }) =>
      artifactsApi.list(
        companyId,
        {
          scope: "library",
          ...scopeParams,
          kind,
          q: query || undefined,
          groupBy,
          groupIssueId: selectedGroup?.issueId,
          limit: ARTIFACTS_PAGE_SIZE,
          cursor: pageParam,
        },
        { signal },
      ),
    enabled: !isFixture && Boolean(companyId) && Boolean(projectId || agentId),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const conversationDocsQuery = useIssueDocuments(
    !isFixture && conversationIssue?.id ? conversationIssue.id : undefined,
  );

  const conversationDocsByKey = useMemo(() => {
    const map = new Map<string, IssueDocument>();
    for (const doc of conversationDocsQuery.data ?? []) {
      map.set(doc.key, doc);
    }
    if (fixture?.documentsByKey) {
      for (const [key, doc] of Object.entries(fixture.documentsByKey)) {
        map.set(key, doc);
      }
    }
    return map;
  }, [conversationDocsQuery.data, fixture?.documentsByKey]);

  const { isFetching, isFetchingNextPage, hasNextPage, fetchNextPage } = artifactsQuery;
  const artifactsView = useQueryView(artifactsQuery);

  useEffect(() => {
    if (isFixture || selectedArtifact) return;
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetching || isFetchingNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          void fetchNextPage();
        }
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchingNextPage, isFixture, selectedArtifact]);

  // Merge any human-authored general documents on the conversation issue that
  // the agent-scoped /artifacts query didn't already include.
  const conversationExtraDocs = useMemo<CompanyArtifact[]>(() => {
    if (isFixture || !conversationIssue) return [];
    const docs = (conversationDocsQuery.data ?? []).filter(
      (doc) => !isArtifactReviewDocumentKey(doc.key) && !SYSTEM_DOC_KEYS.has(doc.key),
    );
    if (docs.length === 0) return [];
    return docs.map((doc) => toConversationDocumentArtifact(conversationIssue, doc));
  }, [conversationDocsQuery.data, conversationIssue, isFixture]);

  const serverArtifacts = useMemo(
    () => artifactsQuery.data?.pages.flatMap((page) => page.artifacts) ?? [],
    [artifactsQuery.data],
  );
  const serverGroups = useMemo(
    () => artifactsQuery.data?.pages.flatMap((page) => page.groups ?? []) ?? [],
    [artifactsQuery.data],
  );

  const artifacts = useMemo(() => {
    if (fixture) {
      return filterFixtureArtifacts(fixture.artifacts, kind, query, selectedGroup?.issueId);
    }
    if (conversationExtraDocs.length === 0) return serverArtifacts;
    const eligibleDocs = filterFixtureArtifacts(conversationExtraDocs, kind, query, selectedGroup?.issueId);
    if (eligibleDocs.length === 0) return serverArtifacts;
    const seen = new Set(serverArtifacts.map(artifactIdentityKey));
    const missing = eligibleDocs.filter((doc) => !seen.has(artifactIdentityKey(doc)));
    if (missing.length === 0) return serverArtifacts;
    return [...missing, ...serverArtifacts].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }, [conversationExtraDocs, fixture, kind, query, selectedGroup?.issueId, serverArtifacts]);

  const groups = useMemo(() => {
    if (fixture) {
      const matching = filterFixtureArtifacts(fixture.artifacts, "all", query);
      if (fixture.groups && !query) return fixture.groups;
      return buildGroupsFromArtifacts(matching);
    }
    if (conversationExtraDocs.length === 0) return serverGroups;
    const matchingDocs = filterFixtureArtifacts(conversationExtraDocs, "all", query);
    if (matchingDocs.length === 0) return serverGroups;
    const conversationId = conversationIssue?.id;
    if (!conversationId) return serverGroups;
    const existingIndex = serverGroups.findIndex((g) => g.issue.id === conversationId);
    if (existingIndex >= 0) {
      const existing = serverGroups[existingIndex]!;
      const seen = new Set(existing.previewArtifacts.map(artifactIdentityKey));
      const additions = matchingDocs.filter((doc) => !seen.has(artifactIdentityKey(doc)));
      if (additions.length === 0) return serverGroups;
      const mergedPreview = [...additions, ...existing.previewArtifacts]
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .slice(0, 3);
      const next = [...serverGroups];
      next[existingIndex] = {
        ...existing,
        count: existing.count + additions.length,
        updatedAt: mergedPreview[0]?.updatedAt ?? existing.updatedAt,
        previewArtifacts: mergedPreview,
      };
      return next;
    }
    const conversationGroups = buildGroupsFromArtifacts(matchingDocs);
    return [...conversationGroups, ...serverGroups].sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
  }, [conversationExtraDocs, conversationIssue?.id, fixture, query, serverGroups]);

  const fixtureArtifactsByGroupIssueId = useMemo(() => {
    if (!fixture) return undefined;
    const map = new Map<string, CompanyArtifact[]>();
    const filtered = filterFixtureArtifacts(fixture.artifacts, kind, query);
    for (const artifact of filtered) {
      const list = map.get(artifact.issue.id) ?? [];
      list.push(artifact);
      map.set(artifact.issue.id, list);
    }
    return map;
  }, [fixture, kind, query]);

  const openGroup = useCallback((group: CompanyArtifactGroup) => {
    setSelectedArtifact(null);
    setSelectedGroup({
      issueId: group.issue.id,
      identifier: group.issue.identifier,
      title: group.title,
    });
  }, []);

  const openArtifactInline = useCallback((artifact: CompanyArtifact) => {
    setSelectedArtifact(artifact);
  }, []);

  const openTarget = useCallback(
    (artifact: CompanyArtifact): { onClick: () => void } => ({
      onClick: () => openArtifactInline(artifact),
    }),
    [openArtifactInline],
  );

  const goToRoot = useCallback(() => {
    setSelectedArtifact(null);
    setSelectedGroup(null);
  }, []);

  const showBreadcrumbs = Boolean(selectedGroup || selectedArtifact);
  const selectedArtifactName = selectedArtifact
    ? displayNameOf(subjectFromCompanyArtifact(selectedArtifact))
    : null;
  const selectedDocKey = selectedArtifact ? artifactDocumentKey(selectedArtifact) : null;

  const owner = projectId ? "project" : "agent";
  const showGroupCards = viewingStackList;
  const items = showGroupCards ? groups : artifacts;
  const searching = query.length > 0;

  const emptyMessage = showGroupCards
    ? searching
      ? "No tasks match this search."
      : projectId
        ? "This project doesn't have any artifacts yet."
        : "This agent hasn't produced any artifacts yet."
    : searching
      ? "Nothing matches this search."
      : viewingSelectedStack
        ? "Nothing in this task matches the current filters."
        : kind === "all"
          ? projectId
            ? "This project doesn't have any artifacts yet."
            : "This agent hasn't produced any artifacts yet."
          : "Nothing of this type yet.";

  const activeInitialDoc =
    selectedArtifact && selectedDocKey
      ? conversationDocsByKey.get(selectedDocKey)
      : undefined;

  return (
    <div
      data-testid="chat-artifacts-panel"
      className="@container flex h-full min-h-0 flex-col overflow-hidden"
    >
      {showBreadcrumbs ? (
        <header
          data-testid="chat-artifacts-breadcrumb-bar"
          className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3"
        >
          <nav
            aria-label="Artifacts breadcrumb"
            data-testid="chat-artifacts-breadcrumb"
            className="-mx-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="chat-artifacts-crumb-root"
              aria-label="Back to Artifacts"
              title="Back to Artifacts"
              onClick={goToRoot}
              className="h-7 shrink-0 gap-1.5 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
              <span>Artifacts</span>
            </Button>

            {selectedGroup ? (
              <>
                <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                {selectedArtifact ? (
                  <button
                    type="button"
                    data-testid="chat-artifacts-crumb-group"
                    onClick={() => setSelectedArtifact(null)}
                    title={`${sourceLabel(selectedGroup.identifier)} · ${selectedGroup.title}`}
                    className="max-w-36 shrink-0 truncate rounded px-1 py-0.5 font-mono text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {sourceLabel(selectedGroup.identifier)}
                  </button>
                ) : (
                  <span
                    aria-current="page"
                    data-testid="chat-artifacts-crumb-current"
                    title={`${sourceLabel(selectedGroup.identifier)} · ${selectedGroup.title}`}
                    className="flex min-w-0 items-center gap-1.5 truncate px-1 font-medium text-foreground"
                  >
                    <span className="shrink-0 font-mono">{sourceLabel(selectedGroup.identifier)}</span>
                    <span className="truncate font-normal text-muted-foreground">{selectedGroup.title}</span>
                  </span>
                )}
              </>
            ) : null}

            {selectedArtifact && selectedArtifactName ? (
              <>
                <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                <span
                  aria-current="page"
                  data-testid="chat-artifacts-crumb-current"
                  title={selectedArtifactName}
                  className="min-w-0 truncate px-1 font-medium text-foreground"
                >
                  {selectedArtifactName}
                </span>
              </>
            ) : null}
          </nav>

          {selectedArtifact ? (
            <div className="flex shrink-0 items-center gap-1">
              {selectedDocKey && onOpenDocumentInTab ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="size-7 text-muted-foreground hover:text-foreground"
                      aria-label="Open document in own tab"
                      onClick={() =>
                        onOpenDocumentInTab({
                          issueId: selectedArtifact.issue.id,
                          documentKey: selectedDocKey,
                          title: selectedArtifactName ?? selectedArtifact.title,
                        })
                      }
                    >
                      <PanelRightOpen className="size-3.5" aria-hidden />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={4}>
                    Open in own tab
                  </TooltipContent>
                </Tooltip>
              ) : null}
              {selectedArtifact.issue.identifier && selectedArtifact.issue.id !== conversationIssue?.id ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      asChild
                      variant="ghost"
                      size="icon-xs"
                      className="size-7 text-muted-foreground hover:text-foreground"
                    >
                      <Link
                        to={createIssueDetailPath(encodeURIComponent(selectedArtifact.issue.identifier))}
                        disableIssueQuicklook
                        aria-label={`Open ${sourceLabel(selectedArtifact.issue.identifier)}`}
                      >
                        <ArrowUpRight className="size-3.5" aria-hidden />
                      </Link>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={4}>
                    Open {sourceLabel(selectedArtifact.issue.identifier)}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          ) : null}
        </header>
      ) : null}

      {selectedArtifact ? (
        <ChatArtifactDetailView
          companyId={companyId}
          artifact={selectedArtifact}
          conversationIssueId={conversationIssue?.id}
          agentMap={documentEditor?.agentMap}
          userProfileMap={documentEditor?.userProfileMap}
          initialDocument={activeInitialDoc}
          preloadedText={fixture?.textContentById?.[selectedArtifact.id]}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto scrollbar-while-scrolling px-4 py-3">
          <div className="space-y-4">
            <ArtifactsToolbar
              compact
              query={draftQuery}
              onQueryChange={setDraftQuery}
              groupBy={groupBy}
              onGroupByChange={selectGroupBy}
              kind={kind}
              onKindChange={selectKind}
              searchLabel="Search artifacts"
              searchPlaceholder="Search artifacts…"
              filters={
                selectedGroup ? (
                  <></>
                ) : (
                  <ArtifactsV1Filters
                    view={artifactsV1View(groupBy, kind)}
                    onViewChange={selectView}
                    size="compact"
                  />
                )
              }
              viewControls={<ArtifactLayoutToggle layout={layout} onLayoutChange={selectLayout} />}
            />

            {!isFixture && (artifactsView.kind === "loading" || artifactsView.kind === "reconnecting") ? (
              <PageSkeleton variant="list" />
            ) : !isFixture && artifactsView.kind === "error" ? (
              <QueryErrorState
                error={artifactsView.error}
                action={`load this ${owner}'s artifacts`}
                onRetry={artifactsView.retry}
                retrying={artifactsView.isFetching}
              />
            ) : items.length === 0 ? (
              <EmptyState
                icon={showGroupCards ? Layers : Package}
                message={emptyMessage}
                graphic={<ArtifactEmptyGraphic stack={showGroupCards} kind={EMPTY_GRAPHIC_KIND[kind]} />}
              />
            ) : layout === "list" ? (
              <ArtifactsListView
                companyId={companyId}
                groups={showGroupCards ? groups : null}
                artifacts={artifacts}
                kind={kind}
                query={query}
                openTarget={openTarget}
                agentId={projectId ? undefined : agentId}
                projectId={projectId ?? undefined}
                artifactsByGroupIssueId={fixtureArtifactsByGroupIssueId}
              />
            ) : (
              <ArtifactTileGrid layout={layout} surface="panel">
                {showGroupCards
                  ? groups.map((group) => {
                      const first = group.previewArtifacts[0];
                      if (group.count > 1 || !first) {
                        return (
                          <ArtifactStackTile
                            key={group.id}
                            identifier={group.issue.identifier}
                            title={group.title}
                            count={group.count}
                            updatedAt={group.updatedAt}
                            front={
                              first
                                ? subjectFromCompanyArtifact(first)
                                : {
                                    kind: "file",
                                    title: group.title,
                                    updatedAt: group.updatedAt,
                                    taskIdentifier: group.issue.identifier,
                                  }
                            }
                            onClick={() => openGroup(group)}
                          />
                        );
                      }
                      return (
                        <ArtifactSingleTile
                          key={group.id}
                          subject={subjectFromCompanyArtifact(first)}
                          onClick={() => openArtifactInline(first)}
                        />
                      );
                    })
                  : artifacts.map((artifact) => (
                      <ArtifactSingleTile
                        key={artifactIdentityKey(artifact)}
                        subject={subjectFromCompanyArtifact(artifact)}
                        onClick={() => openArtifactInline(artifact)}
                      />
                    ))}
              </ArtifactTileGrid>
            )}

            {!isFixture && items.length > 0 ? (
              <div
                ref={loadMoreRef}
                className="flex min-h-8 items-center justify-center pb-2 text-xs text-muted-foreground"
              >
                {isFetchingNextPage ? "Loading more…" : hasNextPage ? null : isFetching ? "Updating…" : null}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

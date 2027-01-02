import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Layers, Package } from "lucide-react";
import type { To } from "react-router-dom";
import {
  artifactsApi,
  type ArtifactGroupBy,
  type ArtifactKindFilter,
} from "../api/artifacts";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { queryKeys } from "../lib/queryKeys";
import { EMPTY_GRAPHIC_KIND, sourceLabel } from "@/components/artifacts/v1/kinds";
import { ArtifactEmptyGraphic } from "@/components/artifacts/v1/ArtifactEmptyGraphic";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, isQueryViewSettled, useQueryView } from "../components/QueryView";
import { ArtifactCard } from "../components/artifacts/ArtifactCard";
import { ArtifactGroupCard } from "../components/artifacts/ArtifactGroupCard";
import { useSearchParams, Link } from "@/lib/router";
import { ArtifactLayoutToggle, ArtifactsToolbar, ARTIFACT_KIND_FILTERS, type ArtifactsLayout } from "@/components/artifacts/ArtifactsToolbar";
import { useArtifactPreview } from "@/components/artifacts/ArtifactPreview";
import { ArtifactsListView } from "@/components/artifacts/ArtifactsListView";
import { ArtifactSingleTile, ArtifactStackTile, ArtifactTileGrid, ArtifactsV1Filters, artifactsV1View, subjectFromCompanyArtifact, type ArtifactsV1View } from "@/components/artifacts/v1";
import { useArtifactsV1Enabled } from "@/hooks/useArtifactsV1Enabled";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
export { ARTIFACT_KIND_FILTERS, ARTIFACT_GROUP_OPTIONS, artifactGroupByLabel } from "@/components/artifacts/ArtifactsToolbar";

const ARTIFACTS_PAGE_SIZE = 30;
const SEARCH_DEBOUNCE_MS = 250;

const LAYOUT_STORAGE_KEY = DEVICE_STORAGE_KEYS.artifactsLayout;
const LAYOUTS = new Set<ArtifactsLayout>(["grid", "compact", "list"]);

function readStoredLayout(): ArtifactsLayout {
  try {
    const stored = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    return stored && LAYOUTS.has(stored as ArtifactsLayout) ? (stored as ArtifactsLayout) : "grid";
  } catch {
    return "grid";
  }
}

const KIND_VALUES = new Set(ARTIFACT_KIND_FILTERS.map((filter) => filter.value));

function parseGroupBy(value: string | null): ArtifactGroupBy {
  if (value === "none" || value === "task" || value === "parent_task") return value;
  return "task";
}

function parseKind(value: string | null): ArtifactKindFilter {
  return value && KIND_VALUES.has(value as ArtifactKindFilter)
    ? (value as ArtifactKindFilter)
    : "all";
}

export function Artifacts() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [searchParams, setSearchParams] = useSearchParams();
  const { enabled: v1 } = useArtifactsV1Enabled();
  const kind = parseKind(searchParams.get("kind"));
  const query = searchParams.get("q") ?? "";
  const projectId = searchParams.get("projectId") ?? undefined;
  const agentId = searchParams.get("agentId") ?? undefined;
  const urlGroupBy = parseGroupBy(searchParams.get("groupBy"));
  // Artifacts V1 has one row of views: a kind is always a flat view, so a kind in the URL
  // overrides a grouping there — the view row then says what the page shows.
  const groupBy: ArtifactGroupBy = !v1 ? urlGroupBy : kind !== "all" || urlGroupBy === "none" ? "none" : "task";
  const [filterOpen, setFilterOpen] = useState(false);
  const [layout, setLayout] = useState<ArtifactsLayout>(readStoredLayout);
  const selectLayout = useCallback((next: ArtifactsLayout) => {
    setLayout(next);
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, next);
    } catch {
      return;
    }
  }, []);
  const preview = useArtifactPreview();
  const groupIssueId = searchParams.get("groupIssueId") ?? undefined;

  const [draftQuery, setDraftQuery] = useState(query);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  const grouping = groupBy !== "none";
  const viewingStackList = grouping && !groupIssueId;
  const viewingSelectedStack = grouping && !!groupIssueId;

  // Keep the search box in sync when the committed query changes from outside
  // (e.g. back/forward navigation or a shared URL), without clobbering in-flight
  // typing (which leaves `query` unchanged until the debounce commits).
  useEffect(() => {
    setDraftQuery((prev) => (prev.trim() === query ? prev : query));
  }, [query]);

  // Debounce the search box into the `q` URL param so searches are shareable.
  useEffect(() => {
    const trimmed = draftQuery.trim();
    if (trimmed === query) return;
    const handle = window.setTimeout(() => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (trimmed) next.set("q", trimmed);
          else next.delete("q");
          return next;
        },
        { replace: true },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [draftQuery, query, setSearchParams]);

  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;

  const updateParams = useCallback(
    (mutate: (next: URLSearchParams) => void) => {
      const current = searchParamsRef.current;
      const next = new URLSearchParams(current);
      mutate(next);
      if (next.toString() === current.toString()) return;
      searchParamsRef.current = next;
      setSearchParams(next);
    },
    [setSearchParams],
  );

  const selectKind = useCallback(
    (value: ArtifactKindFilter) => {
      updateParams((next) => {
        if (value === "all") next.delete("kind");
        else next.set("kind", value);
      });
    },
    [updateParams],
  );

  // Artifacts V1: one row of views. Tasks is the task grouping; every other
  // view is the flat list, filtered by kind. Either way the open stack closes.
  const selectV1View = useCallback(
    (view: ArtifactsV1View) => {
      updateParams((next) => {
        next.delete("groupIssueId");
        if (view === "tasks") {
          next.delete("groupBy");
          next.delete("kind");
          return;
        }
        next.set("groupBy", "none");
        if (view === "all") next.delete("kind");
        else next.set("kind", view);
      });
    },
    [updateParams],
  );

  const selectGroupBy = useCallback(
    (value: ArtifactGroupBy) => {
      updateParams((next) => {
        // Switching the grouping mode always returns to the stack list.
        next.delete("groupIssueId");
        if (value === "task") next.delete("groupBy");
        else next.set("groupBy", value);
        // Artifacts V1: a grouping is the Tasks view, which carries no kind filter.
        if (v1 && value !== "none") next.delete("kind");
      });
    },
    [updateParams, v1],
  );

  const selectProjectId = useCallback(
    (value: string | undefined) => {
      updateParams((next) => {
        next.delete("groupIssueId");
        if (value) next.set("projectId", value);
        else next.delete("projectId");
      });
    },
    [updateParams],
  );

  const selectAgentId = useCallback(
    (value: string | undefined) => {
      updateParams((next) => {
        next.delete("groupIssueId");
        if (value) next.set("agentId", value);
        else next.delete("agentId");
      });
    },
    [updateParams],
  );

  const clearFilters = useCallback(() => {
    updateParams((next) => {
      next.delete("groupIssueId");
      next.delete("projectId");
      next.delete("agentId");
    });
  }, [updateParams]);

  // Build a relative `To` that preserves the active filters/search while
  // changing only the grouping selection. A bare query string keeps the current
  // pathname (the company-prefixed /artifacts route) and stays linkable.
  const buildTo = useCallback(
    (mutate: (next: URLSearchParams) => void): To => {
      const next = new URLSearchParams(searchParams);
      mutate(next);
      const serialized = next.toString();
      return serialized ? `?${serialized}` : "?";
    },
    [searchParams],
  );

  const stackTo = useCallback(
    (issueId: string): To =>
      buildTo((next) => {
        if (groupBy === "task") next.delete("groupBy");
        else if (groupBy !== "none") next.set("groupBy", groupBy);
        next.set("groupIssueId", issueId);
      }),
    [buildTo, groupBy],
  );

  const backToStacksTo = useMemo<To>(
    () =>
      buildTo((next) => {
        if (groupBy === "task") next.delete("groupBy");
        next.delete("groupIssueId");
      }),
    [buildTo, groupBy],
  );

  const shouldLoadFilterOptions = Boolean(selectedCompanyId) && (filterOpen || Boolean(projectId) || Boolean(agentId));
  const projectsQuery = useQuery({
    ...companyProjectsQuery(selectedCompanyId!, { includeArchived: true }),
    enabled: shouldLoadFilterOptions,
  });
  const agentsQuery = useQuery({
    ...companyAgentsQuery(selectedCompanyId!),
    enabled: shouldLoadFilterOptions,
  });
  const projectsView = useQueryView(projectsQuery);
  const agentsView = useQueryView(agentsQuery);
  const projectFilterOptions = useMemo(
    () =>
      (projectsQuery.data ?? [])
        .filter((project) => !project.archivedAt || project.id === projectId)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((project) => ({ id: project.id, name: project.name })),
    [projectsQuery.data, projectId],
  );
  const agentFilterOptions = useMemo(
    () =>
      (agentsQuery.data ?? [])
        .filter((agent) => agent.status !== "terminated" || agent.id === agentId)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((agent) => ({ id: agent.id, name: agent.name })),
    [agentsQuery.data, agentId],
  );

  const artifactsQuery = useInfiniteQuery({
    queryKey: queryKeys.artifacts.list(selectedCompanyId!, kind, query, groupBy, groupIssueId, projectId, agentId),
    queryFn: ({ pageParam, signal }) =>
      artifactsApi.list(
        selectedCompanyId!,
        {
          scope: "library",
          kind,
          q: query || undefined,
          projectId,
          agentId,
          groupBy,
          groupIssueId,
          limit: ARTIFACTS_PAGE_SIZE,
          cursor: pageParam,
        },
        { signal },
      ),
    enabled: !!selectedCompanyId,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const {
    data,
    isFetching,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
  } = artifactsQuery;
  const artifactsView = useQueryView(artifactsQuery);
  usePageContentReady(
    !selectedCompanyId ||
      isQueryViewSettled(artifactsView.kind),
    null,
    { enabled: Boolean(selectedCompanyId) },
  );

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetching || isFetchingNextPage) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        void fetchNextPage();
      }
    }, { rootMargin: "320px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchingNextPage]);

  const artifacts = useMemo(() => data?.pages.flatMap((page) => page.artifacts) ?? [], [data]);
  const groups = useMemo(
    () => data?.pages.flatMap((page) => page.groups ?? []) ?? [],
    [data],
  );
  const selectedGroup = useMemo(
    () => data?.pages.map((page) => page.selectedGroup).find(Boolean) ?? null,
    [data],
  );
  const searching = query.length > 0;

  useEffect(() => {
    if (viewingSelectedStack && selectedGroup) {
      setBreadcrumbs([
        { label: "Library", href: "/artifacts" },
        { label: `${sourceLabel(selectedGroup.issue.identifier)} · ${selectedGroup.title}` },
      ]);
    } else {
      setBreadcrumbs([{ label: "Library" }]);
    }
  }, [setBreadcrumbs, viewingSelectedStack, selectedGroup]);

  if (!selectedCompanyId) {
    return <EmptyState icon={Package} message="Select an organization to view its library." />;
  }

  const showGroupCards = viewingStackList;
  const items = showGroupCards ? groups : artifacts;
  const singleArtifacts = showGroupCards ? groups.flatMap((group) => (group.count === 1 && group.previewArtifacts[0] ? [group.previewArtifacts[0]] : [])) : artifacts;

  const hasPopoverFilters = Boolean(projectId) || Boolean(agentId);
  const emptyMessage = showGroupCards
    ? hasPopoverFilters
      ? "No tasks match the current filters."
      : searching
        ? "No tasks match this search."
        : "Nothing here yet. Files, pull requests and previews from your tasks will appear here."
    : hasPopoverFilters
      ? "Nothing matches the current filters."
      : searching
        ? "Nothing matches this search."
        : viewingSelectedStack
          ? "Nothing in this task matches the current filters."
          : kind === "all"
            ? "Nothing here yet. Files, pull requests and previews from your tasks will appear here."
            : "Nothing of this type yet.";

  return (
    <div className="w-full max-w-6xl space-y-5">
      <ArtifactsToolbar
        query={draftQuery}
        onQueryChange={setDraftQuery}
        groupBy={groupBy}
        onGroupByChange={selectGroupBy}
        kind={kind}
        onKindChange={selectKind}
        filters={v1 ? <ArtifactsV1Filters view={artifactsV1View(groupBy, kind)} onViewChange={selectV1View} /> : undefined}
        viewControls={v1 ? <ArtifactLayoutToggle layout={layout} onLayoutChange={selectLayout} /> : undefined}
        filterPopover={{
          projectId,
          onProjectIdChange: selectProjectId,
          agentId,
          onAgentIdChange: selectAgentId,
          projects: projectFilterOptions,
          agents: agentFilterOptions,
          loadingProjects: projectsView.kind === "loading" || projectsView.kind === "reconnecting",
          loadingAgents: agentsView.kind === "loading" || agentsView.kind === "reconnecting",
          projectsError:
            projectsView.kind === "error"
              ? projectsView.error instanceof Error
                ? projectsView.error
                : new Error("Failed to load projects")
              : null,
          agentsError:
            agentsView.kind === "error"
              ? agentsView.error instanceof Error
                ? agentsView.error
                : new Error("Failed to load agents")
              : null,
          onRetryProjects: projectsView.retry,
          onRetryAgents: agentsView.retry,
          onClear: clearFilters,
          onOpenChange: setFilterOpen,
        }}
      />

      {viewingSelectedStack ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Link
            to={backToStacksTo}
            data-testid="artifact-stack-back"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            All tasks
          </Link>
          {selectedGroup ? (
            <span className="truncate text-muted-foreground">
              <span className="text-foreground/80">{sourceLabel(selectedGroup.issue.identifier)}</span>{" "}
              {selectedGroup.title}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Loaded artifacts stay on screen through a failed refetch; an outage
          before the first load shows the skeleton, a real failure shows copy. */}
      {artifactsView.kind === "loading" || artifactsView.kind === "reconnecting" ? (
        <PageSkeleton variant="list" />
      ) : artifactsView.kind === "error" ? (
        <QueryErrorState
          error={artifactsView.error}
          action="load the library"
          onRetry={artifactsView.retry}
          retrying={artifactsView.isFetching}
        />
      ) : items.length === 0 ? (
        <EmptyState icon={showGroupCards ? Layers : Package} message={emptyMessage}
          graphic={<ArtifactEmptyGraphic stack={showGroupCards} kind={EMPTY_GRAPHIC_KIND[kind]} />} />
      ) : v1 ? (
        <>
          {/* Artifacts V1 (doc/plans/2026-10-22-artifacts-mvp-v1.md): a task with several artifacts is a stack
              whose newest artifact is the first page; a task with one, and every flat view, is a single tile. */}
          {layout === "list" ? (
            <ArtifactsListView companyId={selectedCompanyId} groups={showGroupCards ? groups : null} artifacts={artifacts} kind={kind} query={query} projectId={projectId} agentId={agentId} openTarget={preview.openTarget} />
          ) : (
            <ArtifactTileGrid layout={layout}>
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
                          front={first ? subjectFromCompanyArtifact(first) : { kind: "file", title: group.title, updatedAt: group.updatedAt, taskIdentifier: group.issue.identifier }}
                          to={stackTo(group.issue.id)}
                        />
                      );
                    }
                    return <ArtifactSingleTile key={group.id} subject={subjectFromCompanyArtifact(first)} {...preview.openTarget(first, singleArtifacts)} />;
                  })
                : artifacts.map((artifact) => (
                    <ArtifactSingleTile key={`${artifact.source}:${artifact.id}`} subject={subjectFromCompanyArtifact(artifact)} {...preview.openTarget(artifact, artifacts)} />
                  ))}
            </ArtifactTileGrid>
          )}
          {preview.modal}
          <div ref={loadMoreRef} className="flex min-h-10 items-center justify-center pb-2 text-xs text-muted-foreground">
            {isFetchingNextPage ? "Loading more..." : hasNextPage ? null : isFetching ? "Updating..." : null}
          </div>
        </>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-3">
            {showGroupCards
              ? groups.map((group) => (
                  <ArtifactGroupCard key={group.id} group={group} to={stackTo(group.issue.id)} />
                ))
              : artifacts.map((artifact) => (
                  <ArtifactCard key={`${artifact.source}:${artifact.id}`} artifact={artifact} />
                ))}
          </div>
          <div ref={loadMoreRef} className="flex min-h-10 items-center justify-center pb-2 text-xs text-muted-foreground">
            {isFetchingNextPage
              ? "Loading more..."
              : hasNextPage
                ? null
                : isFetching
                  ? "Updating..."
                  : null}
          </div>
        </>
      )}
    </div>
  );
}

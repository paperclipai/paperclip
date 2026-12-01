import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Package } from "lucide-react";
import {
  artifactsApi,
  type ArtifactGroupBy,
  type ArtifactKindFilter,
  type CompanyArtifact,
} from "../api/artifacts";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { useNavigate, useSearchParams, Link } from "@/lib/router";
import { ARTIFACT_KIND_FILTERS } from "@/components/artifacts/ArtifactsToolbar";
import {
  FileRow,
  FileStackRow,
  FilesColumnHeader,
  FilesDayGroup,
  FilesEmpty,
  FilesFilterBar,
  FilesHeader,
  FilesProjects,
  groupFilesByDay,
} from "@/components/files/FilesList";
import { FileViewer, FileViewerMissing } from "@/components/files/FileViewer";
export { ARTIFACT_KIND_FILTERS, ARTIFACT_GROUP_OPTIONS, artifactGroupByLabel } from "@/components/artifacts/ArtifactsToolbar";

const ARTIFACTS_PAGE_SIZE = 30;
const SEARCH_DEBOUNCE_MS = 250;

const KIND_VALUES = new Set(ARTIFACT_KIND_FILTERS.map((filter) => filter.value));

/** Files opens on Recent, the flat list grouped by day. `groupBy=task` shows the files task by task. */
function parseGroupBy(value: string | null): ArtifactGroupBy {
  if (value === "task" || value === "parent_task") return value;
  return "none";
}

function parseKind(value: string | null): ArtifactKindFilter {
  return value && KIND_VALUES.has(value as ArtifactKindFilter)
    ? (value as ArtifactKindFilter)
    : "all";
}

/**
 * Files (the Artifacts route): what agents sent, as a dense list. A file opens in place in the viewer, with its
 * comments beside it; `?file=<id>` keeps it open across reloads and shared links.
 */
export function Artifacts() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const kind = parseKind(searchParams.get("kind"));
  const query = searchParams.get("q") ?? "";
  const groupBy = parseGroupBy(searchParams.get("groupBy"));
  const groupIssueId = searchParams.get("groupIssueId") ?? undefined;
  const projectId = searchParams.get("project") ?? undefined;
  const openFileId = searchParams.get("file");

  const [draftQuery, setDraftQuery] = useState(query);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const openedHereRef = useRef(false);

  const grouping = groupBy !== "none";
  const viewingStackList = grouping && !groupIssueId;
  const viewingSelectedStack = grouping && !!groupIssueId;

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

  // "/" jumps to search while the list is showing.
  useEffect(() => {
    if (openFileId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [openFileId]);

  const updateParams = useCallback(
    (mutate: (next: URLSearchParams) => void, options?: { replace?: boolean }) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        mutate(next);
        return next;
      }, options);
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

  const selectGroupBy = useCallback(
    (value: ArtifactGroupBy) => {
      updateParams((next) => {
        next.delete("groupIssueId");
        if (value === "none") next.delete("groupBy");
        else next.set("groupBy", value);
      });
    },
    [updateParams],
  );

  const selectProject = useCallback(
    (value: string | null) => {
      updateParams((next) => {
        next.delete("groupIssueId");
        if (value) next.set("project", value);
        else next.delete("project");
      });
    },
    [updateParams],
  );

  const openFile = useCallback(
    (file: CompanyArtifact) => {
      openedHereRef.current = true;
      updateParams((next) => next.set("file", file.id));
    },
    [updateParams],
  );

  const closeFile = useCallback(() => {
    if (openedHereRef.current) {
      openedHereRef.current = false;
      navigate(-1);
      return;
    }
    updateParams((next) => next.delete("file"), { replace: true });
  }, [navigate, updateParams]);

  const linkWith = useCallback(
    (mutate: (next: URLSearchParams) => void): string => {
      const next = new URLSearchParams(searchParams);
      next.delete("file");
      mutate(next);
      const serialized = next.toString();
      return serialized ? `?${serialized}` : "?";
    },
    [searchParams],
  );

  const artifactsQuery = useInfiniteQuery({
    queryKey: [...queryKeys.artifacts.list(selectedCompanyId!, kind, query, groupBy, groupIssueId), projectId ?? null],
    queryFn: ({ pageParam }) =>
      artifactsApi.list(selectedCompanyId!, {
        kind,
        projectId,
        q: query || undefined,
        groupBy,
        groupIssueId,
        limit: ARTIFACTS_PAGE_SIZE,
        cursor: pageParam,
      }),
    enabled: !!selectedCompanyId,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const { data, isFetching, isFetchingNextPage, hasNextPage, fetchNextPage } = artifactsQuery;
  const artifactsView = useQueryView(artifactsQuery);
  const { data: projects } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetchingNextPage) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage();
    }, { rootMargin: "320px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  const artifacts = useMemo(() => data?.pages.flatMap((page) => page.artifacts) ?? [], [data]);
  const groups = useMemo(() => data?.pages.flatMap((page) => page.groups ?? []) ?? [], [data]);
  const selectedGroup = useMemo(() => data?.pages.map((page) => page.selectedGroup).find(Boolean) ?? null, [data]);
  const dayGroups = useMemo(() => groupFilesByDay(artifacts), [artifacts]);
  const selectedProject = projectId ? (projects ?? []).find((project) => project.id === projectId) ?? null : null;
  const openFileData = useMemo(() => {
    if (!openFileId) return null;
    return artifacts.find((file) => file.id === openFileId)
      ?? groups.flatMap((group) => group.previewArtifacts).find((file) => file.id === openFileId)
      ?? null;
  }, [artifacts, groups, openFileId]);
  const searching = query.length > 0;
  const filtered = searching || kind !== "all" || Boolean(projectId);

  useEffect(() => {
    const crumbs: { label: string; href?: string }[] = [{ label: "Files", href: "/artifacts" }];
    if (selectedProject) crumbs.push({ label: selectedProject.name, href: `/artifacts?project=${selectedProject.id}` });
    if (viewingSelectedStack && selectedGroup) crumbs.push({ label: `${selectedGroup.issue.identifier} · ${selectedGroup.title}` });
    const last = crumbs[crumbs.length - 1]!;
    crumbs[crumbs.length - 1] = { label: last.label };
    setBreadcrumbs(crumbs);
  }, [setBreadcrumbs, viewingSelectedStack, selectedGroup, selectedProject]);

  if (!selectedCompanyId) {
    return <EmptyState icon={Package} message="Select an organization to view files." />;
  }

  const clearFilters = () => {
    setDraftQuery("");
    updateParams((next) => {
      next.delete("q");
      next.delete("kind");
      next.delete("project");
    });
  };

  const emptyMessage = viewingStackList
    ? searching ? `No tasks with files match “${query}”.` : "No files yet. Agents keep their reports and handoffs here."
    : searching
      ? `No file matches “${query}”.`
      : filtered
        ? "No files match these filters."
        : "Nothing here yet. Agents keep their reports and handoffs here.";

  const empty = viewingStackList ? groups.length === 0 : artifacts.length === 0;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 pb-16 pt-2">
      <FilesHeader
        title={selectedProject ? selectedProject.name : "Files"}
        query={draftQuery}
        onQueryChange={setDraftQuery}
        searchRef={searchRef}
      />

      <div className="flex min-w-0 flex-col gap-10 lg:flex-row lg:gap-16">
        <section aria-label={viewingStackList ? "Files by task" : "Recent files"} className="flex min-w-0 flex-1 flex-col gap-3">
          <FilesFilterBar kind={kind} onKindChange={selectKind} groupBy={groupBy} onGroupByChange={selectGroupBy} />

          {viewingSelectedStack ? (
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <Link
                to={linkWith((next) => next.delete("groupIssueId"))}
                data-testid="artifact-stack-back"
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-muted-foreground hover:bg-(--rf-raised) hover:text-foreground"
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                All tasks
              </Link>
              {selectedGroup ? (
                <span className="min-w-0 truncate text-muted-foreground">
                  <span className="font-mono text-xs">{selectedGroup.issue.identifier}</span> {selectedGroup.title}
                </span>
              ) : null}
            </div>
          ) : null}

          {artifactsView.kind === "loading" || artifactsView.kind === "reconnecting" ? (
            <PageSkeleton variant="list" />
          ) : artifactsView.kind === "error" ? (
            <QueryErrorState
              error={artifactsView.error}
              action="load files"
              onRetry={artifactsView.retry}
              retrying={artifactsView.isFetching}
            />
          ) : empty ? (
            <FilesEmpty message={emptyMessage} onClear={filtered ? clearFilters : undefined} />
          ) : viewingStackList ? (
            <ul className="flex flex-col">
              {groups.map((group) => {
                const only = group.count === 1 ? group.previewArtifacts[0] : undefined;
                return only ? (
                  <FileRow key={group.id} file={only} onOpen={() => openFile(only)} />
                ) : (
                  <FileStackRow
                    key={group.id}
                    group={group}
                    to={linkWith((next) => next.set("groupIssueId", group.issue.id))}
                  />
                );
              })}
            </ul>
          ) : (
            <div className="flex min-w-0 flex-col">
              <FilesColumnHeader />
              {viewingSelectedStack ? (
                <ul className="flex flex-col pt-2">
                  {artifacts.map((file) => (
                    <FileRow key={`${file.source}:${file.id}`} file={file} onOpen={() => openFile(file)} />
                  ))}
                </ul>
              ) : (
                dayGroups.map((day) => (
                  <FilesDayGroup key={day.label} label={day.label}>
                    {day.items.map((file) => (
                      <FileRow key={`${file.source}:${file.id}`} file={file} onOpen={() => openFile(file)} />
                    ))}
                  </FilesDayGroup>
                ))
              )}
            </div>
          )}
          <div ref={loadMoreRef} className="flex min-h-10 items-center justify-center text-xs text-muted-foreground" role="status">
            {isFetchingNextPage ? "Loading more files…" : hasNextPage ? null : isFetching && !empty ? "Updating files…" : null}
          </div>
        </section>

        <aside className="w-full shrink-0 lg:w-64">
          <FilesProjects projects={projects ?? []} selected={projectId ?? null} onSelect={selectProject} />
        </aside>
      </div>

      {openFileId ? (
        openFileData ? (
          <FileViewer key={openFileData.id} file={openFileData} onClose={closeFile} />
        ) : artifactsView.kind === "loading" || isFetching ? null : (
          <FileViewerMissing onClose={closeFile} />
        )
      ) : null}
    </div>
  );
}

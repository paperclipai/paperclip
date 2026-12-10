import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { CompanyArtifact, CompanyArtifactGroup } from "@paperclipai/shared";
import { artifactsApi, type ArtifactKindFilter } from "@/api/artifacts";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { ArtifactList, ArtifactListRow, ArtifactTaskListRow, subjectFromCompanyArtifact } from "@/components/artifacts/v1";
import { queryKeys } from "@/lib/queryKeys";

type OpenTarget = (artifact: CompanyArtifact, siblings: CompanyArtifact[]) => { to?: string; onClick?: () => void };

const GROUP_ARTIFACT_LIMIT = 100;

const keyOf = (artifact: CompanyArtifact) => `${artifact.source}:${artifact.id}`;

function TaskGroup({ companyId, group, kind, query, openTarget }: { companyId: string; group: CompanyArtifactGroup; kind: ArtifactKindFilter; query: string; openTarget: OpenTarget }) {
  const [expanded, setExpanded] = useState(false);
  const children = useInfiniteQuery({
    queryKey: [...queryKeys.artifacts.list(companyId, kind, query, group.groupBy, group.issue.id), "list-group"],
    queryFn: ({ pageParam }) => artifactsApi.list(companyId, {
      kind,
      q: query || undefined,
      groupBy: group.groupBy,
      groupIssueId: group.issue.id,
      limit: GROUP_ARTIFACT_LIMIT,
      cursor: pageParam,
    }),
    enabled: expanded,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const view = useQueryView(children);
  const artifacts = children.data?.pages.flatMap((page) => page.artifacts) ?? group.previewArtifacts;
  return (
    <ArtifactTaskListRow
      identifier={group.issue.identifier}
      title={group.title}
      count={group.count}
      updatedAt={group.updatedAt}
      expanded={expanded}
      onToggle={() => setExpanded((open) => !open)}
    >
      {artifacts.map((artifact) => (
        <ArtifactListRow key={keyOf(artifact)} nested subject={subjectFromCompanyArtifact(artifact)} {...openTarget(artifact, artifacts)} />
      ))}
      {view.kind === "error" ? (
        <li className="py-2 pl-18 pr-3">
          <QueryErrorState error={children.error} action="load this task's artifacts" onRetry={view.retry} retrying={view.isFetching} />
        </li>
      ) : children.isFetching && !children.data ? (
        <li className="py-2 pl-18 text-xs text-muted-foreground" role="status">Loading artifacts…</li>
      ) : null}
      {children.hasNextPage ? (
        <li className="py-2 pl-18 pr-3">
          <button
            type="button"
            className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:cursor-default disabled:opacity-60"
            onClick={() => void children.fetchNextPage()}
            disabled={children.isFetchingNextPage}
          >
            {children.isFetchingNextPage ? "Loading older artifacts…" : "Load older artifacts"}
          </button>
        </li>
      ) : null}
    </ArtifactTaskListRow>
  );
}

export function ArtifactsListView({
  companyId,
  groups,
  artifacts,
  kind,
  query,
  openTarget,
}: {
  companyId: string;
  groups: CompanyArtifactGroup[] | null;
  artifacts: CompanyArtifact[];
  kind: ArtifactKindFilter;
  query: string;
  openTarget: OpenTarget;
}) {
  if (groups) {
    const singles = groups.flatMap((group) => (group.count === 1 && group.previewArtifacts[0] ? [group.previewArtifacts[0]] : []));
    return (
      <ArtifactList>
        {groups.map((group) => {
          const only = group.count === 1 ? group.previewArtifacts[0] : undefined;
          if (only) return <ArtifactListRow key={group.id} subject={subjectFromCompanyArtifact(only)} {...openTarget(only, singles)} />;
          return <TaskGroup key={group.id} companyId={companyId} group={group} kind={kind} query={query} openTarget={openTarget} />;
        })}
      </ArtifactList>
    );
  }
  return (
    <ArtifactList>
      {artifacts.map((artifact) => (
        <ArtifactListRow key={keyOf(artifact)} subject={subjectFromCompanyArtifact(artifact)} {...openTarget(artifact, artifacts)} />
      ))}
    </ArtifactList>
  );
}

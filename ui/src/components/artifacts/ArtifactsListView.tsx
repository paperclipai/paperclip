import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CompanyArtifact, CompanyArtifactGroup } from "@paperclipai/shared";
import { artifactsApi, type ArtifactKindFilter } from "@/api/artifacts";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { ArtifactList, ArtifactListRow, ArtifactTaskListRow, subjectFromCompanyArtifact } from "@/components/artifacts/v1";
import { queryKeys } from "@/lib/queryKeys";

type OpenTarget = (artifact: CompanyArtifact, siblings: CompanyArtifact[]) => { to?: string; onClick?: () => void };

const GROUP_ARTIFACT_LIMIT = 100;

const keyOf = (artifact: CompanyArtifact) => `${artifact.source}:${artifact.id}`;

function TaskGroup({
  companyId,
  group,
  kind,
  query,
  projectId,
  agentId,
  openTarget,
  preloadedArtifacts,
}: {
  companyId: string;
  group: CompanyArtifactGroup;
  kind: ArtifactKindFilter;
  query: string;
  projectId?: string;
  agentId?: string;
  openTarget: OpenTarget;
  preloadedArtifacts?: CompanyArtifact[];
}) {
  const [expanded, setExpanded] = useState(false);
  const shouldFetch = expanded && preloadedArtifacts === undefined;
  const children = useQuery({
    queryKey: [
      ...queryKeys.artifacts.list(companyId, kind, query, group.groupBy, group.issue.id, projectId, agentId),
      "list-group",
    ],
    queryFn: () =>
      artifactsApi.list(companyId, {
        scope: "library",
        kind,
        q: query || undefined,
        projectId,
        agentId,
        groupBy: group.groupBy,
        groupIssueId: group.issue.id,
        limit: GROUP_ARTIFACT_LIMIT,
      }),
    enabled: shouldFetch,
  });
  const view = useQueryView(children);
  const artifacts = preloadedArtifacts ?? children.data?.artifacts ?? group.previewArtifacts;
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
      {shouldFetch && view.kind === "error" ? (
        <li className="py-2 pl-18 pr-3">
          <QueryErrorState error={children.error} action="load this task's artifacts" onRetry={view.retry} retrying={view.isFetching} />
        </li>
      ) : shouldFetch && children.isFetching && !children.data ? (
        <li className="py-2 pl-18 text-xs text-muted-foreground" role="status">Loading artifacts…</li>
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
  projectId,
  agentId,
  openTarget,
  artifactsByGroupIssueId,
}: {
  companyId: string;
  groups: CompanyArtifactGroup[] | null;
  artifacts: CompanyArtifact[];
  kind: ArtifactKindFilter;
  query: string;
  projectId?: string;
  agentId?: string;
  openTarget: OpenTarget;
  artifactsByGroupIssueId?: ReadonlyMap<string, CompanyArtifact[]>;
}) {
  if (groups) {
    const singles = groups.flatMap((group) => (group.count === 1 && group.previewArtifacts[0] ? [group.previewArtifacts[0]] : []));
    return (
      <ArtifactList>
        {groups.map((group) => {
          const only = group.count === 1 ? group.previewArtifacts[0] : undefined;
          if (only) return <ArtifactListRow key={group.id} subject={subjectFromCompanyArtifact(only)} {...openTarget(only, singles)} />;
          return (
            <TaskGroup
              key={group.id}
              companyId={companyId}
              group={group}
              kind={kind}
              query={query}
              projectId={projectId}
              agentId={agentId}
              openTarget={openTarget}
              preloadedArtifacts={artifactsByGroupIssueId?.get(group.issue.id)}
            />
          );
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

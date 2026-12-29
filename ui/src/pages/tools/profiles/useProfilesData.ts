import { useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { groupCatalogByApp } from "./profile-model";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import {
  companyRoutinesQuery,
  toolApplicationsQuery,
  toolCatalogQuery,
  toolConnectionsQuery,
  toolProfileSummariesQuery,
  toolProfilesQuery,
} from "@/lib/tools-queries";

export function useProfileIndexData(companyId: string) {
  const profiles = useQuery(toolProfileSummariesQuery(companyId));
  const agents = useQuery(companyAgentsQuery(companyId));
  return { profiles, agents };
}

/**
 * Shared data layer for profile detail and the wizard. Assembles the
 * company-wide catalog (there is no aggregate endpoint, so we fan out per
 * connection) and the lookup maps both surfaces need.
 */
export function useProfilesData(companyId: string) {
  const profiles = useQuery(toolProfilesQuery(companyId));
  const applications = useQuery(toolApplicationsQuery(companyId));
  const connections = useQuery(toolConnectionsQuery(companyId));
  const agents = useQuery(companyAgentsQuery(companyId));
  const projects = useQuery(companyProjectsQuery(companyId));
  const routines = useQuery(companyRoutinesQuery(companyId));

  const connectionList = connections.data?.connections ?? [];
  const catalogQueries = useQueries({
    queries: connectionList.map((c) => toolCatalogQuery(c.id)),
  });
  const catalog = useMemo(
    () => catalogQueries.flatMap((q) => q.data?.catalog ?? []),
    [catalogQueries],
  );
  const catalogLoading = connections.isLoading || catalogQueries.some((q) => q.isLoading);

  const maps = useMemo(
    () => ({
      applicationsById: new Map((applications.data?.applications ?? []).map((a) => [a.id, a.name])),
      connectionsById: new Map(connectionList.map((c) => [c.id, c.name])),
      agentsById: new Map((agents.data ?? []).map((a) => [a.id, a.name])),
      projectsById: new Map((projects.data ?? []).map((p) => [p.id, p.name])),
      routinesById: new Map((routines.data ?? []).map((r) => [r.id, r.title])),
    }),
    [applications.data, connectionList, agents.data, projects.data, routines.data],
  );

  const appGroups = useMemo(
    () => groupCatalogByApp(catalog, maps.applicationsById, maps.connectionsById),
    [catalog, maps.applicationsById, maps.connectionsById],
  );

  return {
    profiles,
    applications,
    connections,
    agents,
    projects,
    routines,
    catalog,
    catalogLoading,
    appGroups,
    maps,
  };
}

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useCompany } from "../context/CompanyContext";
import { buildMarkdownMentionOptions } from "../lib/company-members";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";

type MarkdownMentionInputs = Parameters<typeof buildMarkdownMentionOptions>[0];

type StandardMarkdownMentionOptionsArgs = {
  companyId?: string | null;
  enabled?: boolean;
} & Partial<MarkdownMentionInputs>;

export function useStandardMarkdownMentionOptions(args: StandardMarkdownMentionOptionsArgs = {}) {
  const { selectedCompanyId } = useCompany();
  const companyId = args.companyId ?? selectedCompanyId;
  const enabled = (args.enabled ?? true) && Boolean(companyId);

  const agentsQuery = useQuery({
    ...companyAgentsQuery(companyId ?? ""),
    enabled: enabled && args.agents === undefined,
  });
  const projectsQuery = useQuery({
    ...companyProjectsQuery(companyId ?? ""),
    enabled: enabled && args.projects === undefined,
  });
  const usersQuery = useQuery(
    companyUserDirectoryQueryOptions(companyId, {
      enabled: enabled && args.members === undefined,
    }),
  );

  const agents = args.agents ?? agentsQuery.data;
  const projects = args.projects ?? projectsQuery.data;
  const members = args.members ?? usersQuery.data?.users;

  return useMemo(
    () => buildMarkdownMentionOptions({ agents, projects, members }),
    [agents, members, projects],
  );
}

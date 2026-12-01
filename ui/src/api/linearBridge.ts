import type {
  LinearBridgeSyncSummary,
  LinearIssueRef,
  LinearProjectLink,
  LinearProjectOption,
  LinkLinearProjectInput,
} from "@paperclipai/shared";
import { api } from "./client";

const projectBase = (companyId: string, projectId: string) =>
  `/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(projectId)}/linear`;

export const linearBridgeApi = {
  getLink: (companyId: string, projectId: string) =>
    api.get<{ link: LinearProjectLink | null }>(projectBase(companyId, projectId)),
  link: (companyId: string, projectId: string, input: LinkLinearProjectInput) =>
    api.put<{ link: LinearProjectLink }>(projectBase(companyId, projectId), input),
  unlink: (companyId: string, projectId: string) =>
    api.delete<{ link: null }>(projectBase(companyId, projectId)),
  sync: (companyId: string, projectId: string, dryRun = false) =>
    api.post<{ summary: LinearBridgeSyncSummary; link: LinearProjectLink | null }>(
      `${projectBase(companyId, projectId)}/sync`,
      { dryRun },
    ),
  listLinearProjects: (companyId: string) =>
    api.get<LinearProjectOption[]>(`/companies/${encodeURIComponent(companyId)}/linear/projects`),
  issueRef: (companyId: string, issueId: string) =>
    api.get<{ ref: LinearIssueRef | null }>(
      `/companies/${encodeURIComponent(companyId)}/issues/${encodeURIComponent(issueId)}/linear`,
    ),
};

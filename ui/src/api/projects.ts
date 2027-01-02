import type {
  Issue,
  Project,
  ProjectAccessMember,
  ProjectChatTaskPage,
  ProjectChatTimelinePage,
  ProjectContextInput,
  ProjectContextItem,
  ProjectContextUploadResponse,
  ProjectRepositoryOptions,
  ProjectEnvironmentOptions,
  ProjectGitAuthorization,
  ProjectWorkspace,
  WorkspaceOperation,
  WorkspaceRuntimeControlTarget,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";
import { sanitizeWorkspaceRuntimeControlTarget } from "./workspace-runtime-control";

export type FileCleanupStatus = "not_requested" | "succeeded" | "failed";
export interface ProjectContextPage {
  items: ProjectContextItem[];
  hasMore: boolean;
  nextOffset: number | null;
}

function withCompanyScope(path: string, companyId?: string) {
  if (!companyId) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}companyId=${encodeURIComponent(companyId)}`;
}

function projectPath(id: string, companyId?: string, suffix = "") {
  return withCompanyScope(`/projects/${encodeURIComponent(id)}${suffix}`, companyId);
}

export const projectsApi = {
  environmentOptions: (companyId: string, options?: RequestOptions) =>
    options
      ? api.get<ProjectEnvironmentOptions>(`/companies/${companyId}/project-environments`, options)
      : api.get<ProjectEnvironmentOptions>(`/companies/${companyId}/project-environments`),
  gitAuthorizationOptions: (companyId: string) => api.get<ProjectGitAuthorization["options"]>(`/companies/${companyId}/project-git-authorizations`),
  gitAuthorization: (id: string) => api.get<ProjectGitAuthorization>(projectPath(id, undefined, "/git-authorization")),
  setGitAuthorization: (id: string, grantId: string | null) => api.put<ProjectGitAuthorization>(projectPath(id, undefined, "/git-authorization"), { grantId }),
  repositoryOptions: (companyId: string, options?: { refresh?: boolean }) =>
    api.get<ProjectRepositoryOptions>(
      options?.refresh
        ? `/companies/${companyId}/project-repositories?refresh=true`
        : `/companies/${companyId}/project-repositories`,
    ),
  setRepositories: (
    id: string,
    repositoryIds: string[],
    gitAuthorizationGrantId?: string,
    defaultRepositoryId?: string,
    repositoryRefs?: Record<string, string>,
  ) =>
    api.put<Project>(projectPath(id, undefined, "/repositories"), {
      repositoryIds,
      ...(gitAuthorizationGrantId ? { gitAuthorizationGrantId } : {}),
      ...(defaultRepositoryId ? { defaultRepositoryId } : {}),
      ...(repositoryRefs ? { repositoryRefs } : {}),
    }),
  list: (companyId: string, opts: { includeArchived?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (opts.includeArchived) params.set("includeArchived", "true");
    const query = params.toString();
    return api.get<Project[]>("/companies/" + encodeURIComponent(companyId) + "/projects" + (query ? "?" + query : ""));
  },
  get: (id: string, companyId?: string) => api.get<Project>(projectPath(id, companyId)),
  create: (companyId: string, data: Record<string, unknown>) =>
    api.post<Project>(`/companies/${companyId}/projects`, data),
  update: (id: string, data: Record<string, unknown>, companyId?: string) =>
    api.patch<Project>(projectPath(id, companyId), data),
  listAccessMembers: (id: string, companyId?: string) =>
    api.get<ProjectAccessMember[]>(projectPath(id, companyId, "/access-members")),
  addAccessMember: (
    id: string,
    data: { subjectType: "user" | "agent" | "team"; subjectId: string },
    companyId?: string,
  ) => api.post<ProjectAccessMember>(projectPath(id, companyId, "/access-members"), data),
  removeAccessMember: (id: string, memberId: string, companyId?: string) =>
    api.delete<ProjectAccessMember>(
      projectPath(id, companyId, `/access-members/${encodeURIComponent(memberId)}`),
    ),
  listWorkspaces: (projectId: string, companyId?: string) =>
    api.get<ProjectWorkspace[]>(projectPath(projectId, companyId, "/workspaces")),
  createWorkspace: (projectId: string, data: Record<string, unknown>, companyId?: string) =>
    api.post<ProjectWorkspace>(projectPath(projectId, companyId, "/workspaces"), data),
  updateWorkspace: (projectId: string, workspaceId: string, data: Record<string, unknown>, companyId?: string) =>
    api.patch<ProjectWorkspace>(
      projectPath(projectId, companyId, `/workspaces/${encodeURIComponent(workspaceId)}`),
      data,
    ),
  controlWorkspaceRuntimeServices: (
    projectId: string,
    workspaceId: string,
    action: "start" | "stop" | "restart",
    companyId?: string,
    target: WorkspaceRuntimeControlTarget = {},
  ) =>
    api.post<{ workspace: ProjectWorkspace; operation: WorkspaceOperation }>(
      projectPath(projectId, companyId, `/workspaces/${encodeURIComponent(workspaceId)}/runtime-services/${action}`),
      sanitizeWorkspaceRuntimeControlTarget(target),
    ),
  controlWorkspaceCommands: (
    projectId: string,
    workspaceId: string,
    action: "start" | "stop" | "restart" | "run",
    companyId?: string,
    target: WorkspaceRuntimeControlTarget = {},
  ) =>
    api.post<{ workspace: ProjectWorkspace; operation: WorkspaceOperation }>(
      projectPath(projectId, companyId, `/workspaces/${encodeURIComponent(workspaceId)}/runtime-commands/${action}`),
      sanitizeWorkspaceRuntimeControlTarget(target),
    ),
  removeWorkspace: (projectId: string, workspaceId: string, companyId?: string) =>
    api.delete<ProjectWorkspace>(projectPath(projectId, companyId, `/workspaces/${encodeURIComponent(workspaceId)}`)),
  uploadDraftContextFile: async (companyId: string, file: File, relativePath?: string | null) => {
    const buffer = await file.arrayBuffer();
    const safeFile = new File([buffer], file.name, { type: file.type });
    const form = new FormData();
    if (relativePath) form.append("relativePath", relativePath);
    form.append("file", safeFile);
    return api.postForm<ProjectContextUploadResponse>(
      `/companies/${encodeURIComponent(companyId)}/project-context/uploads`,
      form,
    );
  },
  getChat: (projectId: string, agentId: string, options?: RequestOptions) =>
    api.get<Issue | null>(`/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(agentId)}`, options),
  ensureChat: (projectId: string, agentId: string) =>
    api.post<Issue>(`/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(agentId)}`, {}),
  listChatTimeline: (projectId: string, cursor: string | null, options?: RequestOptions) =>
    api.get<ProjectChatTimelinePage>(
      `/projects/${encodeURIComponent(projectId)}/chat-timeline${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      options,
    ),
  postChatMessage: (projectId: string, input: { body: string; clientRequestId: string }) =>
    api.post<{ id: string; body: string; createdAt: string }>(
      `/projects/${encodeURIComponent(projectId)}/chat-messages`, input,
    ),
  listChatTasks: (
    projectId: string,
    params?: { companyId?: string; cursor?: string | null; limit?: number; q?: string },
    options?: RequestOptions,
  ) => {
    const search = new URLSearchParams();
    if (params?.companyId) search.set("companyId", params.companyId);
    if (params?.cursor) search.set("cursor", params.cursor);
    if (params?.limit != null) search.set("limit", String(params.limit));
    if (params?.q) search.set("q", params.q);
    const qs = search.toString();
    const path = `/projects/${encodeURIComponent(projectId)}/chat-tasks${qs ? `?${qs}` : ""}`;
    return options
      ? api.get<ProjectChatTaskPage>(path, options)
      : api.get<ProjectChatTaskPage>(path);
  },
  listContext: (projectId: string, companyId?: string, options?: RequestOptions) =>
    options
      ? api.get<ProjectContextItem[]>(projectPath(projectId, companyId, "/context"), options)
      : api.get<ProjectContextItem[]>(projectPath(projectId, companyId, "/context")),
  listContextPage: (
    projectId: string,
    params?: { limit?: number; offset?: number },
    companyId?: string,
    options?: RequestOptions,
  ) => {
    const search = new URLSearchParams({ view: "paged" });
    if (params?.limit != null) search.set("limit", String(params.limit));
    if (params?.offset != null && params.offset > 0) search.set("offset", String(params.offset));
    if (companyId) search.set("companyId", companyId);
    const path = `/projects/${encodeURIComponent(projectId)}/context?${search.toString()}`;
    return options
      ? api.get<ProjectContextPage>(path, options)
      : api.get<ProjectContextPage>(path);
  },
  uploadProjectContextFile: async (
    projectId: string,
    file: File,
    relativePath?: string | null,
    companyId?: string,
  ) => {
    const buffer = await file.arrayBuffer();
    const safeFile = new File([buffer], file.name, { type: file.type });
    const form = new FormData();
    if (relativePath) form.append("relativePath", relativePath);
    form.append("file", safeFile);
    return api.postForm<ProjectContextItem>(
      projectPath(projectId, companyId, "/context/files"),
      form,
    );
  },
  addContextLinks: (projectId: string, context: ProjectContextInput, companyId?: string) =>
    api.post<ProjectContextItem[]>(projectPath(projectId, companyId, "/context/links"), context),
  removeContextItem: (projectId: string, itemId: string, companyId?: string) =>
    api.delete<{ id: string; removed: boolean }>(
      projectPath(projectId, companyId, `/context/${encodeURIComponent(itemId)}`),
    ),
  removeContextFolder: (projectId: string, folder: string, companyId?: string) => {
    const search = new URLSearchParams({ folder });
    if (companyId) search.set("companyId", companyId);
    return api.delete<{ folder: string; removed: boolean; deletedCount: number }>(
      `/projects/${encodeURIComponent(projectId)}/context/folders?${search.toString()}`,
    );
  },
  remove: (id: string, options: { companyId?: string; deleteFiles?: boolean } = {}) =>
    api.delete<Project & { fileCleanup: FileCleanupStatus }>(
      withCompanyScope(
        `/projects/${encodeURIComponent(id)}${options.deleteFiles ? "?deleteFiles=true" : ""}`,
        options.companyId,
      ),
    ),
};

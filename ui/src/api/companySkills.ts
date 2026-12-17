import type {
  CatalogSkill,
  CatalogSkillFileDetail,
  CatalogSkillKind,
  CompanySkill,
  CompanySkillCategoryCount,
  CompanySkillComment,
  CompanySkillCommentCreateRequest,
  CompanySkillCommentUpdateRequest,
  CompanySkillCreateRequest,
  CompanySkillDetail,
  CompanySkillFileDetail,
  CompanySkillFileDeleteRequest,
  CompanySkillFileDeleteResult,
  CompanySkillForkPrecheckResult,
  CompanySkillForkRequest,
  CompanySkillForkResult,
  CompanySkillImportResult,
  CompanySkillInstallCatalogRequest,
  CompanySkillInstallCatalogResult,
  CompanySkillListQuery,
  CompanySkillListItem,
  CompanySkillProjectBrowseRequest,
  CompanySkillProjectBrowseResult,
  CompanySkillProjectScanRequest,
  CompanySkillProjectScanResult,
  CompanySkillStarResult,
  CompanySkillTestInput,
  CompanySkillTestInputCreateRequest,
  CompanySkillTestInputUpdateRequest,
  CompanySkillTestRun,
  CompanySkillTestRunCreateRequest,
  CompanySkillTestRunDetail,
  CompanySkillTestRunListQuery,
  CompanySkillTestRunTemplate,
  CompanySkillTestRunTemplateCreateRequest,
  CompanySkillTestRunTemplateUpdateRequest,
  CompanySkillUpdateRequest,
  CompanySkillUpdateStatus,
  CompanySkillVersion,
  CompanySkillVersionSummary,
  CompanySkillVersionCreateRequest,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";
import { ApiError } from "./api-error";

const SKILL_FILE_LINK_CODES = ["skill_file_outside_project", "skill_file_is_link"];

export function isSkillFileLinkError(error: unknown): boolean {
  return error instanceof ApiError && SKILL_FILE_LINK_CODES.includes((error.body as { code?: string } | null)?.code ?? "");
}

export interface CatalogListQuery {
  kind?: CatalogSkillKind;
  category?: string;
  q?: string;
}

export const companySkillsApi = {
  list: (companyId: string, query: CompanySkillListQuery = {}, options?: RequestOptions) => {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.sort) params.set("sort", query.sort);
    if (query.scope) params.set("scope", query.scope);
    for (const category of query.categories ?? []) params.append("categories[]", category);
    for (const include of query.include ?? []) params.append("include[]", include);
    const search = params.toString();
    return api.get<CompanySkillListItem[]>(
      `/companies/${encodeURIComponent(companyId)}/skills${search ? `?${search}` : ""}`,
      options,
    );
  },
  categories: (companyId: string, options?: RequestOptions) =>
    api.get<CompanySkillCategoryCount[]>(
      `/companies/${encodeURIComponent(companyId)}/skills/categories`,
      options,
    ),
  detail: (companyId: string, skillId: string, options?: RequestOptions) =>
    api.get<CompanySkillDetail>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}`,
      options,
    ),
  versions: (companyId: string, skillId: string, options?: RequestOptions) =>
    api.get<CompanySkillVersionSummary[]>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/versions`,
      options,
    ),
  version: (companyId: string, skillId: string, versionId: string, options?: RequestOptions) =>
    api.get<CompanySkillVersion>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/versions/${encodeURIComponent(versionId)}`,
      options,
    ),
  createVersion: (companyId: string, skillId: string, payload: CompanySkillVersionCreateRequest = {}) =>
    api.post<CompanySkillVersion>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/versions`,
      payload,
    ),
  // --- Skill Studio test inputs (PAP-12960 P1 API) ---
  testInputs: (companyId: string, skillId: string, options?: RequestOptions) =>
    api.get<CompanySkillTestInput[]>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-inputs`,
      options,
    ),
  createTestInput: (companyId: string, skillId: string, payload: CompanySkillTestInputCreateRequest) =>
    api.post<CompanySkillTestInput>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-inputs`,
      payload,
    ),
  updateTestInput: (
    companyId: string,
    skillId: string,
    inputId: string,
    payload: CompanySkillTestInputUpdateRequest,
  ) =>
    api.patch<CompanySkillTestInput>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-inputs/${encodeURIComponent(inputId)}`,
      payload,
    ),
  deleteTestInput: (companyId: string, skillId: string, inputId: string) =>
    api.delete<CompanySkillTestInput>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-inputs/${encodeURIComponent(inputId)}`,
    ),
  // --- Skill Studio cross-skill run templates ---
  testRunTemplates: (companyId: string, options?: RequestOptions) =>
    api.get<CompanySkillTestRunTemplate[]>(
      `/companies/${encodeURIComponent(companyId)}/skill-test-run-templates`,
      options,
    ),
  createTestRunTemplate: (companyId: string, payload: CompanySkillTestRunTemplateCreateRequest) =>
    api.post<CompanySkillTestRunTemplate>(
      `/companies/${encodeURIComponent(companyId)}/skill-test-run-templates`,
      payload,
    ),
  updateTestRunTemplate: (companyId: string, templateId: string, payload: CompanySkillTestRunTemplateUpdateRequest) =>
    api.patch<CompanySkillTestRunTemplate>(
      `/companies/${encodeURIComponent(companyId)}/skill-test-run-templates/${encodeURIComponent(templateId)}`,
      payload,
    ),
  deleteTestRunTemplate: (companyId: string, templateId: string) =>
    api.delete<CompanySkillTestRunTemplate>(
      `/companies/${encodeURIComponent(companyId)}/skill-test-run-templates/${encodeURIComponent(templateId)}`,
    ),
  // --- Skill Studio test runs ---
  testRuns: (
    companyId: string,
    skillId: string,
    query: CompanySkillTestRunListQuery = {},
    options?: RequestOptions,
  ) => {
    const params = new URLSearchParams();
    if (query.inputId) params.set("inputId", query.inputId);
    const search = params.toString();
    return api.get<CompanySkillTestRun[]>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-runs${search ? `?${search}` : ""}`,
      options,
    );
  },
  testRunDetail: (companyId: string, skillId: string, runId: string, options?: RequestOptions) =>
    api.get<CompanySkillTestRunDetail>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-runs/${encodeURIComponent(runId)}`,
      options,
    ),
  createTestRun: (companyId: string, skillId: string, payload: CompanySkillTestRunCreateRequest) =>
    api.post<CompanySkillTestRun>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-runs`,
      payload,
    ),
  cancelTestRun: (companyId: string, skillId: string, runId: string) =>
    api.post<CompanySkillTestRun>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-runs/${encodeURIComponent(runId)}/cancel`,
      {},
    ),
  deleteTestRun: (companyId: string, skillId: string, runId: string) =>
    api.delete<CompanySkillTestRun>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/test-runs/${encodeURIComponent(runId)}`,
    ),
  star: (companyId: string, skillId: string) =>
    api.post<CompanySkillStarResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/star`,
      {},
    ),
  unstar: (companyId: string, skillId: string) =>
    api.delete<CompanySkillStarResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/star`,
    ),
  fork: (companyId: string, skillId: string, payload: CompanySkillForkRequest = {}) =>
    api.post<CompanySkillForkResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/fork`,
      payload,
    ),
  forkPrecheck: (companyId: string, skillId: string, options?: RequestOptions) =>
    api.get<CompanySkillForkPrecheckResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/fork-precheck`,
      options,
    ),
  comments: (companyId: string, skillId: string, options?: RequestOptions) =>
    api.get<CompanySkillComment[]>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/comments`,
      options,
    ),
  createComment: (companyId: string, skillId: string, payload: CompanySkillCommentCreateRequest) =>
    api.post<CompanySkillComment>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/comments`,
      payload,
    ),
  updateComment: (companyId: string, skillId: string, commentId: string, payload: CompanySkillCommentUpdateRequest) =>
    api.patch<CompanySkillComment>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/comments/${encodeURIComponent(commentId)}`,
      payload,
    ),
  deleteComment: (companyId: string, skillId: string, commentId: string) =>
    api.delete<CompanySkillComment>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/comments/${encodeURIComponent(commentId)}`,
    ),
  updateStatus: (companyId: string, skillId: string, options?: RequestOptions) =>
    api.get<CompanySkillUpdateStatus>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/update-status`,
      options,
    ),
  file: (companyId: string, skillId: string, relativePath: string, options?: RequestOptions) =>
    api.get<CompanySkillFileDetail>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/files?path=${encodeURIComponent(relativePath)}`,
      options,
    ),
  updateFile: (companyId: string, skillId: string, path: string, content: string, format: Pick<CompanySkillFileDetail, "encoding" | "executable"> & { expectedVersionId?: string | null } = {}) =>
    api.patch<CompanySkillFileDetail>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/files`,
      { path, content, ...format },
    ),
  deleteFile: (companyId: string, skillId: string, payload: CompanySkillFileDeleteRequest) =>
    api.deleteWithBody<CompanySkillFileDeleteResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/files`,
      payload,
    ),
  create: (companyId: string, payload: CompanySkillCreateRequest) =>
    api.post<CompanySkill>(
      `/companies/${encodeURIComponent(companyId)}/skills`,
      payload,
    ),
  update: (companyId: string, skillId: string, payload: CompanySkillUpdateRequest) =>
    api.patch<CompanySkill>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}`,
      payload,
    ),
  importFromSource: (companyId: string, source: string) =>
    api.post<CompanySkillImportResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/import`,
      { source },
    ),
  browseProject: (companyId: string, payload: CompanySkillProjectBrowseRequest) =>
    api.post<CompanySkillProjectBrowseResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/browse-project`,
      payload,
    ),
  scanProjects: (companyId: string, payload: CompanySkillProjectScanRequest = {}) =>
    api.post<CompanySkillProjectScanResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/scan-projects`,
      payload,
    ),
  installUpdate: (companyId: string, skillId: string) =>
    api.post<CompanySkill>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}/install-update`,
      {},
    ),
  delete: (companyId: string, skillId: string) =>
    api.delete<CompanySkill>(
      `/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillId)}`,
    ),
  catalogList: (query: CatalogListQuery = {}, options?: RequestOptions) => {
    const params = new URLSearchParams();
    if (query.kind) params.set("kind", query.kind);
    if (query.category) params.set("category", query.category);
    if (query.q) params.set("q", query.q);
    const search = params.toString();
    return api.get<CatalogSkill[]>(`/skills/catalog${search ? `?${search}` : ""}`, options);
  },
  catalogDetail: (catalogRef: string, options?: RequestOptions) =>
    api.get<CatalogSkill>(`/skills/catalog/${encodeURIComponent(catalogRef)}`, options),
  catalogFile: (catalogRef: string, relativePath: string = "SKILL.md", options?: RequestOptions) =>
    api.get<CatalogSkillFileDetail>(
      `/skills/catalog/${encodeURIComponent(catalogRef)}/files?path=${encodeURIComponent(relativePath)}`,
      options,
    ),
  installCatalog: (companyId: string, payload: CompanySkillInstallCatalogRequest) =>
    api.post<CompanySkillInstallCatalogResult>(
      `/companies/${encodeURIComponent(companyId)}/skills/install-catalog`,
      payload,
    ),
};

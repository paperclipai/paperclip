import type {
  InstallRoutineTemplateInput,
  InstallRoutineTemplateResult,
  RoutineTemplateDetail,
  RoutineTemplateSummary,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export interface ListRoutineTemplatesParams {
  q?: string;
  category?: string;
  connection?: string;
  role?: string;
  creator?: string;
}

export const routineTemplatesApi = {
  list: (
    companyId: string,
    params?: ListRoutineTemplatesParams,
    options?: RequestOptions,
  ) => {
    const search = new URLSearchParams();
    if (params?.q?.trim()) search.set("q", params.q.trim());
    if (params?.category?.trim()) search.set("category", params.category.trim());
    if (params?.connection?.trim()) search.set("connection", params.connection.trim());
    if (params?.role?.trim()) search.set("role", params.role.trim());
    if (params?.creator?.trim()) search.set("creator", params.creator.trim());
    const qs = search.toString();
    const path = `/companies/${companyId}/routine-templates${qs ? `?${qs}` : ""}`;
    return options
      ? api.get<RoutineTemplateSummary[]>(path, options)
      : api.get<RoutineTemplateSummary[]>(path);
  },
  get: (companyId: string, ref: string, options?: RequestOptions) => {
    const path = `/companies/${companyId}/routine-templates/${encodeURIComponent(ref)}`;
    return options
      ? api.get<RoutineTemplateDetail>(path, options)
      : api.get<RoutineTemplateDetail>(path);
  },
  install: (
    companyId: string,
    ref: string,
    body: InstallRoutineTemplateInput,
  ) =>
    api.post<InstallRoutineTemplateResult>(
      `/companies/${companyId}/routine-templates/${encodeURIComponent(ref)}/install`,
      body,
    ),
};

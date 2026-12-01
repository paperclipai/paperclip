import type { CompanyDefaultModel, CompanyDefaultModelsView, UpdateCompanyDefaultModel } from "@paperclipai/shared";
import { api } from "./client";

export const defaultModelsApi = {
  get: (companyId: string) => api.get<CompanyDefaultModelsView>(`/companies/${companyId}/default-models`),
  update: (companyId: string, value: UpdateCompanyDefaultModel) =>
    api.put<CompanyDefaultModel>(`/companies/${companyId}/default-models`, value),
};

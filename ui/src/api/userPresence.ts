import { api } from "./client";

export const userPresenceApi = {
  report: (companyId: string) => api.post<void>(`/companies/${companyId}/presence`, {}),
};

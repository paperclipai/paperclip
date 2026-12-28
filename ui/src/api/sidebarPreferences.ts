import type {
  SidebarOrderPreference,
  SidebarPinnedNavigationPreference,
  UpsertSidebarOrderPreference,
  UpsertSidebarPinnedNavigation,
} from "@paperclipai/shared";
import { api } from "./client";

export const sidebarPreferencesApi = {
  getCompanyOrder: () => api.get<SidebarOrderPreference>("/sidebar-preferences/me"),
  updateCompanyOrder: (data: UpsertSidebarOrderPreference) =>
    api.put<SidebarOrderPreference>("/sidebar-preferences/me", data),
  getProjectOrder: (companyId: string) =>
    api.get<SidebarOrderPreference>(`/companies/${companyId}/sidebar-preferences/me`),
  updateProjectOrder: (companyId: string, data: UpsertSidebarOrderPreference) =>
    api.put<SidebarOrderPreference>(`/companies/${companyId}/sidebar-preferences/me`, data),
  getPinnedNavigation: (companyId: string) =>
    api.get<SidebarPinnedNavigationPreference>(`/companies/${companyId}/sidebar-preferences/me/pins`),
  updatePinnedNavigation: (companyId: string, data: UpsertSidebarPinnedNavigation) =>
    api.put<SidebarPinnedNavigationPreference>(`/companies/${companyId}/sidebar-preferences/me/pins`, data),
};

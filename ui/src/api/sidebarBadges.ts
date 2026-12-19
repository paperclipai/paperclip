import type { SidebarBadges } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { api } from "./client";

export interface GetSidebarBadgesOptions {
  scope?: "all" | "joins";
}

export function sidebarBadgesJoinsQueryKey(companyId: string) {
  return [...queryKeys.sidebarBadges(companyId), "joins"] as const;
}

export const sidebarBadgesApi = {
  get: (companyId: string, options?: GetSidebarBadgesOptions) => {
    const query =
      options?.scope && options.scope !== "all"
        ? `?scope=${encodeURIComponent(options.scope)}`
        : "";
    return api.get<SidebarBadges>(`/companies/${companyId}/sidebar-badges${query}`);
  },
};

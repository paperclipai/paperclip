import { useCallback } from "react";
import { useSidebar } from "@/context/SidebarContext";
import { useActiveCompanyPrefix, useLocation, useNavigate } from "@/lib/router";

export function useNewSession() {
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const companyPrefix = useActiveCompanyPrefix();
  const homePath = companyPrefix ? `/${companyPrefix}/home` : "/home";
  const { isMobile, setSidebarOpen } = useSidebar();
  return useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    navigate(homePath, {
      replace: pathname.toLowerCase() === homePath.toLowerCase() && !search && !hash,
      state: { focusHomeComposer: true },
    });
  }, [hash, homePath, isMobile, navigate, pathname, search, setSidebarOpen]);
}

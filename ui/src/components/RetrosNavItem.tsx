import { useQuery } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { retrosApi, retroKeys } from "../api/retros";
import { useCompany } from "../context/CompanyContext";
import { SidebarNavItem } from "./SidebarNavItem";

export function useRetroPendingCount() {
  const { selectedCompanyId } = useCompany();
  const companyId = selectedCompanyId ?? "";
  const { data } = useQuery({
    queryKey: retroKeys.pending(companyId),
    queryFn: () => retrosApi.pending(companyId),
    enabled: Boolean(companyId),
    retry: false,
  });

  return data?.pending ?? 0;
}

export function RetrosNavItem() {
  const pending = useRetroPendingCount();
  return <SidebarNavItem to="/retros" label="Retros" icon={RotateCcw} textBadge={pending ? `${pending} to review` : undefined} />;
}

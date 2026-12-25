import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { CompanyHomeRedirect } from "@/components/CompanyHomeRedirect";
import { Outlet } from "@/lib/router";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";

export function RecordsExperimentalGate({ children }: { children?: ReactNode }) {
  const { data: experimentalSettings, isFetched } = useQuery(
    experimentalSettingsQueryOptions,
  );

  if (!isFetched) return null;
  if (experimentalSettings?.enableRecords !== true) {
    return <CompanyHomeRedirect />;
  }
  return children !== undefined ? <>{children}</> : <Outlet />;
}

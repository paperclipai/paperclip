import { useEffect } from "react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { SettingsPage, SettingsPageHeader } from "@/components/settings/SettingsGroup";
import { ConnectedFinanceSources } from "@/components/ConnectedFinanceSources";

/** Settings > Finance: connect banks (SimpleFIN), Mercury and CreditWise. Read-only. */
export function FinanceSettings() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId } = useCompany();

  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Finance" },
    ]);
  }, [setBreadcrumbs]);

  return (
    <SettingsPage className="min-w-0">
      <SettingsPageHeader
        title="Finance"
        description="Connect your bank accounts, read-only. Paste a SimpleFIN Setup Token to bring in your banks, or link Mercury."
      />
      {selectedCompanyId ? <ConnectedFinanceSources companyId={selectedCompanyId} /> : null}
    </SettingsPage>
  );
}

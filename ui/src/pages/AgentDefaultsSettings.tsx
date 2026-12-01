import { useEffect } from "react";
import { SlidersHorizontal } from "lucide-react";
import { DefaultModelsSettings } from "@/components/default-models/DefaultModelsSettings";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { Link } from "@/lib/router";
import { AGENT_DEFAULTS_SETTINGS_PATH, AI_ACCOUNTS_SETTINGS_PATH } from "@/pages/ai-accounts-href";

export { AGENT_DEFAULTS_SETTINGS_PATH };

/** Settings → Agents → Agent defaults: the connection and model every new agent starts on. */
export function AgentDefaultsSettings() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "Agent defaults" },
    ]);
  }, [setBreadcrumbs, selectedCompany?.name]);
  if (!selectedCompanyId) {
    return <p className="text-sm text-muted-foreground">No organization selected. Select an organization from the switcher above.</p>;
  }
  return (
    <div className="max-w-3xl space-y-8">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <SlidersHorizontal className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Agent defaults</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          The connection and model new agents start on, company-wide. Agents can still override them in Configuration.
          Accounts are managed in <Link to={AI_ACCOUNTS_SETTINGS_PATH} className="underline">AI accounts</Link>.
        </p>
      </div>
      <DefaultModelsSettings key={selectedCompanyId} companyId={selectedCompanyId} />
    </div>
  );
}

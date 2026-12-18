import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link2 } from "lucide-react";
import { hidesCompanySection } from "@paperclipai/shared";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { fastResponsesApi } from "../api/fast-responses";
import { decisionModelsApi } from "../api/decision-models";
import { isQueryViewSettled, useQueryView } from "../components/QueryView";
import { DecisionModelSettingsSection } from "../components/decision-models/DecisionModelSettings";
import { FastResponseSettingsSection } from "../components/fast-responses/FastResponseSettings";
import { useCloudInstance } from "../hooks/useCloudInstance";
import { useFastResponsesEnabled } from "../hooks/useFastResponsesEnabled";
import { useHiddenSettings } from "../hooks/useHiddenSettings";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { PromptInjectionPreventionSettingsSection } from "../components/prompt-injection-prevention/PromptInjectionPreventionSettings";

export function CompanyConnections() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const cloudInstance = useCloudInstance();
  const { hidden: hiddenSettings } = useHiddenSettings();
  const fastResponsesHidden =
    cloudInstance?.managed === true ||
    hidesCompanySection(hiddenSettings, "company.connections.fastResponses");
  const { enabled } = useFastResponsesEnabled();
  const [trialFastResponseCompanyId, setTrialFastResponseCompanyId] = useState<string | null>(null);
  const fastResponseQuery = useQuery({
    queryKey: ["fast-response", selectedCompanyId],
    queryFn: () => fastResponsesApi.settings(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId) && !enabled && !fastResponsesHidden,
  });
  const decisionModelQuery = useQuery({
    queryKey: ["decision-model", selectedCompanyId],
    queryFn: () => decisionModelsApi.settings(selectedCompanyId!),
    enabled: false,
  });
  const decisionModelView = useQueryView(decisionModelQuery);
  usePageContentReady(!selectedCompanyId || isQueryViewSettled(decisionModelView.kind), null, {
    enabled: Boolean(selectedCompanyId),
  });
  useEffect(() => {
    if (
      !fastResponsesHidden &&
      selectedCompanyId &&
      fastResponseQuery.data?.managedByCloud !== true &&
      fastResponseQuery.data?.canManage !== false &&
      fastResponseQuery.data?.settings?.usingCloudTrialDefault === true
    ) {
      setTrialFastResponseCompanyId(selectedCompanyId);
    }
  }, [
    fastResponsesHidden,
    selectedCompanyId,
    fastResponseQuery.data?.managedByCloud,
    fastResponseQuery.data?.canManage,
    fastResponseQuery.data?.settings?.usingCloudTrialDefault,
  ]);
  const showFastResponseSettings =
    !fastResponsesHidden &&
    fastResponseQuery.data?.managedByCloud !== true &&
    (enabled ||
      (fastResponseQuery.data?.canManage !== false &&
        fastResponseQuery.data?.settings?.usingCloudTrialDefault === true) ||
      (Boolean(selectedCompanyId) && trialFastResponseCompanyId === selectedCompanyId));

  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "Connections" },
    ]);
  }, [setBreadcrumbs, selectedCompany?.name]);

  if (!selectedCompanyId) {
    return (
      <div className="text-sm text-muted-foreground">
        No organization selected. Select an organization from the switcher above.
      </div>
    );
  }

  return (
    <div className="max-w-6xl space-y-8">
      <div className="flex items-center gap-2">
        <Link2 className="h-5 w-5 text-muted-foreground" />
        <h1 className="text-lg font-semibold">Connections</h1>
      </div>
      <DecisionModelSettingsSection key={selectedCompanyId} companyId={selectedCompanyId} />
      <div className="max-w-2xl border-t border-border pt-8">
        <PromptInjectionPreventionSettingsSection key={`injection-${selectedCompanyId}`} companyId={selectedCompanyId} />
      </div>
      {showFastResponseSettings && <div className="max-w-2xl border-t border-border pt-8">
        <FastResponseSettingsSection key={`fast-${selectedCompanyId}`} companyId={selectedCompanyId} />
      </div>}
    </div>
  );
}

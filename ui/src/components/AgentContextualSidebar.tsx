import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@/lib/router";
import {
  Activity,
  FileCode2,
  Fingerprint,
  Gauge,
  History,
  KeyRound,
  Library,
  MessageSquare,
  PlayCircle,
  ReceiptText,
  Settings2,
  ShieldCheck,
  Sparkles,
  Wrench,
} from "lucide-react";
import { useAgentEnvironmentSlots } from "@/plugins/useAgentEnvironmentSlots";
import { usePluginSlots } from "@/plugins/slots";
import { useCompany } from "@/context/CompanyContext";
import { AGENT_DETAIL_STALE_TIME_MS, agentDetailQueryKey, fetchAgentDetailWithAliases } from "@/lib/agent-detail-query";
import { ContextualSidebarFrame } from "./ContextualSidebarFrame";
import { MobileContextualNav, type MobileContextualNavGroup } from "./MobileContextualNav";
import { SidebarNavItem } from "./SidebarNavItem";
import { contextualSidebarStyles } from "./contextual-sidebar-styles";
import {
  AGENT_DETAIL_NAVIGATION,
  agentDetailHref,
  type AgentLocalDetailView,
} from "@/pages/agent-detail-navigation";

const localIcons = {
  overview: Sparkles,
  instructions: Fingerprint,
  skills: Library,
  runtime: Settings2,
  secrets: KeyRound,
  tools: Wrench,
  channels: MessageSquare,
  permissions: ShieldCheck,
  "api-keys": KeyRound,
  revisions: History,
  advanced: FileCode2,
  activity: Activity,
  runs: PlayCircle,
  costs: ReceiptText,
  budgets: Gauge,
} satisfies Record<AgentLocalDetailView, typeof Sparkles>;

interface AgentContextualNavigationProps {
  agentRef: string;
  agentId?: string;
  agentName?: string;
  labels?: Partial<Record<AgentLocalDetailView, string>>;
}

function useAgentContextualNavigation({
  agentRef,
  agentId,
  agentName,
  labels,
}: AgentContextualNavigationProps) {
  const queryClient = useQueryClient();
  const { companyPrefix } = useParams<{ companyPrefix?: string }>();
  const { companies, selectedCompanyId } = useCompany();
  const routeCompanyId = useMemo(() => {
    if (!companyPrefix || !Array.isArray(companies)) return null;
    const requestedPrefix = companyPrefix.toUpperCase();
    return companies.find((company) => company.issuePrefix.toUpperCase() === requestedPrefix)?.id ?? null;
  }, [companies, companyPrefix]);
  const lookupCompanyId = routeCompanyId ?? selectedCompanyId ?? undefined;
  const shouldResolveAgent = !agentId || !agentName;
  const { data: resolvedAgent } = useQuery({
    queryKey: agentDetailQueryKey(agentRef, lookupCompanyId),
    queryFn: () => fetchAgentDetailWithAliases(queryClient, agentRef, lookupCompanyId),
    enabled: shouldResolveAgent && Boolean(agentRef && lookupCompanyId),
    staleTime: AGENT_DETAIL_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const resolvedId = agentId ?? resolvedAgent?.id;
  const resolvedCompanyId = resolvedAgent?.companyId ?? lookupCompanyId;
  const { slots: declaredTabs } = usePluginSlots({
    slotTypes: ["detailTab"],
    entityType: "agent",
    companyId: resolvedCompanyId,
    enabled: Boolean(resolvedId),
  });
  const { slots: pluginTabs } = useAgentEnvironmentSlots(
    declaredTabs,
    resolvedId,
    resolvedCompanyId,
  );
  const resolvedName = agentName ?? resolvedAgent?.name ?? "Agent";

  const groups = useMemo<MobileContextualNavGroup[]>(() => {
    const result: MobileContextualNavGroup[] = [];
    for (const section of AGENT_DETAIL_NAVIGATION) {
      if (section.label === "Audit" && pluginTabs.length > 0) {
        result.push({
          key: "Apps",
          items: pluginTabs.map((slot) => ({
            key: `plugin:${slot.pluginKey}:${slot.id}`,
            to: `/agents/${encodeURIComponent(agentRef)}/${encodeURIComponent(`plugin:${slot.pluginKey}:${slot.id}`)}`,
            label: slot.displayName,
            icon: Wrench,
          })),
        });
      }
      result.push({
        key: section.label,
        items: section.items.map((item) => ({
          key: item.value,
          to: agentDetailHref(agentRef, item.value),
          label: labels?.[item.value] ?? item.label,
          icon: localIcons[item.value],
        })),
      });
    }
    return result;
  }, [agentRef, labels, pluginTabs]);

  return { resolvedName, groups };
}

export function AgentContextualSidebar(props: AgentContextualNavigationProps) {
  const { resolvedName, groups } = useAgentContextualNavigation(props);

  return (
    <ContextualSidebarFrame
      surface="agent"
      title={resolvedName}
      fallbackTo="/agents/all"
      showHeader={false}
      className="border-r border-border bg-background"
    >
      <nav
        aria-label={`${resolvedName} navigation`}
        data-slot="contextual-sidebar-nav"
        className={contextualSidebarStyles.nav}
      >
        {groups.map((section) => (
          <div key={section.key} data-slot="contextual-sidebar-section" className={contextualSidebarStyles.section}>
            <p data-slot="contextual-sidebar-section-label" className={contextualSidebarStyles.sectionLabel}>
              {section.key}
            </p>
            <div data-slot="contextual-sidebar-group" className={contextualSidebarStyles.group}>
              {section.items.map((item) => (
                <SidebarNavItem
                  key={item.key}
                  to={item.to}
                  label={item.label}
                  icon={item.icon ?? Wrench}
                />
              ))}
            </div>
          </div>
        ))}
      </nav>
    </ContextualSidebarFrame>
  );
}

export function AgentContextualMobileNav(props: AgentContextualNavigationProps) {
  const { resolvedName, groups } = useAgentContextualNavigation(props);

  return (
    <MobileContextualNav
      surface="agent"
      ariaLabel={`${resolvedName} navigation`}
      groups={groups}
    />
  );
}

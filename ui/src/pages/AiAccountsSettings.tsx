import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, ChevronRight, KeyRound, Monitor, Plus, RefreshCw } from "lucide-react";
import {
  aiConnectionCatalogSlug,
  CURRENT_AGENT_MODELS,
  aiProviderSetupPreset,
  type AiManagedConnectionSummary,
} from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";
import { costsApi } from "@/api/costs";
import { defaultModelsApi } from "@/api/default-models";
import { describeError } from "@/api/errors";
import { AiProviderSetup } from "@/components/ai-connections/AiProviderSetup";
import { AI_PROVIDERS } from "@/components/ai-connections/model";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { SettingsGroup, SettingsPage, SettingsPageHeader, SettingsRow } from "@/components/settings/SettingsGroup";
import { Button } from "@/components/ui/button";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { Link, useParams, useSearchParams } from "@/lib/router";
import { AiConnectionUsagePanel } from "@/components/ai-connections/AiConnectionUsagePanel";
import { AGENT_DEFAULTS_SETTINGS_PATH } from "@/pages/ai-accounts-href";
import { queryKeys } from "@/lib/queryKeys";
import { currentWeekRange, describeWeekUsage, summarizeUsageByProvider } from "@/lib/settings-usage";
import { cn } from "@/lib/utils";
import { AppLogo } from "@/pages/apps/AppLogo";

type SetupProps = Pick<Parameters<typeof AiProviderSetup>[0], "initialProvider" | "initialProtocol" | "initialMethod" | "providerLabel">;
type Choice = { id: string; title: string; subtitle: string; icon: ReactNode; setup: SetupProps };

const tile = (icon: ReactNode) => <span className="flex size-8 items-center justify-center rounded-md bg-muted text-muted-foreground">{icon}</span>;

/** Craft-style first-run picker: one row per way to connect, each starting the existing flow. */
export const AI_ACCOUNT_CHOICES: Choice[] = [
  { id: "claude", title: "Claude Pro / Max", subtitle: "Sign in with your Claude subscription",
    icon: <AppLogo name="Claude" brandKey="anthropic" size={32} />, setup: { initialProvider: "anthropic", initialMethod: "subscription" } },
  { id: "chatgpt", title: "ChatGPT", subtitle: "Sign in with your ChatGPT Plus or Pro subscription",
    icon: <AppLogo name="OpenAI" brandKey="openai" size={32} />, setup: { initialProvider: "openai", initialMethod: "subscription" } },
  { id: "openrouter", title: "OpenRouter", subtitle: "One API key for models from many providers",
    icon: <AppLogo name="OpenRouter" brandKey="openrouter" size={32} />, setup: { initialProvider: "openrouter" } },
  { id: "other", title: "Other provider", subtitle: "API key for Anthropic, OpenAI, Google, xAI and more",
    icon: tile(<KeyRound className="size-4" />), setup: { initialMethod: "api_key" } },
  { id: "local", title: "Local model", subtitle: "A model server on your machine, such as Ollama or LM Studio",
    icon: tile(<Monitor className="size-4" />), setup: { initialProvider: "local" } },
];

/** Maps a Plugins catalog slug (`?connect=`) to the setup it used to open. */
export function setupForConnectSlug(slug: string): SetupProps | null {
  const choice = AI_ACCOUNT_CHOICES.find((candidate) => candidate.id === slug);
  if (choice) return choice.setup;
  if (slug === "anthropic") return { initialProvider: "anthropic" };
  if (slug === "openai") return { initialProvider: "openai" };
  if (slug === "xai") return { initialProvider: "xai" };
  if (slug === "github-copilot" || slug === "github") return { initialProvider: "github" };
  const preset = aiProviderSetupPreset(slug);
  return preset ? { initialProvider: preset.provider, initialProtocol: preset.protocol, providerLabel: preset.label } : null;
}

/** Settings → Agents: one page per provider, each listing its signed-in accounts. */
export type AiProviderPage = { slug: string; title: string; subtitle: string; icon: ReactNode; setup: SetupProps; matches: (account: AiManagedConnectionSummary) => boolean };
const isOther = (account: AiManagedConnectionSummary) => !AI_PROVIDER_PAGE_DETAILS.slice(0, 3).some((page) => page.matches(account));
export const AI_PROVIDER_PAGE_DETAILS: AiProviderPage[] = [
  { slug: "claude", title: "Claude", subtitle: "Claude Pro / Max subscription or an Anthropic API key. Runs Claude Code.",
    icon: <AppLogo name="Claude" brandKey="anthropic" size={24} />, setup: { initialProvider: "anthropic" },
    matches: (account) => account.provider === "anthropic" && !account.routing },
  { slug: "openai", title: "OpenAI", subtitle: "ChatGPT subscription or an OpenAI API key. Runs Codex.",
    icon: <AppLogo name="OpenAI" brandKey="openai" size={24} />, setup: { initialProvider: "openai" },
    matches: (account) => account.provider === "openai" && !account.routing },
  { slug: "openrouter", title: "OpenRouter", subtitle: "One API key for models from many providers.",
    icon: <AppLogo name="OpenRouter" brandKey="openrouter" size={24} />, setup: { initialProvider: "openrouter" },
    matches: (account) => account.provider === "openrouter" || account.routing?.kind === "openrouter" },
  { slug: "other", title: "Other providers", subtitle: "Google, xAI, GitHub Copilot, Bedrock, gateways and local models.",
    icon: tile(<KeyRound className="size-4" />), setup: {}, matches: (account) => isOther(account) },
];

const STATUS: Record<AiManagedConnectionSummary["status"], { label: string; tone: string }> = {
  connected: { label: "Connected", tone: "text-(--status-task-done)" },
  needs_attention: { label: "Needs attention", tone: "text-amber-600 dark:text-amber-400" },
  expired: { label: "Signed out", tone: "text-destructive" },
  revoked: { label: "Revoked", tone: "text-destructive" },
};

const ROUTING_LABEL: Record<string, string> = { openrouter: "OpenRouter", bedrock: "Amazon Bedrock", gateway: "Custom gateway", local: "Local endpoint" };

function providerLine(account: AiManagedConnectionSummary) {
  const provider = account.routing ? ROUTING_LABEL[account.routing.kind] ?? AI_PROVIDERS[account.provider].name : AI_PROVIDERS[account.provider].name;
  return `${provider} · ${account.method === "subscription" ? "Subscription" : "API key"}`;
}

type Flow = { kind: "connect"; title: string; setup: SetupProps } | { kind: "reconnect"; account: AiManagedConnectionSummary };

export function AiAccountsSettings() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "AI accounts" },
    ]);
  }, [setBreadcrumbs, selectedCompany?.name]);
  if (!selectedCompanyId) return <p className="text-sm text-muted-foreground">No organization selected. Select an organization from the switcher above.</p>;
  return <AiAccountsPanel key={selectedCompanyId} companyId={selectedCompanyId} />;
}

export function AiAccountsPanel({ companyId }: { companyId: string }) {
  const client = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const accounts = useQuery({ queryKey: ["ai-connections", companyId], queryFn: () => aiConnectionsApi.list(companyId) });
  const accountsView = useQueryView(accounts);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const connectParam = searchParams.get("connect");
  const reconnectParam = searchParams.get("reconnect");

  // Deep links from Plugins and from a blocked task's reconnect card.
  useEffect(() => {
    if (connectParam) {
      const setup = setupForConnectSlug(connectParam);
      const choice = AI_ACCOUNT_CHOICES.find((candidate) => candidate.id === connectParam);
      if (setup) setFlow({ kind: "connect", title: choice?.title ?? "Connect an AI account", setup });
    } else if (reconnectParam) {
      const account = accounts.data?.connections.find((candidate) => candidate.id === reconnectParam);
      if (account) setFlow({ kind: "reconnect", account });
    }
  }, [connectParam, reconnectParam, accounts.data]);

  const clearDeepLink = () => {
    if (!connectParam && !reconnectParam) return;
    const next = new URLSearchParams(searchParams);
    next.delete("connect");
    next.delete("reconnect");
    setSearchParams(next, { replace: true });
  };
  const closeFlow = () => { setFlow(null); clearDeepLink(); };
  const finish = (message: string) => {
    void client.invalidateQueries({ queryKey: ["ai-connections", companyId] });
    setNotice(message);
    closeFlow();
  };

  const setDefault = useMutation({
    mutationFn: (account: AiManagedConnectionSummary) => aiConnectionsApi.setDefault(companyId, account.grantId),
    onSuccess: () => client.invalidateQueries({ queryKey: ["ai-connections", companyId] }),
  });

  const list = accounts.data?.connections ?? [];
  const currentUserId = accounts.data?.currentUserId;
  const canManage = accounts.data?.canManageConnections ?? false;
  const canReconnect = (account: AiManagedConnectionSummary) =>
    account.ownership === "personal" ? account.ownerUserId === currentUserId : canManage;

  return (
    <div className="max-w-3xl space-y-8">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <Bot className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">AI accounts</h1>
        </div>
        <p className="text-sm text-muted-foreground">The model accounts your agents run on. New accounts are shared with every agent unless you change it.</p>
      </div>

      {notice && !flow ? <p role="status" className="text-sm text-muted-foreground">{notice}</p> : null}

      <p className="text-sm text-muted-foreground">
        Pick which account and model new agents start on in{" "}
        <Link to={AGENT_DEFAULTS_SETTINGS_PATH} className="underline">Agent defaults</Link>.
      </p>

      {flow ? (
        <section aria-label={flow.kind === "reconnect" ? `Reconnect ${flow.account.name}` : flow.title} className="rounded-lg border border-border p-5">
          {flow.kind === "reconnect" ? (
            <AiProviderSetup
              key={`reconnect:${flow.account.id}`}
              companyId={companyId}
              reconnect={flow.account}
              onCancel={closeFlow}
              onComplete={() => finish(`${flow.account.name} is reconnected.`)}
            />
          ) : (
            <AiProviderSetup
              key={`connect:${flow.title}`}
              companyId={companyId}
              {...flow.setup}
              onCancel={closeFlow}
              onComplete={() => finish("Account connected and shared with every agent.")}
            />
          )}
        </section>
      ) : (
        <section aria-labelledby="ai-accounts-connect" className="space-y-3">
          <h2 id="ai-accounts-connect" className="text-sm font-medium">How would you like to connect?</h2>
          <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {AI_ACCOUNT_CHOICES.map((choice) => (
              <button
                key={choice.id}
                type="button"
                className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                onClick={() => { setNotice(null); setFlow({ kind: "connect", title: choice.title, setup: choice.setup }); }}
              >
                <span aria-hidden="true" className="shrink-0">{choice.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">{choice.title}</span>
                  <span className="block text-xs text-muted-foreground">{choice.subtitle}</span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            ))}
          </div>
        </section>
      )}

      <section aria-labelledby="ai-accounts-connected" className="space-y-3">
        <h2 id="ai-accounts-connected" className="text-sm font-medium">Connected accounts</h2>
        {accounts.isPending || accountsView.kind === "reconnecting" ? (
          <p role="status" className="text-sm text-muted-foreground">Loading accounts…</p>
        ) : accountsView.kind === "error" ? (
          <QueryErrorState size="inline" error={accounts.error} action="load AI accounts" onRetry={accountsView.retry} retrying={accountsView.isFetching} />
        ) : list.length === 0 ? (
          <p className="text-sm text-muted-foreground">No AI accounts yet. Pick a way to connect above.</p>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {list.map((account) => {
              const status = STATUS[account.status];
              return (
                <li key={`${account.id}:${account.grantId}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
                  <AppLogo name={account.name} brandKey={aiConnectionCatalogSlug(account.provider, account.routing)} size={24} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2">
                      <span className={cn("truncate text-sm font-medium text-foreground", ANALYTICS_MASK_CLASS)}>{account.name}</span>
                      {account.isDefault ? <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">Default</span> : null}
                    </div>
                    <p className={cn("truncate text-xs text-muted-foreground", ANALYTICS_MASK_CLASS)}>
                      {providerLine(account)} · {account.ownership === "shared" ? "Shared with all agents" : `Personal${account.ownerName ? ` · ${account.ownerName}` : ""}`}
                    </p>
                  </div>
                  <span className={cn("text-xs", status.tone)}>{status.label}</span>
                  <div className="flex items-center gap-1">
                    {!account.isDefault && account.canSetDefault && account.status === "connected" ? (
                      <Button variant="ghost" size="sm" disabled={setDefault.isPending} onClick={() => setDefault.mutate(account)}>Make default</Button>
                    ) : null}
                    {canReconnect(account) ? (
                      <Button variant={account.status === "connected" ? "ghost" : "outline"} size="sm" onClick={() => { setNotice(null); setFlow({ kind: "reconnect", account }); }}>
                        <RefreshCw className="size-3.5" aria-hidden="true" />Reconnect
                      </Button>
                    ) : null}
                    <Button variant="ghost" size="sm" asChild>
                      <Link to={`/apps/${account.id}/permissions`}>Manage</Link>
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {setDefault.error ? <p role="alert" className="text-sm text-destructive">{describeError(setDefault.error).body}</p> : null}
      </section>
    </div>
  );
}

/** Settings → Agents → one provider (Craft/Titan-style account page). */
export function AiProviderSettings() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { providerSlug } = useParams<{ providerSlug?: string }>();
  const page = AI_PROVIDER_PAGE_DETAILS.find((candidate) => candidate.slug === providerSlug);
  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: page?.title ?? "Agents" },
    ]);
  }, [setBreadcrumbs, selectedCompany?.name, page?.title]);
  if (!selectedCompanyId) return <p className="text-sm text-muted-foreground">No organization selected. Select an organization from the switcher above.</p>;
  if (!page) return <p role="alert" className="text-sm text-muted-foreground">This provider page doesn’t exist. <Link className="underline" to="/company/settings/ai-accounts">See all AI accounts</Link>.</p>;
  return <AiProviderPanel key={`${selectedCompanyId}:${page.slug}`} companyId={selectedCompanyId} page={page} />;
}

export function AiProviderPanel({ companyId, page }: { companyId: string; page: AiProviderPage }) {
  const client = useQueryClient();
  const accounts = useQuery({ queryKey: ["ai-connections", companyId], queryFn: () => aiConnectionsApi.list(companyId) });
  const accountsView = useQueryView(accounts);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const setDefault = useMutation({
    mutationFn: (account: AiManagedConnectionSummary) => aiConnectionsApi.setDefault(companyId, account.grantId),
    onSuccess: () => client.invalidateQueries({ queryKey: ["ai-connections", companyId] }),
  });
  const finish = (message: string) => {
    void client.invalidateQueries({ queryKey: ["ai-connections", companyId] });
    setNotice(message);
    setFlow(null);
  };
  const list = (accounts.data?.connections ?? []).filter(page.matches);
  const defaults = useQuery({
    queryKey: ["default-models", companyId],
    queryFn: () => defaultModelsApi.get(companyId),
    enabled: list.length > 0,
  });
  const provider = page.setup.initialProvider;
  const weekRange = useMemo(() => currentWeekRange(), []);
  const week = useQuery({
    queryKey: queryKeys.usageByProvider(companyId, weekRange.from, weekRange.to),
    queryFn: () => costsApi.byProvider(companyId, weekRange.from, weekRange.to),
    enabled: !!provider,
    staleTime: 10_000,
  });
  const weekUsage = provider ? summarizeUsageByProvider(week.data).get(provider) : undefined;
  const showWeek = week.isSuccess && (provider === "anthropic" || provider === "openai" || !!weekUsage);
  const providerDefaults = defaults.data?.defaults.filter((row) =>
    row.configured && list.some((account) => account.id === row.connectionId && account.grantId === row.grantId),
  ) ?? [];
  const currentUserId = accounts.data?.currentUserId;
  const canManage = accounts.data?.canManageConnections ?? false;
  const canReconnect = (account: AiManagedConnectionSummary) =>
    account.ownership === "personal" ? account.ownerUserId === currentUserId : canManage;
  const checkedAt = accounts.dataUpdatedAt ? new Date(accounts.dataUpdatedAt) : null;

  return (
    <SettingsPage>
      <SettingsPageHeader title={page.title} description={page.subtitle} />

      <section aria-labelledby="ai-provider-signed-in" className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <h2 id="ai-provider-signed-in" className="flex-1 text-(length:--sz-15px) font-medium">Signed in</h2>
          {checkedAt ? <span className="text-compact text-muted-foreground">{accounts.isFetching ? "Checking…" : `Checked ${checkedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`}</span> : null}
          <Button variant="outline" size="sm" className="text-compact" disabled={accounts.isFetching} onClick={() => void accounts.refetch()}>Refresh</Button>
        </div>
        {notice && !flow ? <p role="status" className="text-sm text-muted-foreground">{notice}</p> : null}
        {accounts.isPending || accountsView.kind === "reconnecting" ? (
          <p role="status" className="text-sm text-muted-foreground">Loading accounts…</p>
        ) : accountsView.kind === "error" ? (
          <QueryErrorState size="inline" error={accounts.error} action="load AI accounts" onRetry={accountsView.retry} retrying={accountsView.isFetching} />
        ) : (
          <div className="flex flex-col gap-3">
            {list.map((account) => {
              const status = STATUS[account.status];
              return (
                <div key={`${account.id}:${account.grantId}`} className="flex flex-col gap-3 rounded-xl border border-input bg-muted/40 p-5">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-x-2 text-(length:--sz-15px)">
                        <span className={cn("font-medium text-foreground", ANALYTICS_MASK_CLASS)}>{account.name}</span>
                        {account.isDefault ? <span className={account.status === "connected" ? "font-mono text-micro uppercase tracking-eyebrow text-(--rf-held)" : "text-compact text-muted-foreground"}>{account.status === "connected" ? "In use" : "Default, not working"}</span> : null}
                      </p>
                      <p className={cn("flex flex-wrap items-baseline gap-x-2 text-compact text-muted-foreground", ANALYTICS_MASK_CLASS)}>
                        <span>{providerLine(account)}{account.accountLabel ? ` · ${account.accountLabel}` : ""}</span>
                        <span className="font-mono text-micro uppercase tracking-eyebrow" title={account.ownership === "shared" ? "Shared with all agents" : undefined}>
                          {account.ownership === "shared" ? "Shared" : "Personal"}
                          {account.ownership === "shared" && <span className="sr-only"> with all agents</span>}
                        </span>
                        {account.ownership === "personal" && account.ownerName ? <span>{account.ownerName}</span> : null}
                      </p>
                    </div>
                    <span className={cn("text-compact", account.status === "needs_attention" ? "text-(--rf-held)" : status.tone)}>{status.label}</span>
                  </div>
                  {account.status === "connected" && account.usageProbeSupported ? <AiConnectionUsagePanel account={account} compact /> : null}
                  <div className="flex flex-wrap items-center gap-1">
                    {!account.isDefault && account.canSetDefault && account.status === "connected" ? (
                      <Button variant="ghost" size="sm" className="text-compact" disabled={setDefault.isPending} onClick={() => setDefault.mutate(account)}>Use by default</Button>
                    ) : null}
                    {canReconnect(account) ? (
                      <Button variant="ghost" size="sm" className="text-compact" onClick={() => { setNotice(null); setFlow({ kind: "reconnect", account }); }}>
                        <RefreshCw className="size-3.5" aria-hidden="true" />Reconnect
                      </Button>
                    ) : null}
                    <Button variant="ghost" size="sm" className="text-compact" asChild><Link to={`/apps/${account.id}/permissions`}>Manage</Link></Button>
                  </div>
                </div>
              );
            })}
            {list.length === 0 ? (
              <div className="flex flex-col items-start gap-2 rounded-xl border border-dashed border-input p-5">
                <p className="font-mono text-micro uppercase tracking-eyebrow text-muted-foreground">No {page.title} account yet</p>
                <p className="text-compact text-muted-foreground">Add one below. New accounts are shared with every agent unless you change it.</p>
              </div>
            ) : null}
          </div>
        )}
        {flow ? (
          <section aria-label={flow.kind === "reconnect" ? `Reconnect ${flow.account.name}` : `Add ${page.title} account`} className="rounded-xl border border-border p-5">
            {flow.kind === "reconnect" ? (
              <AiProviderSetup key={`reconnect:${flow.account.id}`} companyId={companyId} reconnect={flow.account}
                onCancel={() => setFlow(null)} onComplete={() => finish(`${flow.account.name} is reconnected.`)} />
            ) : (
              <AiProviderSetup key={`connect:${page.slug}`} companyId={companyId} {...flow.setup}
                onCancel={() => setFlow(null)} onComplete={() => finish("Account connected and shared with every agent.")} />
            )}
          </section>
        ) : (
          <button type="button" onClick={() => { setNotice(null); setFlow({ kind: "connect", title: page.title, setup: page.setup }); }}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-input text-compact text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
            <Plus className="size-4" aria-hidden="true" />Add account
          </button>
        )}
        {setDefault.error ? <p role="alert" className="text-sm text-destructive">{describeError(setDefault.error).body}</p> : null}
      </section>
      {showWeek || providerDefaults.length > 0 ? (
        <SettingsGroup title="In Paperclip">
          {providerDefaults.map((row) => (
            <SettingsRow
              key={row.category}
              label="Default model"
              description={row.category === "everyday" ? "Everyday agents" : "Light jobs"}
            >
              <span className="text-compact">{CURRENT_AGENT_MODELS.find((model) => model.id === row.model)?.label ?? row.model}</span>
              <Button variant="ghost" size="sm" className="text-compact" asChild>
                <Link to={AGENT_DEFAULTS_SETTINGS_PATH}>Agent defaults</Link>
              </Button>
            </SettingsRow>
          ))}
          {showWeek ? (
            <SettingsRow label="This week">
              <span className="text-compact tabular-nums text-muted-foreground">{describeWeekUsage(weekUsage)}</span>
            </SettingsRow>
          ) : null}
        </SettingsGroup>
      ) : null}
    </SettingsPage>
  );
}

import { AI_CONNECTION_CAPABILITIES, adapterLoginCommandKey, pluginLoginChoices, environmentLoginRequiresAgent, environmentSupportsLoginPty } from "@paperclipai/shared";
import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type AiProvider, type AiAuthMethod, type AiConnectionLoginIntent } from "@paperclipai/shared";
import { AccountProviderTiles } from "../onboarding/ModelSourceTiles";
import { AppLogo } from "@/pages/apps/AppLogo";
import { AgentProviderConnection } from "@/components/new-agent/AgentProviderConnection";
import { ProviderApiKeyCard } from "@/components/AdapterLoginChrome";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { aiConnectionsApi } from "@/api/ai-connections";
import { describeError } from "@/api/errors";
import { environmentsApi } from "@/api/environments";
import { healthApi } from "@/api/health";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";
import { resolveAdapterTestEnvironmentId, resolveLocalDefaultEnvironmentId, resolveManagedSandboxEnvironmentId } from "@/lib/adapter-test-environment";
import { resolveForcedKubernetesEnvironment } from "@/lib/forced-kubernetes-environment";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

type Props = {
  companyId: string;
  provider: AiProvider;
  initialMethod?: AiAuthMethod;
  fixedMethod?: boolean;
  connectionId?: string;
  name: string;
  hideName?: boolean;
  defaultAccountDialog?: boolean;
  /** The Plugins connect page: one column, sign-in inside the card, no sign-in environment choice. */
  connectPage?: boolean;
  providerDialog?: boolean;
  onOtherModels?: () => void;
  advancedProviders?: ReactNode;
  nameForMethod?: (method: AiAuthMethod) => string;
  ownership: "personal" | "shared";
  agentIds: string[];
  allAgents: boolean;
  environmentId?: string;
  loginAgentId?: string;
  defaults?: ReactNode;
  disabled?: boolean;
  onComplete: (result: { connectionId: string; grantId: string; method: AiAuthMethod }) => void;
  onCancel: () => void;
};

/** Connections hosts the same provider step as agent setup, with its own save intent. */
export function AiConnectionCredentialStep(props: Props) {
  if (props.provider === "openrouter" || props.provider === "github") return <ApiKeyConnectionStep {...props} />;
  return <SubscriptionConnectionStep {...props} />;
}

function SubscriptionConnectionStep({ defaultAccountDialog, connectPage, providerDialog, onOtherModels, advancedProviders, companyId, provider, initialMethod, fixedMethod, connectionId, name: initialName, hideName, nameForMethod, ownership, agentIds, allAgents, environmentId: suppliedEnvironmentId, loginAgentId, onComplete, onCancel, defaults, disabled }: Props) {
  const [name, setName] = useState(initialName);
  const [draftMethod, setDraftMethod] = useState<"subscription" | "api">(initialMethod === "api_key" ? "api" : "subscription");
  const [draftKey, setDraftKey] = useState("");
  const [chosenEnvironment, setChosenEnvironment] = useState<string>();
  const client = useQueryClient();
  const envs = useQuery({ queryKey: queryKeys.environments.list(companyId), queryFn: () => environmentsApi.list(companyId) });
  const caps = useQuery({ queryKey: queryKeys.environments.capabilities(companyId), queryFn: () => environmentsApi.capabilities(companyId) });
  const settings = useQuery({ queryKey: queryKeys.instance.settings, queryFn: instanceSettingsApi.get });
  const experimental = useQuery({ queryKey: queryKeys.instance.experimentalSettings, queryFn: instanceSettingsApi.getExperimental });
  const general = useQuery({ queryKey: queryKeys.instance.generalSettings, queryFn: instanceSettingsApi.getGeneral });
  const health = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get, enabled: provider === "google" });
  const envsView = useQueryView(envs);
  const capsView = useQueryView(caps);
  const settingsView = useQueryView(settings);
  const experimentalView = useQueryView(experimental);
  const generalView = useQueryView(general);
  const views = [envsView, capsView, settingsView, experimentalView, generalView];
  const hostedGoogleSignIn = provider === "google" && Boolean(health.data?.hostedGoogleAiLoginSupported);
  const forced = resolveForcedKubernetesEnvironment(general.data?.executionMode, envs.data ?? []);
  let environmentId: string | null = null;
  let environmentError: string | undefined;
  try {
    environmentId = forced.forced ? forced.kubernetesEnvironment?.id ?? null : resolveAdapterTestEnvironmentId({
      agentDefaultEnvironmentId: suppliedEnvironmentId ?? chosenEnvironment,
      instanceDefaultEnvironmentId: settings.data?.defaultEnvironmentId,
      localDefaultEnvironmentId: resolveLocalDefaultEnvironmentId(envs.data),
      managedSandboxOnly: experimental.data?.enableManagedSandboxOnly,
      managedSandboxEnvironmentId: resolveManagedSandboxEnvironmentId(envs.data),
      visibleEnvironmentIds: envs.data?.map((env) => env.id),
    });
  } catch (error) {
    if (!hostedGoogleSignIn) environmentError = describeError(error).body;
  }
  const subscriptionAdapter = AI_CONNECTION_CAPABILITIES[provider].methods.subscription?.adapters[0];
  const loginAdapter = subscriptionAdapter && adapterLoginCommandKey(subscriptionAdapter) ? subscriptionAdapter : undefined;
  const { catalog, choices, loginEnvironments } = useMemo(() => {
    const rows = envs.data ?? [];
    const catalog = new Map(rows.map(env => [env.id, env]));
    const choices = new Map(Object.entries(caps.data?.pluginLoginTargets ?? {}).map(([plugin, targets]) =>
      [plugin, pluginLoginChoices(targets, loginAdapter ?? "",
        { ownEnvironmentId: loginAgentId ? suppliedEnvironmentId ?? settings.data?.defaultEnvironmentId : null })]));
    const loginEnvironments = rows.filter(env => {
      if (env.status !== "active") return false;
      if (env.driver === "local") return true;
      const key = env.driver === "plugin" && (env.pluginDriver ?? env.config).pluginKey;
      const preferred = typeof key === "string" ? choices.get(key) : undefined;
      return Boolean(loginAdapter && (!preferred || preferred.has(env.id)) && environmentSupportsLoginPty(env, caps.data, loginAdapter));
    });
    return { catalog, choices, loginEnvironments };
  }, [envs.data, caps.data, loginAdapter, loginAgentId, suppliedEnvironmentId, settings.data?.defaultEnvironmentId]);
  const requestedEnvironment = catalog.get(environmentId ?? "");
  const key = requestedEnvironment?.driver === "plugin" && (requestedEnvironment.pluginDriver ?? requestedEnvironment.config).pluginKey;
  const preferred = loginAdapter && typeof key === "string" ? choices.get(key) : undefined;
  let environment = preferred && !preferred.has(environmentId ?? "")
    ? catalog.get(preferred.values().next().value ?? "") : requestedEnvironment;
  if (!forced.forced && !suppliedEnvironmentId && !chosenEnvironment && environment?.id === requestedEnvironment?.id &&
      !loginEnvironments.some(env => env.id === environmentId)) {
    environment = loginEnvironments[0];
  }
  environmentId = environment?.id ?? null;
  const canLogin = loginAdapter !== undefined && environmentSupportsLoginPty(environment, caps.data, loginAdapter);
  const loading = [envs, caps, settings, experimental, general].some((query) => query.isPending) || (provider === "google" && health.isPending) || views.some((view) => view.kind === "reconnecting");
  const loadError = views.find((view) => view.kind === "error");
  const intent: AiConnectionLoginIntent = { provider: provider as AiConnectionLoginIntent["provider"], method: "subscription", name, ownership, agentIds, allAgents, connectionId };
  const dialogFields = connectPage || (defaultAccountDialog && (provider === "anthropic" || provider === "openai"));
  const accountFields = <>{!hideName && <label className="grid gap-2 text-sm">Connection name<Input className={connectPage ? "h-auto px-4 py-3 md:leading-5" : undefined} value={name} onChange={(event) => setName(event.target.value)} disabled={Boolean(connectionId)} /></label>}{!providerDialog && (connectPage && defaults ? <div className="*:mt-0">{defaults}</div> : defaults)}</>;
  return <div className={connectPage ? "mx-auto w-full min-w-0 max-w-xl space-y-6" : dialogFields || providerDialog ? "w-full min-w-0 space-y-6" : "mx-auto w-full min-w-0 max-w-xl space-y-6"}>
    {!dialogFields && accountFields}
    {!connectPage && !suppliedEnvironmentId && !forced.forced && loginEnvironments.length > 1 && <Select value={environmentId ?? ""} onValueChange={setChosenEnvironment}>
      <SelectTrigger className={ANALYTICS_MASK_CLASS} aria-label="Sign-in environment"><SelectValue placeholder="Sign-in environment" /></SelectTrigger>
      <SelectContent className={ANALYTICS_MASK_CLASS}>{loginEnvironments.map((env) => <SelectItem key={env.id} value={env.id}>{env.name}</SelectItem>)}</SelectContent>
    </Select>}
    {loadError ? <QueryErrorState size="inline" error={loadError.error} action="prepare sign-in" onRetry={loadError.retry} retrying={loadError.isFetching} />
      : environmentError && !loading ? <p role="alert" className="text-sm text-destructive">{environmentError}</p> : null}
    {loading && !dialogFields ? <p role="status" className="text-sm text-muted-foreground">Preparing sign-in…</p> : <AgentProviderConnection
      key={JSON.stringify([companyId, provider, connectionId, requestedEnvironment?.id])}
      companyId={companyId}
      adapterType={provider === "google" ? "antigravity_runtime" : provider === "anthropic" ? "claude_local" : provider === "xai" ? "grok_local" : "codex_local"}
      environmentId={environmentId}
      canLogin={!loading && canLogin}
      requiresAgent={environmentLoginRequiresAgent(environment, caps.data)}
      agentId={environmentLoginRequiresAgent(environment, caps.data) && environmentId === (suppliedEnvironmentId ?? settings.data?.defaultEnvironmentId) ? loginAgentId : undefined}
      localEnvironment={!loading && environment?.driver === "local"}
      onBack={onCancel}
      onConnected={() => {}}
      testConnection={async () => false}
      managedAccount={{ draft: dialogFields ? { method: draftMethod, setMethod: setDraftMethod, apiKey: draftKey, setApiKey: setDraftKey } : undefined, preparingEnvironment: loading, providerDialog, accessSettings: providerDialog ? defaults : undefined, defaultAccountDialog, connectPage, onOtherModels, accountFields: dialogFields ? accountFields : undefined, advancedProviders, intent, nameForMethod, initialMethod, fixedMethod: fixedMethod ?? Boolean(connectionId), disabled: disabled || loading || Boolean(environmentError) || Boolean(loadError) || !name.trim(), onComplete: (result) => { void client.invalidateQueries({ queryKey: ["ai-connections", companyId] }); void client.invalidateQueries({ queryKey: ["tools"] }); onComplete(result); } }}
    />}
  </div>;
}

function ApiKeyConnectionStep({ providerDialog, connectPage, onOtherModels, advancedProviders, companyId, provider, connectionId, name: initialName, hideName, nameForMethod, ownership, agentIds, allAgents, environmentId: suppliedEnvironmentId, defaults, disabled, onComplete, onCancel }: Props) {
  const [name, setName] = useState(initialName);
  const [apiKey, setApiKey] = useState("");
  const client = useQueryClient();
  const [chosenEnvironment, setChosenEnvironment] = useState<string>();
  const copilot = provider === "github";
  const envs = useQuery({ queryKey: queryKeys.environments.list(companyId), queryFn: () => environmentsApi.list(companyId), enabled: copilot });
  const settings = useQuery({ queryKey: queryKeys.instance.settings, queryFn: instanceSettingsApi.get, enabled: copilot });
  const environmentId = suppliedEnvironmentId ?? chosenEnvironment ?? settings.data?.defaultEnvironmentId ?? resolveLocalDefaultEnvironmentId(envs.data);
  const environmentError = copilot ? envs.error?.message ?? settings.error?.message : undefined;
  const preparing = copilot && (envs.isPending || settings.isPending);
  const save = useMutation({
    mutationFn: () => aiConnectionsApi.create(companyId, { provider, method: "api_key", name: connectionId ? name : nameForMethod?.("api_key") ?? name, ownership, agentIds, allAgents, connectionId, apiKey, ...(copilot ? { environmentId } : {}) }),
    onSuccess: (result) => { void client.invalidateQueries({ queryKey: ["ai-connections", companyId] }); void client.invalidateQueries({ queryKey: ["tools"] }); onComplete({ ...result, method: "api_key" }); },
    onSettled: () => setApiKey(""),
  });
  return <div className={providerDialog ? "w-full min-w-0 space-y-4" : "mx-auto w-full min-w-0 max-w-xl space-y-4"}>
    {onOtherModels && <AccountProviderTiles source={{ id: provider, label: copilot ? "GitHub Copilot" : "OpenRouter", icon: <AppLogo name={copilot ? "GitHub Copilot" : "OpenRouter"} brandKey={provider} /> }} mode="api" onOtherModels={onOtherModels} />}
    {!hideName && <label className="block space-y-2 text-sm">Connection name<Input value={name} onChange={(event) => setName(event.target.value)} disabled={Boolean(connectionId)} /></label>}
    {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
    {copilot && <p className="text-sm text-muted-foreground">Use a personal fine-grained token with Copilot Requests permission. <a className="underline" href="https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli" target="_blank" rel="noreferrer">GitHub token instructions</a>. Verification discovers models in the selected environment and sends no model prompt. Repository access uses a separate connection.</p>}
    {copilot && !suppliedEnvironmentId && <Select value={environmentId ?? ""} onValueChange={setChosenEnvironment} disabled={preparing || save.isPending}>
      <SelectTrigger className={ANALYTICS_MASK_CLASS} aria-label="Copilot execution environment"><SelectValue placeholder="Execution environment" /></SelectTrigger>
      <SelectContent className={ANALYTICS_MASK_CLASS}>{(envs.data ?? []).filter(env => env.status === "active").map(env => <SelectItem key={env.id} value={env.id}>{env.name}</SelectItem>)}</SelectContent>
    </Select>}
    {environmentError && <p role="alert" className="text-sm text-destructive">{environmentError}</p>}
    <ProviderApiKeyCard providerName={copilot ? "GitHub Copilot" : provider === "google" ? "Antigravity" : "OpenRouter"} value={apiKey} onChange={setApiKey} onSubmit={() => { if (!preparing && !environmentError && name.trim() && apiKey.trim()) save.mutate(); }} disabled={disabled || save.isPending || preparing || Boolean(environmentError)} placeholder={copilot ? "github_pat_..." : "Enter API key here"} autoFocus />
    {defaults}
    {advancedProviders}
    <div className="flex justify-between gap-2">{!onOtherModels && !connectPage && <Button variant="ghost" onClick={onCancel}>Cancel</Button>}<Button className="ml-auto" disabled={disabled || !name.trim() || !apiKey.trim() || save.isPending || preparing || Boolean(environmentError)} onClick={() => save.mutate()}>{save.isPending ? "Connecting…" : "Connect"}</Button></div>
  </div>;
}

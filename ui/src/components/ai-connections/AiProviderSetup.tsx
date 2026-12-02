import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Network, Monitor } from "lucide-react";
import {
  aiConnectionCatalogSlug,
  aiProviderRoutingSchema,
  createAiConnectionSchema,
  type AiProvider,
  type AiProviderRouting,
  type AiConnectionBinding,
  type AiManagedConnectionSummary,
} from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { ConnectionChoiceList } from "@/features/connections/ConnectionChoiceList";
import { ConnectionAccessDefaults, connectionDefaultSummarySentence } from "@/features/connections/ConnectionSetupFlow";
import { PluginTile } from "@/pages/apps/PluginMarketplace";
import { AppLogo } from "@/pages/apps/AppLogo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AiConnectionCredentialStep } from "./AiConnectionCredentialStep";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

const providers = [
  {
    id: "openai",
    name: "OpenAI",
    description: "ChatGPT subscription or API key",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    description: "Claude subscription or API key",
  },
  { id: "google", name: "Antigravity", description: "Antigravity sign-in or Gemini API key" },
  { id: "xai", name: "xAI", description: "Grok subscription or API key" },
  {
    id: "openrouter",
    name: "OpenRouter",
    description: "Models through one API key",
    advanced: true,
  },
  {
    id: "bedrock",
    name: "Amazon Bedrock",
    description: "Bedrock API key and AWS region",
    advanced: true,
  },
  {
    id: "gateway",
    name: "Custom gateway",
    description: "Emissary or another compatible endpoint",
    advanced: true,
  },
  {
    id: "local",
    name: "Local endpoint",
    description: "A model server in the agent’s environment",
    advanced: true,
  },
] as const;
type ProviderChoice = (typeof providers)[number]["id"] | "github";

export function AiProviderSetup({
  companyId,
  agentId,
  environmentId,
  initialProvider,
  initialProtocol,
  providerLabel,
  advancedOnly = false,
  providerGrid = false,
  hideCancel = false,
  hideProviderHeading = false,
  submitLabel,
  reconnect,
  onCancel,
  onComplete,
}: {
  companyId: string;
  agentId?: string;
  environmentId?: string;
  initialProvider?: ProviderChoice;
  initialProtocol?: AiProviderRouting["protocol"];
  providerLabel?: string;
  advancedOnly?: boolean;
  providerGrid?: boolean;
  hideCancel?: boolean;
  hideProviderHeading?: boolean;
  submitLabel?: string;
  reconnect?: AiManagedConnectionSummary;
  onCancel: () => void;
  onComplete: (
    binding: Exclude<AiConnectionBinding, { mode: "responsible_user" }>,
  ) => void;
}) {
  const [provider, setProvider] = useState<ProviderChoice | undefined>(
    reconnect
      ? reconnect.routing?.kind === "gateway" ||
        reconnect.routing?.kind === "local" ||
        reconnect.routing?.kind === "bedrock"
        ? reconnect.routing.kind
        : reconnect.provider
      : initialProvider,
  );
  const [step, setStep] = useState(
    reconnect || initialProvider ? "connect" : "provider",
  );
  const [ownershipChoice, setOwnership] = useState<"personal" | "shared">();
  const [allAgentsChoice, setAllAgents] = useState<boolean>();
  const [agentIds, setAgentIds] = useState(new Set(agentId ? [agentId] : []));
  const [protocol, setProtocol] = useState<AiProviderRouting["protocol"]>(
    reconnect?.routing?.protocol ?? initialProtocol ?? "responses",
  );
  const [auth, setAuth] = useState<AiProviderRouting["auth"]>(
    reconnect?.routing?.auth ?? "bearer",
  );
  const [baseUrl, setBaseUrl] = useState(reconnect?.routing?.baseUrl ?? "");
  const [region, setRegion] = useState(
    reconnect?.routing?.region ?? "us-east-1",
  );
  const [models, setModels] = useState(
    reconnect?.routing?.models.map((m) => m.id).join(", ") ?? "",
  );
  const [apiKey, setApiKey] = useState("");
  const [gatewayMode, setGatewayMode] = useState<"url" | "command">("url");
  const [gatewayAgent, setGatewayAgent] = useState<
    "claude" | "codex" | "gemini" | "kimi" | "custom"
  >("claude");
  const [gatewayAgentCommand, setGatewayAgentCommand] = useState("");
  const [gatewayModel, setGatewayModel] = useState("");
  const [gatewayCopied, setGatewayCopied] = useState(false);
  const [gatewayName] = useState(
    () => `Local gateway ${crypto.randomUUID().slice(0, 8)}`,
  );
  const gatewayCompleted = useRef(false);
  const client = useQueryClient();
  const accounts = useQuery({
    queryKey: ["ai-connections", companyId, agentId],
    queryFn: () => aiConnectionsApi.list(companyId, agentId),
  });
  const accountsView = useQueryView(accounts);
  const canManageConnections = accounts.data?.canManageConnections ?? false;
  const localCommand =
    provider === "gateway" && !reconnect && gatewayMode === "command";
  const ownership =
    reconnect?.ownership ??
    (localCommand
      ? "personal"
      : ownershipChoice ?? (!agentId && canManageConnections ? "shared" : "personal"));
  const allAgents = allAgentsChoice ?? (!agentId && canManageConnections);
  const agents = useQuery({
    queryKey: ["agents", companyId, "provider-access"],
    queryFn: () => agentsApi.list(companyId),
  });
  const agentsView = useQueryView(agents);
  const label = providerLabel ?? providers.find((p) => p.id === provider)?.name ?? (provider === "github" ? "GitHub Copilot" : "provider");
  const advanced = reconnect ? Boolean(reconnect.routing) : ["openrouter", "bedrock", "gateway", "local"].includes(provider ?? "");
  const nativeProvider: AiProvider =
    provider === "bedrock"
      ? "anthropic"
      : provider === "gateway" || provider === "local"
        ? protocol === "messages"
          ? "anthropic"
          : "openai"
        : (provider ?? "openai");
  const name =
    reconnect?.name ??
    `${ownership === "personal" ? "My" : "Company"} ${
      provider === "gateway" && baseUrl
        ? (() => {
            try {
              return new URL(baseUrl).hostname;
            } catch {
              return label;
            }
          })()
        : label
    }`;
  const complete = (result: {
    connectionId: string;
    grantId: string;
    method?: "api_key" | "subscription";
  }) => {
    void client.invalidateQueries({ queryKey: ["ai-connections", companyId] });
    void client.invalidateQueries({ queryKey: ["tools"] });
    onComplete({
      provider: nativeProvider,
      method: result.method ?? "api_key",
      mode: ownership === "shared" ? "shared" : "delegated",
      ...result,
    });
  };
  const save = useMutation({
    mutationFn: () => {
      const routing =
        reconnect?.routing ??
        aiProviderRoutingSchema.parse({
          kind: provider,
          protocol: provider === "bedrock" ? "bedrock" : protocol,
          auth: provider === "openrouter" ? "bearer" : auth,
          ...(provider === "bedrock"
            ? { region }
            : provider === "gateway" || provider === "local"
              ? { baseUrl }
              : {}),
          models: models
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
            .map((id) => ({ id })),
        });
      return aiConnectionsApi.create(
        companyId,
        createAiConnectionSchema.parse({
          provider: nativeProvider,
          method: "api_key",
          name,
          ownership,
          allAgents,
          agentIds: [...agentIds],
          connectionId: reconnect?.id,
          routing,
          ...(auth !== "none" ? { apiKey } : {}),
        }),
      );
    },
    onSuccess: complete,
    onSettled: () => {
      setApiKey("");
    },
  });
  const shellQuote = (value: string) =>
    /^[A-Za-z0-9._:/@+-]+$/.test(value)
      ? value
      : `'${value.replaceAll("'", `'\\''`)}'`;
  const gatewayCommand = (() => {
    if (!localCommand || typeof window === "undefined") return "";
    const parts = [
      "paperclipai",
      "gateway",
      "serve",
      "--name",
      shellQuote(gatewayName),
      "--agent",
      gatewayAgent,
      "--protocol",
      protocol,
      "--api-base",
      window.location.origin,
      "--company-id",
      companyId,
    ];
    if (gatewayAgent === "custom" && gatewayAgentCommand.trim()) {
      parts.push("--agent-command", shellQuote(gatewayAgentCommand.trim()));
    }
    const commandModel = gatewayModel.split(",")[0]?.trim();
    if (commandModel) parts.push("--model", shellQuote(commandModel));
    if (allAgents) parts.push("--all-agents");
    else parts.push("--agent-id", ...[...agentIds].map(shellQuote));
    return parts.join(" ");
  })();
  const copyGatewayCommand = async () => {
    try {
      await navigator.clipboard.writeText(gatewayCommand);
      setGatewayCopied(true);
      window.setTimeout(() => setGatewayCopied(false), 2_000);
    } catch {
      setGatewayCopied(false);
    }
  };
  const gatewayBridge = useQuery({
    queryKey: [
      "ai-connections",
      companyId,
      "gateway-bridge",
      gatewayName,
      agentId ?? "",
    ],
    queryFn: async () => {
      try {
        const list = await aiConnectionsApi.list(companyId, agentId);
        const match = (list?.connections ?? []).find(
          (connection) =>
            connection.name === gatewayName &&
            connection.routing?.kind === "gateway",
        );
        if (!match) return null;
        const status = await aiConnectionsApi.bridgeStatus(
          companyId,
          match.id,
        );
        return status?.online
          ? { connectionId: match.id, grantId: match.grantId }
          : null;
      } catch {
        return null;
      }
    },
    enabled: localCommand,
    refetchInterval: localCommand ? 2_000 : false,
  });
  useEffect(() => {
    if (!localCommand || gatewayCompleted.current) return;
    const ready = gatewayBridge.data;
    if (!ready) return;
    gatewayCompleted.current = true;
    complete({ ...ready, method: "api_key" });
  }, [localCommand, gatewayBridge.data, complete]);
  function selectProvider(id: string) {
    setProvider(id as ProviderChoice);
    setStep("connect");
    setApiKey("");
    setAuth("bearer");
    save.reset();
  }
  function choices(advancedFilter?: boolean) {
    const options = providers
      .filter(p => advancedFilter === undefined || ("advanced" in p) === advancedFilter)
      .map(p => ({
        ...p,
        icon: p.id === "gateway" || p.id === "local" ? (
          <span className="flex size-9 items-center justify-center rounded-lg bg-muted">
            {p.id === "gateway" ? <Network className="size-5" /> : <Monitor className="size-5" />}
          </span>
        ) : <AppLogo name={p.name} brandKey={aiConnectionCatalogSlug(p.id)} />,
      }));
    if (providerGrid) return (
      <div role="list" aria-label="Model providers" className="grid gap-2 sm:grid-cols-2">
        {options.map(p => <PluginTile key={p.id} slug={p.id} name={p.name}
          description={p.description} brandKey={p.id} icon={p.icon}
          state="available" statusLabel="" action={null} onOpen={() => selectProvider(p.id)} />)}
      </div>
    );
    return <ConnectionChoiceList choices={options} onSelect={selectProvider} />;
  }
  const modelSettings = (
    <label className="block space-y-2 text-xs text-muted-foreground">
      Model IDs (comma separated)
      <Input
        aria-label="Model IDs"
        value={models}
        onChange={(e) => setModels(e.target.value)}
        disabled={Boolean(reconnect)}
      />
      <span className="block">
        Use the provider’s model ID or your gateway’s alias. You can
        also enter one on the agent.
      </span>
    </label>
  );
  const accessDefaults = !reconnect ? (
    <ConnectionAccessDefaults
      companyId={companyId}
      extra={advanced && !localCommand ? modelSettings : undefined}
      agents={agents.data ?? []}
      sentence={connectionDefaultSummarySentence({ grantKind: ownership === "shared" ? "organization" : "user", authKind: auth === "none" ? "none" : "api_key", installChoice: allAgents ? "all" : "specific", installCount: agentIds.size })}
      capabilities={{ canCreateOrganizationGrant: canManageConnections, canSetCompanyInstall: canManageConnections }}
      authKind={auth === "none" ? "none" : "api_key"}
      grantKind={ownership === "shared" ? "organization" : "user"}
      grantKinds={localCommand ? ["user"] : ["user", "organization"]}
      setGrantKind={kind => setOwnership(kind === "organization" ? "shared" : "personal")}
      installChoice={allAgents ? "all" : "specific"}
      setInstallChoice={choice => setAllAgents(choice === "all")}
      installAgentIds={agentIds}
      setInstallAgentIds={setAgentIds}
      disabled={save.isPending}
      notice={!canManageConnections ? ["Only a connection manager can share this credential with everyone or give every agent access."] : undefined}
    />
  ) : undefined;
  const cancel = () => reconnect || initialProvider ? onCancel() : setStep("provider");
  if (!reconnect && (accounts.isPending || accountsView.kind === "reconnecting")) return <p role="status">Loading connection permissions…</p>;
  if (!reconnect && accountsView.kind === "error") return <QueryErrorState error={accounts.error} action="load connection permissions" onRetry={accountsView.retry} retrying={accountsView.isFetching} />;
  return (
    <div className="mx-auto w-full max-w-2xl space-y-6" onSubmit={(event) => event.stopPropagation()}>
      {!(step === "provider" && hideProviderHeading) && (
        <div className="space-y-2">
          <h2 className="text-xl font-semibold">
            {step === "provider"
              ? "Connect a model provider"
              : `${reconnect ? "Reconnect" : "Connect"} ${label}`}
          </h2>
        </div>
      )}
      {agentsView.kind === "error" && <QueryErrorState size="inline" error={agents.error} action="load agents" onRetry={agentsView.retry} retrying={agentsView.isFetching} />}
      {step === "provider" ? (
        <>
          {providerGrid ? choices(advancedOnly || undefined) : advancedOnly ? choices(true) : <>
          {choices(false)}
          <details>
            <summary className="cursor-pointer text-sm text-muted-foreground">
              Advanced providers
            </summary>
            <div className="pt-4">{choices(true)}</div>
          </details>
          </>}
          {!hideCancel && (
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </>
      ) : !advanced ? (
        <AiConnectionCredentialStep
          inlineOpenAiSubscription={providerGrid && nativeProvider === "openai"}
          companyId={companyId}
          provider={nativeProvider}
          connectionId={reconnect?.id}
          initialMethod={reconnect?.method}
          fixedMethod={Boolean(reconnect)}
          name={name}
          hideName
          ownership={ownership}
          allAgents={allAgents}
          agentIds={[...agentIds]}
          environmentId={environmentId}
          onCancel={cancel}
          defaults={accessDefaults}
          disabled={!reconnect && ownership === "shared" && !allAgents && agentIds.size === 0}
          onComplete={complete}
        />
      ) : (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (localCommand) {
              void copyGatewayCommand();
              return;
            }
            save.mutate();
          }}
        >
          {provider === "gateway" && !reconnect && (
            <div
              className="flex flex-wrap gap-2"
              role="group"
              aria-label="Custom gateway setup"
            >
              <Button
                type="button"
                size="sm"
                variant={gatewayMode === "url" ? "secondary" : "outline"}
                onClick={() => setGatewayMode("url")}
              >
                Provider URL
              </Button>
              <Button
                type="button"
                size="sm"
                variant={gatewayMode === "command" ? "secondary" : "outline"}
                onClick={() => setGatewayMode("command")}
              >
                Run a local command
              </Button>
            </div>
          )}
          {(provider === "gateway" || provider === "local") && (
            <>
              {!localCommand && (
                <label className="block space-y-2 text-xs text-muted-foreground">
                  Provider URL
                  <Input
                    aria-label="Provider URL"
                    placeholder={
                      provider === "local"
                        ? "http://localhost:11434/v1"
                        : "https://gateway.example.com/v1"
                    }
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    disabled={Boolean(reconnect)}
                  />
                </label>
              )}
              <label className="block space-y-2 text-xs text-muted-foreground">
                API format
                <Select
                  value={protocol}
                  onValueChange={(v) => {
                    setProtocol(v as typeof protocol);
                    if (v !== "messages" && auth === "api_key")
                      setAuth("bearer");
                  }}
                  disabled={Boolean(reconnect) || Boolean(initialProtocol)}
                >
                  <SelectTrigger aria-label="API format" className={cn("w-full", ANALYTICS_MASK_CLASS)}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className={ANALYTICS_MASK_CLASS}>
                    <SelectItem value="responses">
                      OpenAI Responses · Codex
                    </SelectItem>
                    <SelectItem value="messages">
                      Anthropic Messages · Claude
                    </SelectItem>
                    <SelectItem value="chat">
                      Chat Completions · OpenCode, Hermes
                    </SelectItem>
                  </SelectContent>
                </Select>
              </label>
              {localCommand && (
                <>
                  <label className="block space-y-2 text-xs text-muted-foreground">
                    Local agent
                    <Select
                      value={gatewayAgent}
                      onValueChange={(v) =>
                        setGatewayAgent(v as typeof gatewayAgent)
                      }
                    >
                      <SelectTrigger aria-label="Local agent" className={cn("w-full", ANALYTICS_MASK_CLASS)}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className={ANALYTICS_MASK_CLASS}>
                        <SelectItem value="claude">Claude</SelectItem>
                        <SelectItem value="codex">Codex</SelectItem>
                        <SelectItem value="gemini">Gemini</SelectItem>
                        <SelectItem value="kimi">Kimi</SelectItem>
                        <SelectItem value="custom">Custom ACP agent</SelectItem>
                      </SelectContent>
                    </Select>
                  </label>
                  {gatewayAgent === "custom" && (
                    <label className="block space-y-2 text-xs text-muted-foreground">
                      Agent command
                      <Input
                        aria-label="Agent command"
                        placeholder="my-agent --acp"
                        value={gatewayAgentCommand}
                        onChange={(e) =>
                          setGatewayAgentCommand(e.target.value)
                        }
                      />
                    </label>
                  )}
                  <label className="block space-y-2 text-xs text-muted-foreground">
                    Model ID (optional)
                    <Input
                      aria-label="Model ID"
                      placeholder="Optional model id"
                      value={gatewayModel}
                      onChange={(e) => setGatewayModel(e.target.value)}
                    />
                  </label>
                  <div className="space-y-3 rounded-md border bg-muted/40 p-3">
                    <p className="text-xs text-muted-foreground">
                      Run this command on the machine with your agent. It
                      registers this connection and keeps an outbound bridge
                      open, so Paperclip can proxy model requests without
                      inbound ports.
                    </p>
                    <pre className="whitespace-pre-wrap break-all text-xs">
                      {gatewayCommand || "Add an agent command first."}
                    </pre>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void copyGatewayCommand()}
                      disabled={!gatewayCommand}
                    >
                      {gatewayCopied ? "Copied" : "Copy command"}
                    </Button>
                  </div>
                  <p role="status" className="text-xs text-muted-foreground">
                    {gatewayBridge.data
                      ? "Gateway connected. Finishing setup…"
                      : "Waiting for the command to register and connect. Keep it running."}
                  </p>
                </>
              )}
            </>
          )}
          {provider === "bedrock" && (
            <label className="block space-y-2 text-xs text-muted-foreground">
              AWS region
              <Input
                aria-label="AWS region"
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                disabled={Boolean(reconnect)}
              />
            </label>
          )}
          {!localCommand && provider !== "openrouter" && (
            <label className="block space-y-2 text-xs text-muted-foreground">
              Authentication
              <Select
                value={auth}
                onValueChange={(v) => setAuth(v as typeof auth)}
                disabled={Boolean(reconnect)}
              >
                <SelectTrigger aria-label="Authentication" className={cn("w-full", ANALYTICS_MASK_CLASS)}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className={ANALYTICS_MASK_CLASS}>
                  <SelectItem value="bearer">
                    {provider === "bedrock"
                      ? "Bedrock API key"
                      : "Bearer token"}
                  </SelectItem>
                  {provider !== "bedrock" && (
                    <>
                      {protocol === "messages" && (
                        <SelectItem value="api_key">
                          API key · x-api-key
                        </SelectItem>
                      )}
                      <SelectItem value="none">No authentication</SelectItem>
                    </>
                  )}
                </SelectContent>
              </Select>
            </label>
          )}
          {
            !localCommand && auth !== "none" && (
              <label className="block space-y-2 text-xs text-muted-foreground">
                API key
                <Input
                  aria-label="API key"
                  type="password"
                  autoComplete="new-password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </label>
            )
          }
          {reconnect && <details><summary className="cursor-pointer text-sm text-muted-foreground">Model settings</summary>{modelSettings}</details>}
          <p className="text-xs text-muted-foreground">
            Test the connection with your chosen model in the agent’s execution
            environment after connecting.
          </p>
          {save.error && (
            <p role="alert" className="text-sm text-destructive">
              {save.error instanceof Error && save.error.name === "ZodError"
                ? "Check the URL, API format, and authentication fields."
                : describeError(save.error).body}
            </p>
          )}
          {accessDefaults}
          <div className="flex items-center justify-between gap-3">
            <Button
              type="button"
              variant="ghost"
              onClick={cancel}
              disabled={save.isPending}
            >
              Back
            </Button>
            <Button
              type="submit"
              disabled={
                save.isPending || accounts.isPending || accountsView.kind === "reconnecting" || accountsView.kind === "error" ||
                (!reconnect && ownership === "shared" && !allAgents && agentIds.size === 0) ||
                (!localCommand && auth !== "none" && !apiKey.trim()) ||
                (localCommand &&
                  (!gatewayCommand ||
                    (gatewayAgent === "custom" && !gatewayAgentCommand.trim()) ||
                    (!allAgents && agentIds.size === 0)))
              }
            >
              {localCommand
                ? gatewayCopied
                  ? "Copied"
                  : "Copy command"
                : save.isPending
                  ? submitLabel ? "Saving…" : "Connecting…"
                  : reconnect
                    ? "Reconnect"
                    : submitLabel ?? "Connect"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

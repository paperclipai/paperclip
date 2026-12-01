import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, MotionConfig, motion, useIsPresent, useReducedMotion } from "motion/react";
import { CARD_ENTER, CARD_EXIT } from "../onboarding/onboarding-motion";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  aiConnectionBindingSchema,
  isAiConnectionCompatible,
  type AiRuntimeConnectionBinding,
  type AiAuthMethod,
  type AiConnectionBinding,
  type AiProvider,
  type AiManagedConnectionSummary,
} from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";
import { describeError } from "@/api/errors";
import { useQueryView } from "@/components/QueryView";
import { AiConnectionSelect } from "./AiConnectionSelect";
import { AiProviderSetup } from "./AiProviderSetup";
import { AiConnectionCredentialStep } from "./AiConnectionCredentialStep";
import { AiConnectionLegacyNotice } from "./AiConnectionManagement";
import { aiConnectionDisplayLabel, isAiConnectionCompatibleForSelection } from "./model";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

function AccountDialogBody({ view, children }: { view: string; children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () => setHeight(element.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <motion.div initial={false} animate={{ height: height ?? "auto" }}
    transition={reduced ? { duration: 0 } : CARD_ENTER}>
    <div ref={body} className="relative">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.div key={view} initial={{ opacity: 0 }} animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: CARD_EXIT }} transition={CARD_ENTER}>
          <AccountDialogView>{children}</AccountDialogView>
        </motion.div>
      </AnimatePresence>
    </div>
  </motion.div>;
}

function AccountDialogView({ children }: { children: ReactNode }) {
  return <div inert={!useIsPresent()}>{children}</div>;
}

export function aiProviderForAdapter(
  adapterType: string,
): AiProvider | undefined {
  return (
    {
      claude_local: "anthropic",
      codex_local: "openai",
      opencode_local: "openrouter",
      pi_local: "openrouter",
      grok_local: "xai",
      copilot_runtime: "github",
      antigravity_runtime: "google",
      gemini_local: "google",
      hermes_local: "openrouter",
    } as Record<string, AiProvider>
  )[adapterType];
}
export function AiConnectionField({
  companyId,
  agentId,
  agentName,
  adapterType,
  model,
  value,
  onChange,
  environmentId,
  legacy = false,
  readOnly = false,
  preferAdvanced = false,
  routerAdapterType,
  onUseHarnessAuth,
}: {
  companyId: string;
  agentId?: string;
  agentName: string;
  adapterType: string;
  model?: string;
  value?: AiRuntimeConnectionBinding;
  onChange: (binding: AiRuntimeConnectionBinding) => void;
  environmentId?: string;
  legacy?: boolean;
  readOnly?: boolean;
  preferAdvanced?: boolean;
  routerAdapterType?: string;
  onUseHarnessAuth?: () => void;
}) {
  const multiProviderHarness = adapterType === "pi_local" || adapterType === "opencode_local";
  const supportedMultiProviders = adapterType === "opencode_local"
    ? ["anthropic", "openai", "google", "openrouter", "xai"]
    : ["anthropic", "openai", "google", "openrouter"];
  const modelProvider = multiProviderHarness ? model?.split("/")[0] : undefined;
  const provider = multiProviderHarness && supportedMultiProviders.includes(modelProvider ?? "")
    ? modelProvider as AiProvider
    : multiProviderHarness && value && value.mode !== "router" ? value.provider : aiProviderForAdapter(adapterType);
  const returnFocus = useRef<HTMLElement | null>(null);
  const restoreFocus = (event: Event) => { event.preventDefault(); returnFocus.current?.focus(); };
  const [adopting, setAdopting] = useState(false);
  const [pendingAdoption, setPendingAdoption] = useState<AiRuntimeConnectionBinding>();
  const [connecting, setConnecting] = useState(false);
  const [advancedSetup, setAdvancedSetup] = useState(false);
  const viewGeneration = useRef(0);
  const generation = viewGeneration.current;
  const showSetup = (advanced: boolean) => {
    viewGeneration.current++;
    setAdvancedSetup(advanced);
  };
  const closeConnection = () => {
    viewGeneration.current++;
    setConnecting(false);
  };
  const [reconnecting, setReconnecting] = useState<AiManagedConnectionSummary>();
  const [allAgents, setAllAgents] = useState(true);
  const [savedAccount, setSavedAccount] = useState<{ connectionId: string; grantId: string; method: AiAuthMethod }>();
  const changeBinding = (next: AiRuntimeConnectionBinding) => {
    if (legacy && !value) { if (!connecting) returnFocus.current = document.activeElement as HTMLElement; setPendingAdoption(next); }
    else onChange(next);
  };
  const client = useQueryClient();
  const accounts = useQuery({
    queryKey: ["ai-connections", companyId, agentId],
    queryFn: () => aiConnectionsApi.list(companyId, agentId),
    enabled: Boolean(provider),
  });
  const accountsView = useQueryView(accounts);
  const personalDefault = accounts.data?.connections.find((account) => account.provider === provider && account.isDefault && account.ownership === "personal" && account.ownerUserId === accounts.data.currentUserId);
  const pendingAccount = pendingAdoption?.mode === "responsible_user"
    ? personalDefault
    : pendingAdoption && pendingAdoption.mode !== "router"
      ? accounts.data?.connections.find(account => account.id === pendingAdoption.connectionId && account.grantId === pendingAdoption.grantId)
      : undefined;
  const selectDefault = useMutation({
    mutationFn: async (result: NonNullable<typeof savedAccount>) => {
      // Reconnect retains the existing default and its access. A new account
      // must be selected explicitly before a responsible-user binding uses it.
      if (!reconnecting) await aiConnectionsApi.setDefault(companyId, result.grantId);
      return result;
    },
    onSuccess: async (result) => {
      await client.invalidateQueries({ queryKey: ["ai-connections", companyId] });
      changeBinding({ provider: provider!, method: result.method, mode: "responsible_user" });
      closeConnection();
    },
  });
  const openConnection = (reconnect?: AiManagedConnectionSummary) => {
    returnFocus.current = document.activeElement as HTMLElement;
    setReconnecting(reconnect);
    showSetup(!reconnect && (preferAdvanced || provider === "openrouter"));
    setAllAgents(accounts.data?.canManageConnections ?? false);
    setSavedAccount(undefined);
    selectDefault.reset();
    setConnecting(true);
  };
  const apiKeyOnlyHarness = adapterType === "pi_local" || adapterType === "opencode_local";
  const method: AiAuthMethod = apiKeyOnlyHarness
    ? "api_key"
    : (value && value.mode !== "router" && value.mode !== "responsible_user" ? value.method : undefined)
      ?? accounts.data?.connections.find((account) => account.provider === provider && account.isDefault)?.method
      ?? (provider === "openrouter" || provider === "google" || provider === "github" ? "api_key" : "subscription");
  const compatiblePools = agentId ? accounts.data?.pools?.filter(pool => pool.enabled && pool.members.some(member => isAiConnectionCompatible(member.binding, routerAdapterType ?? adapterType, member.profile.model, member.profile.provider, member.profile.acpxAgent))) ?? [] : [];
  if (!provider) return null;
  if (legacy && !value && !adopting)
    return (
      <AiConnectionLegacyNotice
        readOnly={readOnly}
        onAdopt={() => setAdopting(true)}
      />
    );
  return (
    <div className="space-y-4">
      {value && value.mode !== "router" && !isAiConnectionCompatibleForSelection(value, adapterType, model) && (
        <p role="alert" className="text-sm text-destructive">
          This connection does not support the current harness and model. Choose
          a compatible connection before saving.
        </p>
      )}
      {(compatiblePools.length > 0 || value?.mode === "router") && <label className="block space-y-1 text-sm">
        AI connection
        <select className={cn("block w-full rounded-md border bg-background px-3 py-2", ANALYTICS_MASK_CLASS)} disabled={readOnly} value={value?.mode === "router" ? value.connectionId : ""} onChange={event => {
          if (event.target.value) changeBinding({ mode: "router", connectionId: event.target.value });
          else changeBinding({ mode: "responsible_user", provider, method });
        }}>
          <option value="">Individual account</option>
          {compatiblePools.map(pool => <option key={pool.id} value={pool.id}>{pool.name} · Experimental pool</option>)}
          {value?.mode === "router" && !compatiblePools.some(pool => pool.id === value.connectionId) && <option value={value.connectionId}>Pool unavailable — enable routing and the pool</option>}
        </select>
        {value?.mode === "router" && <span className="text-muted-foreground">New tasks rotate. Existing tasks keep their account.</span>}
      </label>}
      {value?.mode !== "router" && <AiConnectionSelect
        adapterType={adapterType}
        model={model}
        onUseHarnessAuth={onUseHarnessAuth}
        requirement={{ companyId, provider }}
        connections={accounts.data?.connections ?? []}
        value={value}
        currentUserId={accounts.data?.currentUserId ?? ""}
        agentId={agentId ?? ""}
        agentName={agentName}
        readOnly={readOnly}
        loading={accounts.isPending || accountsView.kind === "reconnecting"}
        error={accountsView.kind === "error" ? describeError(accounts.error).body : undefined}
        onChange={(binding) =>
          changeBinding(aiConnectionBindingSchema.parse(binding))
        }
        onConnect={() => openConnection()}
        onReconnect={(!value || value.mode === "responsible_user") && personalDefault && personalDefault.status !== "connected" ? () => openConnection(personalDefault) : undefined}
        onRetry={accountsView.retry}
      />}
      <Dialog
        open={Boolean(pendingAdoption)}
        onOpenChange={(open) => {
          if (!open) setPendingAdoption(undefined);
        }}
      >
        <DialogContent className={cn("max-h-(--sz-85vh) overflow-y-auto sm:max-w-2xl", ANALYTICS_MASK_CLASS)} onCloseAutoFocus={restoreFocus}>
          <DialogHeader>
            <DialogTitle className={ANALYTICS_MASK_CLASS}>{pendingAdoption?.mode === "router" ? `Use ${accounts.data?.pools?.find(pool => pool.id === pendingAdoption.connectionId)?.name ?? "this pool"}?` : `Adopt Connections for ${agentName}`}</DialogTitle>
            <DialogDescription>
              {pendingAdoption?.mode === "router" ? "Reset existing sessions that use an account outside this pool." : "Saving validates access to the selected connection. Existing sessions keep their account or require an explicit reset before adoption."}
            </DialogDescription>
          </DialogHeader>
          {pendingAdoption?.mode !== "router" && <p className={cn("text-sm", ANALYTICS_MASK_CLASS)}>
            {pendingAdoption?.mode === "responsible_user"
              ? `Responsible user’s default. For you: ${pendingAccount ? aiConnectionDisplayLabel(pendingAccount) : "Not connected"}. Other users use their own default.`
              : pendingAccount && aiConnectionDisplayLabel(pendingAccount)}
          </p>}
          {pendingAdoption?.mode !== "router" && <p className="text-xs text-muted-foreground">
            After adoption, missing credentials block execution. Previous
            authentication will not be used as a fallback.
          </p>}
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setPendingAdoption(undefined)}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (pendingAdoption) onChange(pendingAdoption);
                setPendingAdoption(undefined);
              }}
            >
              {pendingAdoption?.mode === "router" ? "Use pool" : "Use this binding when saved"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={connecting} onOpenChange={(open) => { if (!open && !selectDefault.isPending) closeConnection(); }}>
        <DialogContent className={cn("max-h-(--sz-85vh) overflow-y-auto scrollbar-none connect-account-dialog gap-6 p-6 sm:max-w-2xl sm:p-10", ANALYTICS_MASK_CLASS)} onCloseAutoFocus={restoreFocus}>
          <DialogHeader className="items-center gap-1 text-center sm:text-center">
            <DialogTitle className="text-2xl font-normal text-foreground">{reconnecting ? "Reconnect account" : "Connect account"}</DialogTitle>
            <DialogDescription className="text-base leading-relaxed">
              {advancedSetup ? "Choose a provider connection for this agent." : reconnecting ? "Sign in again to repair your current default account. Its agent access stays the same." : <>This account will become your default for this provider.<br />Your tasks will use it. Other users keep their own default.</>}
            </DialogDescription>
          </DialogHeader>
          <MotionConfig reducedMotion="user">
          <AccountDialogBody view={advancedSetup ? "advanced" : "account"}>
          {advancedSetup ? <AiProviderSetup
            providerGrid
            hideProviderHeading
            companyId={companyId} agentId={agentId} environmentId={environmentId}
            advancedOnly={preferAdvanced}
            initialProtocol={adapterType === "claude_local" ? "messages" : adapterType === "codex_local" ? "responses" : "chat"}
            onCancel={() => preferAdvanced ? closeConnection() : showSetup(false)}
            onComplete={binding => {
              if (generation !== viewGeneration.current) return;
              void client.invalidateQueries({ queryKey: ["ai-connections", companyId] });
              closeConnection();
              changeBinding(binding);
            }}
          /> : <>
          {savedAccount ? <div className="space-y-4">
            {selectDefault.error ? <>
              <p role="alert" className="text-sm text-destructive">{describeError(selectDefault.error).body}</p>
              <Button onClick={() => selectDefault.mutate(savedAccount)}>Retry default selection</Button>
            </> : <p role="status" className="text-sm text-muted-foreground">Selecting your default account…</p>}
          </div> :
          <AiConnectionCredentialStep
            defaultAccountDialog
            onOtherModels={reconnecting ? undefined : () => showSetup(true)}
            defaults={!reconnecting && <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={allAgents} disabled={!accounts.data?.canManageConnections} onCheckedChange={(checked) => setAllAgents(checked === true)} />
            Allow all agents in this company to use this account for my tasks
          </label>}
            advancedProviders={!reconnecting && provider !== "anthropic" && provider !== "openai" && <details>
              <summary className="cursor-pointer text-sm text-muted-foreground">Advanced providers</summary>
              <Button type="button" variant="ghost" onClick={() => showSetup(true)}>Choose another provider or gateway</Button>
            </details>}
            companyId={companyId}
            provider={provider}
            initialMethod={reconnecting?.method ?? method}
            fixedMethod={Boolean(reconnecting) || apiKeyOnlyHarness}
            connectionId={reconnecting?.id}
            name={reconnecting?.name ?? `My ${provider === "anthropic" ? "Claude" : provider === "openai" ? "OpenAI" : provider === "xai" ? "Grok" : provider === "google" ? "Antigravity" : provider === "github" ? "GitHub Copilot" : "OpenRouter"} ${method === "subscription" ? "subscription" : "API"}`}
            ownership="personal"
            agentIds={agentId ? [agentId] : []}
            allAgents={allAgents}
            environmentId={environmentId}
            loginAgentId={agentId}
            onCancel={() => closeConnection()}
            onComplete={(result) => {
              if (generation !== viewGeneration.current) return;
              setSavedAccount(result);
              selectDefault.mutate(result);
            }}
          />}

          </>}
          </AccountDialogBody>
          </MotionConfig>
        </DialogContent>
      </Dialog>
    </div>
  );
}

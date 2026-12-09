import { useLoginAttemptHost } from "../../lib/agent-computer-login";
import { healthApi } from "@/api/health";
import { aiConnectionsApi } from "@/api/ai-connections";
import { useLocalAiLogin } from "../ai-connections/useLocalAiLogin";
import type { AiConnectionBinding, AiConnectionLoginIntent } from "@paperclipai/shared";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Cable, Loader2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { motion } from "motion/react";
import {
  SavedProviderKeySelect,
  useSavedProviderKeys,
} from "../onboarding/SavedProviderKeySelect";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "@/lib/queryKeys";
import { AdapterLoginPanel } from "../AgentConfigForm";
import { AdapterMark } from "./AgentBasicsDialog";
import {
  LocalProviderLoginInstructions,
  OnboardingSignInMark,
  ProviderSubscriptionCard,
  OnboardingCardField,
  OnboardingLoginCard,
  useLocalLoginPrimaryAction,
} from "../AdapterLoginChrome";
import { Button } from "../ui/button";
import { ModelSourceMark } from "../onboarding/ModelSourceMark";
import { ModelSourceTiles, otherModelsTile, type ModelConnectionMode } from "../onboarding/ModelSourceTiles";
import { useQueryView } from "../QueryView";
import { CredentialModeLink } from "../onboarding/CredentialModeLink";
import { FooterNav } from "../onboarding/FooterNav";
import { MAKE_ROOM, CARD_ENTER } from "../onboarding/onboarding-motion";
import { buildFixedClaudeOAuthBinding } from "../environment-variables-editor/model";
import type { EnvBinding } from "@paperclipai/shared";

export type ProviderConnection = {
  env: Record<string, EnvBinding>;
  aiConnection?: AiConnectionBinding;
  /** Kept in memory until the user finishes setup. */
  credentials?: Record<string, string>;
  storedSessionId?: string;
  applyStoredClaudeLogin?: boolean;
};
export function AgentProviderConnection({
  companyId,
  adapterType,
  environmentId: candidateId,
  canLogin: candidateCanLogin,
  requiresAgent: candidateRequiresAgent = false,
  agentId: candidateAgentId,
  loginHostPending: candidatePending = false,
  localEnvironment = false,
  onConnected,
  onDraftChanged,
  onBack,
  testConnection,
  testConnectionPending = false,
  testError,
  managedAccount,
  advancedConnection,
}: {
  companyId: string;
  adapterType: "claude_local" | "codex_local" | "grok_local" | "agy_local" | "antigravity_runtime";
  environmentId: string | null;
  canLogin: boolean;
  requiresAgent?: boolean;
  agentId?: string;
  loginHostPending?: boolean;
  localEnvironment?: boolean;
  onConnected: (connection: ProviderConnection) => void;
  onDraftChanged?: () => void;
  onBack: () => void;
  testConnection: (connection: ProviderConnection) => Promise<boolean>;
  testConnectionPending?: boolean;
  testError?: string | null;
  advancedConnection?: { content: ReactNode; value?: AiConnectionBinding };
  /** Connections supplies its access intent; presentation and login controllers stay shared. */
  managedAccount?: {
    defaultAccountDialog?: boolean;
    /** The Plugins connect page shares the dialog's inline sign-in card. */
    connectPage?: boolean;
    providerDialog?: boolean;
    accessSettings?: ReactNode;
    preparingEnvironment?: boolean;
    draft?: {
      method: "subscription" | "api";
      setMethod: (method: "subscription" | "api") => void;
      apiKey: string;
      setApiKey: (key: string) => void;
    };
    onOtherModels?: () => void;
    accountFields?: ReactNode;
    advancedProviders?: ReactNode;
    intent: AiConnectionLoginIntent;
    nameForMethod?: (method: "subscription" | "api_key") => string;
    initialMethod?: "subscription" | "api_key";
    fixedMethod?: boolean;
    disabled?: boolean;
    onComplete: (result: { connectionId: string; grantId: string; method: "subscription" | "api_key" }) => void;
  };
}) {
  const needsHealth = localEnvironment || adapterType === "antigravity_runtime";
  const health = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get, enabled: needsHealth });
  // Read health through the shared view: a transient failure keeps the saved
  // local-login path usable, and a no-data failure shows readable copy.

  const healthView = useQueryView(health);
  const localAiLoginSupported = Boolean(health.data?.localAiLoginSupported ?? health.data?.deploymentMode === "local_trusted");
  const hostedGoogleAiLoginSupported = Boolean(health.data?.hostedGoogleAiLoginSupported);
  const canUseLocalLogin = adapterType === "antigravity_runtime"
    ? (hostedGoogleAiLoginSupported || (localEnvironment && localAiLoginSupported))
    : (localEnvironment && localAiLoginSupported);
  // Keep the loopback redirect paste option available whenever relay sign-in is
  // supported, including private/trusted-host servers where `localAiLoginSupported`
  // is true but the user's browser may be on another machine.
  const googleHostedRedirect: boolean | "optional" = adapterType === "antigravity_runtime" && hostedGoogleAiLoginSupported
    ? (localAiLoginSupported ? "optional" : true)
    : false;
  const epoch = useRef(0);
  useEffect(
    () => () => {
      epoch.current++;
    },
    [],
  );
  const cancel = () => {
    epoch.current++;
    setBusy(false);
    setOpened(false);
    setAuthorizationUrl(null);
    setLoginPhase("preparing");
    setLoginRequested(false);
  };
  const [localMethodChoice, setLocalMethod] = useState<"subscription" | "api" | null>(managedAccount?.initialMethod === "api_key" ? "api" : managedAccount ? "subscription" : null);
  const methodChoice = managedAccount?.draft?.method ?? localMethodChoice;
  const setMethod = managedAccount?.draft?.setMethod ?? setLocalMethod;
  const [advanced, setAdvanced] = useState(false);
  // Connections already selected the provider before showing this step.
  const [opened, setOpened] = useState(Boolean(advancedConnection || managedAccount));
  const [loginRequested, setLoginRequested] = useState(false);
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const [loginPhase, setLoginPhase] = useState<"preparing" | "ready" | "waiting" | "connecting">("preparing");
  const phaseBeforeSubmit = useRef<"ready" | "waiting">("ready");
  const [localKey, setLocalKey] = useState("");
  const apiKey = managedAccount?.draft?.apiKey ?? localKey;
  const setApiKey = managedAccount?.draft?.setApiKey ?? setLocalKey;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [storedConnection, setStoredConnection] =
    useState<ProviderConnection | null>(null);
  const provider = adapterType === "antigravity_runtime" ? "Antigravity" : adapterType === "claude_local" ? "Claude" : adapterType === "grok_local" ? "Grok" : adapterType === "agy_local" ? "Antigravity" : "OpenAI";
  const envKey =
    adapterType === "antigravity_runtime" ? "GEMINI_API_KEY" : adapterType === "claude_local" ? "ANTHROPIC_API_KEY" : adapterType === "grok_local" ? "XAI_API_KEY" : adapterType === "agy_local" ? "GEMINI_API_KEY" : "OPENAI_API_KEY";
  const aiProvider = adapterType === "antigravity_runtime" ? "google" : adapterType === "claude_local" ? "anthropic" : adapterType === "grok_local" ? "xai" : adapterType === "agy_local" ? "antigravity" : "openai";
  const availableKeys = useSavedProviderKeys(companyId, envKey, true, aiProvider);
  // Add/reconnect creates the requested account, never copies a saved account's
  // credential or silently changes its ownership. Agent setup retains reuse.
  const savedKeys = managedAccount
    ? { ...availableKeys, options: [], subscriptions: [], loading: false }
    : availableKeys;
  const [subscriptionId, setSubscriptionId] = useState<string | null>(null);
  const savedSubscription =
    savedKeys.subscriptions.length
      ? savedKeys.subscriptions.find(
          (option) =>
            option.id === (subscriptionId ?? savedKeys.subscriptions[0]?.id),
        )
      : undefined;
  const [selectedKeyId, setSelectedKeyId] = useState<string | null>(null);
  const selectedKey = savedKeys.options.find(
    (option) => option.id === (selectedKeyId ?? savedKeys.options[0]?.id),
  );
  const storedLogin = managedAccount
    ? { ...savedKeys.storedLogin, data: undefined, isPending: false, isError: false }
    : savedKeys.storedLogin;
  // Read the saved-login status through the shared view: cached results stay
  // visible during a transient refetch failure,and a no-data failure shows copy.

  const storedLoginView = useQueryView(storedLogin);
  const savedManagedAccount = useRef<{ connectionId: string; grantId: string } | null>(null);
  const method = methodChoice ?? (
    (savedKeys.subscriptions.length > 0 || (adapterType === "claude_local" && !savedSubscription && storedLogin.data))
      ? "subscription" : savedKeys.options.length ? "api" : "subscription"
  );
  const host = useLoginAttemptHost(
    JSON.stringify([companyId, adapterType]),
    opened && !advanced && method === "subscription" && !storedConnection,
    !savedKeys.loading && !savedSubscription && !storedLogin.data && !managedAccount?.preparingEnvironment &&
      (!candidateRequiresAgent || Boolean(candidateAgentId) || loginRequested),
    { environmentId: candidateId, canLogin: candidateCanLogin, requiresAgent: candidateRequiresAgent, agentId: candidateAgentId, ready: !candidatePending },
  );
  const { environmentId, canLogin, requiresAgent, agentId } = host;
  const loginHostPending = !host.ready;
  const automaticComputer = requiresAgent && !agentId;
  const awaitingLoginRequest = automaticComputer && !loginRequested;
  const authMethod = method === "api" ? "api_key" : "subscription";
  // Reconnect preserves an account's method. Choosing another method creates
  // an account for the same provider; the task host selects it after sign-in.
  const reconnecting = managedAccount?.intent.connectionId && (
    managedAccount.fixedMethod !== false || managedAccount.initialMethod === authMethod
  );
  const managedIntent: AiConnectionLoginIntent | undefined = managedAccount ? {
    ...managedAccount.intent,
    connectionId: reconnecting ? managedAccount.intent.connectionId : undefined,
    name: reconnecting
      ? managedAccount.intent.name
      : managedAccount.nameForMethod?.(authMethod) ?? managedAccount.intent.name,
  } : undefined;
  const localLogin = useLocalAiLogin(companyId, managedIntent ?? {
    provider: aiProvider, method: "subscription", name: `My ${provider} subscription`,
    ownership: "personal", agentIds: [], allAgents: true,
  }, !advanced && canUseLocalLogin && method === "subscription" && !savedSubscription && !storedLogin.data,
  );
  const auth = useQuery({
    queryKey: queryKeys.agents.authSignal(
      companyId,
      adapterType,
      environmentId,
    ),
    queryFn: () =>
      agentsApi.getAdapterAuthSignal(
        companyId,
        adapterType,
        environmentId ?? undefined,
      ),
    enabled: !managedAccount && !advanced && adapterType !== "antigravity_runtime",
  });
  async function connect() {
    if (busy || testConnectionPending || managedAccount?.disabled) return;
    const run = ++epoch.current;
    setBusy(true);
    setError(null);
    try {
      if (managedAccount && managedIntent) {
        if (method === "subscription" && !canUseLocalLogin) return;
        const result = savedManagedAccount.current ?? await (method === "api"
          ? aiConnectionsApi.create(companyId, { ...managedIntent, method: "api_key", apiKey: apiKey.trim() })
          : localLogin.connect(managedIntent));
        savedManagedAccount.current = result;
        setApiKey("");
        if (run === epoch.current) managedAccount.onComplete({ ...result, method: method === "api" ? "api_key" : "subscription" });
        return;
      }
      let connection: ProviderConnection =
        method === "api"
          ? selectedKey
            ? selectedKey.aiConnection ? { env: {}, aiConnection: selectedKey.aiConnection } : { env: { [envKey]: selectedKey.binding } }
            : (storedConnection ?? {
                env: {},
                credentials: { [envKey]: apiKey.trim() },
              })
          : {
              ...(savedSubscription?.aiConnection ? { aiConnection: savedSubscription.aiConnection } : {}),
              env: savedSubscription?.binding
                ? { CODEX_HOME: savedSubscription.binding }
                : {},
              ...(adapterType === "claude_local" && !savedSubscription && storedLogin.data
                ? {
                    env: buildFixedClaudeOAuthBinding(),
                    applyStoredClaudeLogin: true,
                  }
                : {}),
            };
      if (method === "subscription" && canUseLocalLogin && !savedSubscription && !storedLogin.data) {
        savedManagedAccount.current ??= await localLogin.connect();
        connection = { env: {}, aiConnection: { provider: aiProvider, method: "subscription", mode: "responsible_user" } };
      }
      if (connection.credentials) {
        await aiConnectionsApi.create(companyId, { provider: aiProvider, method: "api_key", name: `My ${provider} API`, ownership: "personal", apiKey: connection.credentials[envKey], agentIds: [], allAgents: true });
        connection = { env: {}, aiConnection: { provider: aiProvider, method: "api_key", mode: "responsible_user" } };
      }
      if (run !== epoch.current) return;
      if (method === "api") {
        setApiKey("");
        if (!selectedKey) setStoredConnection(connection);
      }
      const connected = await testConnection(connection);
      if (run !== epoch.current) return;
      if (connected) onConnected(connection);
      else
        setError(
          "The provider did not respond. Check the connection and try again.",
        );
    } catch (cause) {
      if (run !== epoch.current) return;
      if (managedAccount) setApiKey("");
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not connect to the provider.",
      );
    } finally {
      if (run === epoch.current) setBusy(false);
    }
  }
  const needsLogin =
    method === "subscription" &&
    canLogin && adapterType !== "antigravity_runtime" &&
    environmentId &&
    !savedSubscription &&
    !savedKeys.loading &&
    !storedLogin.data &&
    (Boolean(managedAccount) || auth.data?.status !== "present" || subscriptionId === "");
  const localLoginPrimary = useLocalLoginPrimaryAction({
    enabled: opened && !advanced && !needsLogin && method === "subscription" && canUseLocalLogin && !savedSubscription && !storedLogin.data,
    adapterType,
    login: localLogin,
    onBeforeRetry: () => setError(null),
  });
  const localLoginAction = localLoginPrimary.action;
  const wizardCard = managedAccount?.defaultAccountDialog || managedAccount?.connectPage;
  const inlineLogin = Boolean((wizardCard || managedAccount?.providerDialog) && opened && method === "subscription");
  const localReady = inlineLogin && !needsLogin && canUseLocalLogin && localLogin.status === "ready";
  const autoSaved = useRef(false);
  useEffect(() => {
    if (!localReady) {
      autoSaved.current = false;
    } else if (!managedAccount?.disabled && !autoSaved.current) {
      autoSaved.current = true;
      void connect();
    }
  }, [localReady, managedAccount?.disabled, connect]);
  const providerMark = (wizardCard || managedAccount?.providerDialog) && (adapterType === "claude_local" || adapterType === "codex_local")
    ? <ModelSourceMark type={adapterType} Fallback={Loader2} />
    : <AdapterMark type={adapterType} className={managedAccount?.providerDialog ? "size-full" : undefined} />;
  const signInMark = adapterType === "claude_local" || adapterType === "codex_local" ? providerMark : (
    <span className="grid size-full place-items-center">
      {adapterType === "grok_local"
        ? <span className="size-(--sz-22px)"><ModelSourceMark type={adapterType} Fallback={Loader2} /></span>
        : <AdapterMark type={adapterType} className="size-5" />}
    </span>
  );
  const switchMode = (next: ModelConnectionMode) => {
    if (advancedConnection && next === (advanced ? "advanced" : method)) return;
    onDraftChanged?.();
    cancel();
    localLoginPrimary.resetSubmitting();
    setAdvanced(next === "advanced");
    setOpened(advancedConnection ? true : opened);
    savedManagedAccount.current = null;
    if (next !== "advanced") setMethod(next);
    setApiKey("");
    setStoredConnection(null);
    setError(null);
  };
  return (
    <div className="min-w-0 max-w-full">
      <ModelSourceTiles
        animateLayout={!wizardCard && !managedAccount?.providerDialog}
        label={advancedConnection ? "Connection type" : "Connect your model provider"}
        sources={advancedConnection ? [
          { id: "subscription", label: provider, icon: providerMark, credentialMode: "subscription" },
          { id: "api", label: provider, icon: providerMark, credentialMode: "api" },
          { id: "advanced", label: "Advanced", icon: <Cable className="size-6 text-muted-foreground" />, credentialMode: "advanced" },
        ] : [
          {
            id: adapterType,
            label: provider,
            icon: providerMark,
          },
          ...(managedAccount?.onOtherModels ? [otherModelsTile] : []),
        ]}
        mode={advanced ? "advanced" : method}
        selectedId={advancedConnection ? (advanced ? "advanced" : method) : opened ? adapterType : null}
        collapsed={!managedAccount?.providerDialog && !wizardCard && !advancedConnection && opened}
        onSelect={id => {
          if (id === "other") { managedAccount?.onOtherModels?.(); return; }
          if (managedAccount?.disabled) return;
          if (advancedConnection) switchMode(id as ModelConnectionMode);
          else setOpened(true);
        }}
      />
      {!advancedConnection && (!opened || managedAccount) && !managedAccount?.fixedMethod && (
        <div className="-ml-3 mt-1">
          <CredentialModeLink mode={method} onChange={switchMode} />
        </div>
      )}
      {managedAccount?.accountFields && <div className="mt-6 grid gap-6">{managedAccount.accountFields}</div>}
      {advanced && advancedConnection ? <>
        <div className="pt-5">{advancedConnection.content}</div>
        <FooterNav
          onBack={onBack}
          primaryLabel="Use connection"
          primaryDisabled={!advancedConnection.value}
          onPrimary={() => {
            if (advancedConnection.value) onConnected({ env: {}, aiConnection: advancedConnection.value });
          }}
        />
      </> : <>
      {!opened && savedKeys.options.length > 0 && (
        <p className="mt-2 text-sm text-muted-foreground">
          {savedKeys.options.length} saved API{" "}
          {savedKeys.options.length === 1 ? "key available" : "keys available"}.
        </p>
      )}
      {method === "subscription" &&
        savedKeys.subscriptions.length > 0 && (
          <div className={advancedConnection ? "pt-5" : undefined}>
            <SavedProviderKeySelect
              options={savedKeys.subscriptions}
              value={savedSubscription?.id ?? ""}
              onChange={(id) => { onDraftChanged?.(); setSubscriptionId(id); }}
              loading={false}
              error={false}
              kind="subscription"
              disabled={busy}
            />
          </div>
        )}
      <OnboardingSignInMark.Provider value={inlineLogin ? signInMark : null}>
      <motion.div
        initial={false}
        animate={{ height: opened ? "auto" : 0, opacity: opened ? 1 : 0 }}
        transition={{ height: MAKE_ROOM, opacity: CARD_ENTER }}
        className="overflow-hidden"
      >
        {opened && (
          <div className="pt-5">
            {method === "api" ? (
              <OnboardingLoginCard
                revealTogether={wizardCard}
                instruction={wizardCard ? <span className="grid gap-1">
                  <span>Provide your {provider} API key to connect.</span>
                  {managedAccount?.defaultAccountDialog && <span>This will be your default {provider} account.</span>}
                </span> :
                  savedKeys.options.length
                    ? "Choose a saved API key or enter a new one"
                    : `Provide your ${provider} API key to connect`
                }
              >
                <SavedProviderKeySelect
                  {...savedKeys}
                  value={selectedKey?.id ?? ""}
                  disabled={busy}
                  onChange={(id) => {
                    onDraftChanged?.();
                    setSelectedKeyId(id);
                    setApiKey("");
                    setStoredConnection(null);
                    setError(null);
                  }}
                />
                {!selectedKey && (
                  <OnboardingCardField
                    label="API key"
                    masked
                    autoFocus
                    value={apiKey}
                    placeholder={
                      storedConnection
                        ? "Key entered. Retry the connection."
                        : "Enter API key here"
                    }
                    onChange={(value) => {
                      onDraftChanged?.();
                      setSelectedKeyId("");
                      setApiKey(value);
                      setStoredConnection(null);
                    }}
                    onSubmit={() => void connect()}
                    disabled={busy}
                  />
                )}
              </OnboardingLoginCard>
            ) : needsLogin && loginHostPending ? (
              <p role="status" className="text-sm text-muted-foreground">
                Sign-in starts when your agent's computer is ready.
              </p>
            ) : inlineLogin && (managedAccount?.preparingEnvironment || (needsHealth && health.isPending && !needsLogin) ||
                (canUseLocalLogin && !needsLogin && !localLogin.error && localLogin.status !== "expired" && !localReady &&
                  (localLogin.preparing || !localLogin.authorizationUrl))) ? (
              <ProviderSubscriptionCard loading providerName={provider}
                mode={adapterType === "claude_local" ? "submitted_code" : "displayed_code"}>
                {null}
              </ProviderSubscriptionCard>
            ) : inlineLogin && needsLogin && awaitingLoginRequest ? (
              <OnboardingLoginCard revealTogether instruction={`Connect your ${provider} subscription.`}>
                <Button type="button" disabled={managedAccount?.disabled} className="w-fit gap-1 rounded-full py-0 pl-3 pr-6"
                  onClick={() => setLoginRequested(true)}>
                  <span className="size-(--sz-30px) shrink-0">{signInMark}</span>Prepare sign-in
                </Button>
              </OnboardingLoginCard>
            ) : needsLogin ? !awaitingLoginRequest && (
              <AdapterLoginPanel
                requiresAgent={requiresAgent}
                agentId={agentId}
                companyId={companyId}
                adapterType={adapterType}
                environmentId={environmentId}
                chrome="onboarding"
                aiConnection={managedIntent ?? { provider: aiProvider, method: "subscription", name: `My ${provider} subscription`, ownership: "personal", agentIds: [], allAgents: true }}
                autoStart
                onStored={() => {}}
                onPromptReady={(url) => {
                  setAuthorizationUrl(url);
                  setLoginPhase((phase) => url ? (phase === "preparing" ? "ready" : phase) : "preparing");
                }}
                onCodeSubmitted={() => {
                  phaseBeforeSubmit.current = loginPhase === "waiting" ? "waiting" : "ready";
                  setLoginPhase("connecting");
                }}
                onSubmitFailed={() => {
                  setLoginPhase((phase) => phase === "connecting" ? phaseBeforeSubmit.current : phase);
                }}
                onConnected={(sessionId) => {
                  if (managedAccount) {
                    if (!sessionId) { setError("The login did not return a saved connection. Try again."); return; }
                    const run = epoch.current;
                    setLoginPhase("connecting");
                    void aiConnectionsApi.loginResult(companyId, sessionId).then((result) => {
                      if (run === epoch.current) managedAccount.onComplete({ ...result, method: "subscription" });
                    }).catch(() => {
                      if (run !== epoch.current) return;
                      setLoginPhase("ready");
                      setError("Could not retrieve the saved connection. Go back and retry.");
                    });
                    return;
                  }
                  const connection: ProviderConnection = { env: {}, aiConnection: { provider: aiProvider, method: "subscription", mode: "responsible_user" } };
                  setStoredConnection(connection);
                  onConnected(connection);
                }}
              />
            ) : savedSubscription ? null : localReady ? (
              <p role="status" className="text-sm text-muted-foreground">
                {error ? "Retry saving your connected account." : "Saving your connected account…"}
              </p>
            ) : canUseLocalLogin && !storedLogin.data ? (
              <LocalProviderLoginInstructions
                adapterType={adapterType}
                hostedRedirect={googleHostedRedirect}
                {...localLoginPrimary.instructionsProps}
                login={{ ...localLogin, retry: () => { setError(null); localLogin.retry(); } }}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                {storedLogin.data
                  ? "Use your saved Claude subscription for this agent."
                  : canLogin
                    ? "Use the existing provider connection for this environment."
                    : "This environment does not support browser sign-in. Connect with an API key instead."}
              </p>
            )}
          </div>
        )}
      </motion.div>
      </OnboardingSignInMark.Provider>
      {!managedAccount && method === "subscription" && storedLoginView.kind === "error" && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          Could not check your saved Claude subscription. Try again.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {testError ?? error}
        </p>
      )}
      {needsHealth && healthView.kind === "error" && (
        <p role="alert" className="mt-4 text-sm text-destructive">Could not prepare sign-in. Reload this page to try again.</p>
      )}
      {managedAccount?.accessSettings && <div className="mt-6">{managedAccount.accessSettings}</div>}
      {managedAccount?.advancedProviders && <div className="pt-2">{managedAccount.advancedProviders}</div>}
      {(!inlineLogin || (localReady && error)) && <FooterNav
        onBack={managedAccount?.onOtherModels || wizardCard || managedAccount?.providerDialog ? undefined : () => {
          if (opened && !advancedConnection) {
            localLoginPrimary.resetSubmitting();
            cancel();
            if (managedAccount?.providerDialog) onBack();
          } else onBack();
        }}
        compact={Boolean(wizardCard)}
        primaryLabel={
          inlineLogin ? (localReady && error ? "Retry" : "Next") : opened && needsLogin
            ? loginPhase === "waiting" ? adapterType === "codex_local" ? "Waiting for auth…" : "Waiting for code"
              : loginPhase === "connecting" ? "Connecting"
              : automaticComputer && authorizationUrl ? `Continue to ${provider}` : `Sign in to ${provider}`
            : localLoginAction
              ? localLoginAction.label
            : busy
            ? "Connecting"
            : method === "subscription" &&
                (storedLogin.data || savedSubscription)
              ? "Use saved subscription"
              : method === "api" && selectedKey
                ? "Use saved API key"
                : "Connect"
        }
        primaryDisabled={
          (needsLogin ? loginHostPending : testConnectionPending) ||
          (inlineLogin && !(localReady && error)) || managedAccount?.disabled ||
          (Boolean(managedAccount) && method === "subscription" && !canLogin && !canUseLocalLogin) ||
          (needsHealth && health.isPending) ||
          (!managedAccount && adapterType !== "antigravity_runtime" && auth.isPending) ||
          savedKeys.loading ||
          (adapterType === "claude_local" && storedLogin.isPending) ||
          // The saved-subscription chooser renders outside the opened section,
          // so reusing the visible choice must not wait for a tile click.
          (!opened && !(method === "subscription" && savedSubscription)) ||
          (localLoginAction
            ? localLoginAction.disabled
            : localLogin.preparing || Boolean(localLogin.error) ||
              (method === "subscription" && canUseLocalLogin && !savedSubscription && !storedLogin.data && localLogin.status !== "ready")) ||
          (Boolean(needsLogin) && !awaitingLoginRequest && (!authorizationUrl || loginPhase !== "ready")) ||
          (method === "api" &&
            !apiKey.trim() &&
            !storedConnection &&
            !selectedKey)
        }
        loading={busy}
        loadingLabel={inlineLogin ? "Next" : undefined}
        primaryIcon={
          inlineLogin ? "arrow" : opened && needsLogin && !awaitingLoginRequest
            ? loginPhase === "ready" ? "none" : "spinner"
            : localLoginAction
              ? localLoginAction.icon
              : undefined
        }
        onPrimary={() => {
          if (needsLogin) {
            if (awaitingLoginRequest) {
              setLoginRequested(true);
              return;
            }
            if (!authorizationUrl || loginPhase !== "ready") return;
            window.open(authorizationUrl, "_blank", "noreferrer,noopener");
            setLoginPhase("waiting");
          } else if (localLoginPrimary.runPrimary()) {
            return;
          } else void connect();
        }}
      />}
      </>}
    </div>
  );
}

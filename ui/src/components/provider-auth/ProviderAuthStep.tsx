import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AiConnectionBinding,
  AiConnectionLoginIntent,
  AiProvider,
  EnvBinding,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { aiConnectionsApi } from "@/api/ai-connections";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { healthApi } from "@/api/health";
import { queryKeys } from "@/lib/queryKeys";
import { useLoginAttemptHost } from "@/lib/agent-computer-login";
import { normalizeApiKeyInput } from "@/lib/onboarding-login-helpers";
import { useLocalAiLogin } from "../ai-connections/useLocalAiLogin";
import { AdapterLoginPanel } from "../AgentConfigForm";
import {
  CONNECT_SOURCE_NAMES,
  LocalProviderLoginInstructions,
  OnboardingLoginCard,
  OnboardingSignInRetry,
  ProviderSubscriptionCard,
  useLocalLoginPrimaryAction,
} from "../AdapterLoginChrome";
import { buildFixedClaudeOAuthBinding } from "../environment-variables-editor/model";
import { CredentialModeLink } from "../onboarding/CredentialModeLink";
import { FooterNav, type FooterPrimaryIcon } from "../onboarding/FooterNav";
import { ModelSourceMark } from "../onboarding/ModelSourceMark";
import {
  ModelSourceTiles,
  otherModelsTile,
  type CredentialMode,
} from "../onboarding/ModelSourceTiles";
import {
  SavedProviderKeySelect,
  useSavedProviderKeys,
} from "../onboarding/SavedProviderKeySelect";
import { useQueryView } from "../QueryView";
import { Button } from "../ui/button";
import {
  cancelAdapterLoginSession,
  cancelPendingAdapterLogin,
  matchesAdapterLoginTarget,
} from "../useAdapterLoginCancellation";
import { useAdapterCapabilities } from "@/adapters/use-adapter-capabilities";
import {
  ProviderApiKeyField,
  type ProviderAuthAdapterType,
} from "./ProviderApiKeyField";

export type { ProviderAuthAdapterType } from "./ProviderApiKeyField";

export type ProviderConnection = {
  env: Record<string, EnvBinding>;
  aiConnection?: AiConnectionBinding;
  /** Kept in memory until the caller finishes setup. */
  credentials?: Record<string, string>;
  storedSessionId?: string;
  grantId?: string;
  applyStoredClaudeLogin?: boolean;
};

export type ProviderAuthPhase =
  | "idle"
  | "loading"
  | "ready"
  | "waiting"
  | "connecting";

export type ProviderAuthOAuthStage =
  | "started"
  | "auth_link_opened"
  | "code_submitted"
  | "connected"
  | "retried"
  | "abandoned";

const PROVIDER_META: Record<
  ProviderAuthAdapterType,
  { label: string; envKey: string; aiProvider: Extract<AiProvider, "anthropic" | "openai" | "xai" | "google"> }
> = {
  claude_local: { label: "Claude", envKey: "ANTHROPIC_API_KEY", aiProvider: "anthropic" },
  codex_local: { label: "OpenAI", envKey: "OPENAI_API_KEY", aiProvider: "openai" },
  grok_local: { label: "Grok", envKey: "XAI_API_KEY", aiProvider: "xai" },
  antigravity_runtime: { label: "Antigravity", envKey: "GEMINI_API_KEY", aiProvider: "google" },
};

export function providerMetaForAdapter(adapterType: ProviderAuthAdapterType) {
  return PROVIDER_META[adapterType];
}

export type ProviderAuthManagedAccount = {
  intent: AiConnectionLoginIntent;
  nameForMethod?: (method: "subscription" | "api_key") => string;
  onComplete: (result: {
    connectionId: string;
    grantId: string;
    method: "subscription" | "api_key";
  }) => void;
  onOtherModels?: () => void;
};

export interface ProviderAuthStepProps {
  companyId: string;
  adapterType: ProviderAuthAdapterType;
  environmentId: string | null;
  canLogin: boolean;
  requiresAgent?: boolean;
  agentId?: string;
  loginHostPending?: boolean;
  loginComputerError?: string | null;
  onRetryLoginComputer?: () => void;
  retryingLoginComputer?: boolean;
  localEnvironment?: boolean;
  preparingEnvironment?: boolean;
  /** Whether to query & render SavedProviderKeySelect (true for New Agent, false for Onboarding & Connections). */
  allowSavedCredentials?: boolean;
  /** Whether newly created credentials are promoted to the user's default account (true for Onboarding). */
  setAsDefaultOnCreate?: boolean;
  /** Lock auth method (e.g. reconnecting an existing Connections account). */
  fixedMethod?: boolean;
  initialMethod?: CredentialMode;
  controlledDraft?: {
    method: CredentialMode;
    setMethod: (method: CredentialMode) => void;
    apiKey: string;
    setApiKey: (key: string) => void;
  };
  /** Optional provider header tiles (used in New Agent & Connections; Onboarding renders its own collapsible row). */
  showProviderHeader?: boolean;
  availableAdapterTypes?: ReadonlySet<string>;
  onSwitchProvider?: (target: ProviderAuthAdapterType) => void;
  /** Persisted Claude local-login session id across page reload (Onboarding). */
  openedClaudeSessionId?: string | null;
  onOpenedClaudeSessionIdChange?: (sessionId: string | null) => void;
  managedAccount?: ProviderAuthManagedAccount;
  /** Hide FooterNav while the inline subscription card owns the interaction (Connections dialogs). */
  hideFooterOnInlineSubscription?: boolean;
  hideBackButton?: boolean;
  compactFooter?: boolean;
  footerSecondaryAction?: ReactNode;
  disabled?: boolean;
  externalBusy?: boolean;
  externalProgressLabel?: string | null;
  externalError?: string | null;
  externalApiKeyRejected?: boolean;
  /** Optional slots for Connections / Onboarding / New Agent. */
  accountFields?: ReactNode;
  accessSettings?: ReactNode;
  advancedSlot?: ReactNode;
  apiCardOverride?: ReactNode;
  apiCardInstructionOverride?: ReactNode;
  diagnosticsSlot?: ReactNode;
  footerPrimaryOverride?: {
    label: string;
    icon?: FooterPrimaryIcon;
    disabled?: boolean;
    onClick: () => void;
  } | null;
  onConnected: (connection: ProviderConnection) => void | Promise<void>;
  onBack?: () => void;
  onDraftChanged?: () => void;
  onSessionCancelled?: (sessionId: string) => void;
  /** Telemetry & state sync callbacks. */
  onMethodChange?: (from: CredentialMode, to: CredentialMode) => void;
  onActiveMethodSync?: (method: CredentialMode) => void;
  onPhaseChange?: (phase: ProviderAuthPhase) => void;
  onOAuthEvent?: (stage: ProviderAuthOAuthStage, phase: ProviderAuthPhase) => void;
  onApiKeySubmitted?: (info: { usedSavedKey: boolean }) => void;
  onApiKeySaveFailed?: () => void;
  onLoginFailed?: () => void;
  onPrimarySubmitRef?: MutableRefObject<(() => void) | null>;
}

export function ProviderAuthStep({
  companyId,
  adapterType,
  environmentId: candidateId,
  canLogin: candidateCanLogin,
  requiresAgent: candidateRequiresAgent = false,
  agentId: candidateAgentId,
  loginHostPending: candidatePending = false,
  loginComputerError = null,
  onRetryLoginComputer,
  retryingLoginComputer = false,
  localEnvironment = false,
  preparingEnvironment = false,
  allowSavedCredentials = false,
  setAsDefaultOnCreate = false,
  fixedMethod = false,
  initialMethod,
  controlledDraft,
  showProviderHeader = true,
  availableAdapterTypes,
  onSwitchProvider,
  openedClaudeSessionId = null,
  onOpenedClaudeSessionIdChange,
  managedAccount,
  hideFooterOnInlineSubscription = false,
  hideBackButton = false,
  compactFooter = false,
  footerSecondaryAction,
  disabled: disabledByParent = false,
  externalBusy = false,
  externalProgressLabel = null,
  externalError = null,
  externalApiKeyRejected = false,
  accountFields,
  accessSettings,
  advancedSlot,
  apiCardOverride,
  apiCardInstructionOverride,
  diagnosticsSlot,
  footerPrimaryOverride = null,
  onConnected,
  onBack,
  onDraftChanged,
  onSessionCancelled,
  onMethodChange,
  onActiveMethodSync,
  onPhaseChange,
  onOAuthEvent,
  onApiKeySubmitted,
  onApiKeySaveFailed,
  onLoginFailed,
  onPrimarySubmitRef,
}: ProviderAuthStepProps) {
  const queryClient = useQueryClient();
  const getCapabilities = useAdapterCapabilities();
  const adapterCaps = getCapabilities(adapterType);
  const { label: provider, envKey, aiProvider } = PROVIDER_META[adapterType];

  const needsHealth = localEnvironment || adapterType === "antigravity_runtime";
  const health = useQuery({
    queryKey: queryKeys.health,
    queryFn: healthApi.get,
    enabled: needsHealth,
  });
  const healthView = useQueryView(health);
  const localAiLoginSupported = Boolean(
    health.data?.localAiLoginSupported ?? health.data?.deploymentMode === "local_trusted",
  );
  const hostedGoogleAiLoginSupported = Boolean(health.data?.hostedGoogleAiLoginSupported);
  const canUseLocalLogin =
    adapterType === "antigravity_runtime"
      ? hostedGoogleAiLoginSupported || (localEnvironment && localAiLoginSupported)
      : localEnvironment && localAiLoginSupported;
  const googleHostedRedirect: boolean | "optional" =
    adapterType === "antigravity_runtime" && hostedGoogleAiLoginSupported
      ? localAiLoginSupported
        ? "optional"
        : true
      : false;

  const epoch = useRef(0);
  useEffect(
    () => () => {
      epoch.current++;
    },
    [],
  );

  const [localMethodChoice, setLocalMethodChoice] = useState<CredentialMode | null>(
    initialMethod ?? (managedAccount ? "subscription" : null),
  );
  const methodChoice = controlledDraft?.method ?? localMethodChoice;
  const setMethodChoice = controlledDraft?.setMethod ?? setLocalMethodChoice;

  const [localApiKey, setLocalApiKey] = useState("");
  const apiKey = controlledDraft?.apiKey ?? localApiKey;
  const setApiKey = controlledDraft?.setApiKey ?? setLocalApiKey;
  const [apiKeyRejected, setApiKeyRejected] = useState(false);

  const [loginRequested, setLoginRequested] = useState(false);
  const [admittedLoginKey, setAdmittedLoginKey] = useState<string | null>(null);
  const [pendingRemoteConnection, setPendingRemoteConnection] = useState<{
    connection: ProviderConnection;
    run: number;
  } | null>(null);
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const [loginPhase, setLoginPhase] = useState<ProviderAuthPhase>("loading");
  const phaseBeforeSubmit = useRef<ProviderAuthPhase>("ready");
  const [retryLogin, setRetryLogin] = useState<(() => void) | null>(null);
  const [submitLoginCode, setSubmitLoginCode] = useState<(() => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [storedApiConnection, setStoredApiConnection] = useState<ProviderConnection | null>(null);
  const savedManagedAccount = useRef<{ connectionId: string; grantId: string } | null>(null);
  const lastConnectionRef = useRef<ProviderConnection | null>(null);
  const lastLocalAuthUrlRef = useRef<string | null>(null);
  const lastLocalErrorRef = useRef<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const prevAdapterTypeRef = useRef(adapterType);
  const preservingApiKeyOnSwitchRef = useRef(false);
  const cachedApiKeyStore = useRef<{
    key: string;
    companyId: string;
    envKey: string;
    grantId: string;
  } | null>(null);

  const availableKeys = useSavedProviderKeys(
    allowSavedCredentials && !managedAccount ? companyId : null,
    envKey,
    allowSavedCredentials && !managedAccount,
  );
  const savedKeys =
    allowSavedCredentials && !managedAccount
      ? availableKeys
      : {
          ...availableKeys,
          options: [],
          subscriptions: [],
          loading: false,
          error: false,
          storedLogin: {
            ...availableKeys.storedLogin,
            data: undefined,
            isPending: false,
            isError: false,
          },
        };

  const [subscriptionId, setSubscriptionId] = useState<string | null>(null);
  const savedSubscription =
    savedKeys.subscriptions.length > 0
      ? savedKeys.subscriptions.find(
          (option) => option.id === (subscriptionId ?? savedKeys.subscriptions[0]?.id),
        )
      : undefined;
  const [selectedKeyId, setSelectedKeyId] = useState<string | null>(null);
  const selectedKey = savedKeys.options.find(
    (option) => option.id === (selectedKeyId ?? savedKeys.options[0]?.id),
  );
  const storedLogin = savedKeys.storedLogin;
  const storedLoginView = useQueryView(storedLogin);

  // Smart default when saved credentials are enabled (New Agent):
  // saved subscription -> subscription; else saved API key -> api; else subscription.
  const method: CredentialMode =
    methodChoice ??
    (allowSavedCredentials &&
    !savedKeys.subscriptions.length &&
    !(adapterType === "claude_local" && storedLogin.data) &&
    savedKeys.options.length > 0
      ? "api"
      : "subscription");

  useEffect(() => {
    onActiveMethodSync?.(method);
  }, [method, onActiveMethodSync]);

  // Hiring with a saved subscription needs no login computer.
  const reusingSubscription = method === "subscription" && Boolean(savedSubscription);
  const disabled =
    disabledByParent || (allowSavedCredentials && preparingEnvironment && !reusingSubscription);

  const authMethod = method === "api" ? "api_key" : "subscription";
  const reconnecting =
    Boolean(managedAccount?.intent.connectionId) &&
    (fixedMethod || initialMethod === method);
  const managedIntent: AiConnectionLoginIntent | undefined = managedAccount
    ? {
        ...managedAccount.intent,
        connectionId: reconnecting ? managedAccount.intent.connectionId : undefined,
        name: reconnecting
          ? managedAccount.intent.name
          : managedAccount.nameForMethod?.(authMethod) ?? managedAccount.intent.name,
      }
    : undefined;
  const defaultSubscriptionIntent: AiConnectionLoginIntent = {
    provider: aiProvider,
    method: "subscription",
    name: `My ${CONNECT_SOURCE_NAMES[adapterType] ?? provider} subscription`,
    ownership: "personal",
    agentIds: [],
    allAgents: true,
  };
  const subscriptionIntent = managedIntent ?? defaultSubscriptionIntent;

  const host = useLoginAttemptHost(
    JSON.stringify([companyId, adapterType]),
    method === "subscription",
    !savedKeys.loading &&
      !savedSubscription &&
      !storedLogin.data &&
      !preparingEnvironment &&
      (!candidateRequiresAgent || Boolean(candidateAgentId) || loginRequested),
    {
      environmentId: candidateId,
      canLogin: candidateCanLogin,
      requiresAgent: candidateRequiresAgent,
      agentId: candidateAgentId,
      ready: !candidatePending,
    },
  );
  const { environmentId, canLogin, requiresAgent, agentId } = host;
  const loginHostPending = !host.ready;
  const automaticComputer = requiresAgent && !agentId;
  const awaitingLoginRequest = automaticComputer && !loginRequested;

  const auth = useQuery({
    queryKey: queryKeys.agents.authSignal(companyId, adapterType, environmentId),
    queryFn: () =>
      agentsApi.getAdapterAuthSignal(companyId, adapterType, environmentId ?? undefined),
    enabled:
      !managedAccount &&
      adapterType !== "antigravity_runtime" &&
      Boolean(companyId) &&
      method === "subscription" &&
      !savedKeys.loading &&
      !savedSubscription,
  });

  // Keep an in-flight OAuth panel mounted even if a live ai-connections refresh arrives
  // before the panel's status poll completes (prevents stranding the user on the chooser).
  const loginSessionActive = Boolean(authorizationUrl);
  const needsLogin = Boolean(
    method === "subscription" &&
      canLogin &&
      adapterType !== "antigravity_runtime" &&
      environmentId &&
      !savedKeys.loading &&
      (loginSessionActive ||
        (!savedSubscription &&
          !storedLogin.data &&
          (Boolean(managedAccount) ||
            !allowSavedCredentials ||
            auth.data?.status !== "present" ||
            subscriptionId === ""))),
  );

  // When a live ai-connections update brings in a newly created subscription while sign-in
  // was running with none saved (or after selecting "Sign in to another account"), continue
  // with that subscription automatically instead of forcing the user to pick it from a dropdown.
  const signingInForNewSub = useRef(false);
  const preExistingSubIds = useRef<Set<string>>(new Set());
  const handedOff = useRef(false);
  const hostAuthAutoConnected = useRef(false);

  // Reset per-provider state when adapterType changes without remounting.
  // When switching via ProviderApiKeyField's "Switch to <Provider>", preserve
  // the pasted key and keep the new-key input active.
  useEffect(() => {
    if (prevAdapterTypeRef.current === adapterType) return;
    prevAdapterTypeRef.current = adapterType;
    epoch.current++;
    savedManagedAccount.current = null;
    lastConnectionRef.current = null;
    lastLocalAuthUrlRef.current = null;
    lastLocalErrorRef.current = null;
    activeSessionIdRef.current = null;
    signingInForNewSub.current = false;
    handedOff.current = false;
    hostAuthAutoConnected.current = false;
    setAuthorizationUrl(null);
    setRetryLogin(null);
    setSubmitLoginCode(null);
    setLoginPhase("loading");
    setLoginRequested(false);
    setAdmittedLoginKey(null);
    setPendingRemoteConnection(null);
    setStoredApiConnection(null);
    setApiKeyRejected(false);
    setError(null);
    if (preservingApiKeyOnSwitchRef.current) {
      preservingApiKeyOnSwitchRef.current = false;
      setSelectedKeyId("");
      setMethodChoice("api");
    } else {
      setSelectedKeyId(null);
      setSubscriptionId(null);
      setApiKey("");
    }
  }, [adapterType, setApiKey, setMethodChoice]);
  const panelMountedForNewSub =
    !managedAccount &&
    method === "subscription" &&
    needsLogin &&
    !loginHostPending &&
    !awaitingLoginRequest &&
    !loginComputerError &&
    (savedKeys.subscriptions.length === 0 || subscriptionId === "");
  if (panelMountedForNewSub && !signingInForNewSub.current) {
    signingInForNewSub.current = true;
    preExistingSubIds.current = new Set(savedKeys.subscriptions.map((sub) => sub.id));
  }

  const localLogin = useLocalAiLogin(
    companyId,
    subscriptionIntent,
    !needsLogin &&
      !savedKeys.loading &&
      canUseLocalLogin &&
      method === "subscription" &&
      !savedSubscription &&
      !storedLogin.data &&
      !preparingEnvironment,
    adapterType === "claude_local" ? openedClaudeSessionId : null,
  );

  const localLoginPrimary = useLocalLoginPrimaryAction({
    enabled:
      !savedKeys.loading &&
      !needsLogin &&
      method === "subscription" &&
      canUseLocalLogin &&
      !savedSubscription &&
      !storedLogin.data,
    adapterType,
    login: localLogin,
    onBeforeRetry: () => {
      onOpenedClaudeSessionIdChange?.(null);
      setError(null);
    },
  });

  const activePhase: ProviderAuthPhase =
    method === "api"
      ? busy || externalBusy
        ? "connecting"
        : "ready"
      : needsLogin
        ? loginPhase
        : localLogin.status === "ready" || busy || externalBusy
          ? "connecting"
          : canUseLocalLogin && !savedSubscription && !storedLogin.data
            ? localLogin.preparing || !localLogin.authorizationUrl
              ? "loading"
              : "ready"
            : "ready";

  useEffect(() => {
    onPhaseChange?.(activePhase);
  }, [activePhase, onPhaseChange]);

  const cancelRunningSignIn = useCallback(
    (emitAbandon: boolean) => {
      if (emitAbandon && method === "subscription" && (needsLogin || canUseLocalLogin)) {
        onOAuthEvent?.("abandoned", activePhase);
      }
      epoch.current++;
      signingInForNewSub.current = false;
      handedOff.current = false;
      savedManagedAccount.current = null;
      lastConnectionRef.current = null;
      lastLocalAuthUrlRef.current = null;
      lastLocalErrorRef.current = null;
      onOpenedClaudeSessionIdChange?.(null);
      localLogin.cancel();
      localLoginPrimary.resetSubmitting();
      if (canLogin && environmentId && method === "subscription" && adapterType !== "antigravity_runtime") {
        const submittedCode = adapterCaps.login?.panelMode === "submitted_browser_code";
        const queryKeysToCancel = submittedCode
          ? [
              ["claude-setup-token-active-session", companyId],
              ["claude-setup-token-status", companyId],
              ["claude-setup-token-prompt", companyId],
            ]
          : [
              ["adapter-login-active-session", companyId, adapterType],
              ["adapter-login-status", companyId, adapterType],
            ];
        for (const queryKey of queryKeysToCancel) {
          void queryClient.cancelQueries({ queryKey });
        }
        void queryClient.cancelQueries({
          queryKey: queryKeys.agents.activeLoginSession(companyId, adapterType),
        });
        const activeSessionId = activeSessionIdRef.current;
        activeSessionIdRef.current = null;
        if (activeSessionId) {
          onSessionCancelled?.(activeSessionId);
          void cancelAdapterLoginSession(companyId, adapterType, submittedCode, activeSessionId);
        } else {
          void cancelPendingAdapterLogin(
            companyId,
            adapterType,
            submittedCode,
            { environmentId, aiConnection: subscriptionIntent },
          );
        }
      }
      setBusy(false);
      setAuthorizationUrl(null);
      setRetryLogin(null);
      setSubmitLoginCode(null);
      setLoginPhase("loading");
      setLoginRequested(false);
      setAdmittedLoginKey(null);
      setPendingRemoteConnection(null);
      setError(null);
    },
    [
      activePhase,
      adapterCaps.login?.panelMode,
      adapterType,
      canLogin,
      canUseLocalLogin,
      companyId,
      environmentId,
      localLogin,
      localLoginPrimary,
      method,
      needsLogin,
      onOAuthEvent,
      onOpenedClaudeSessionIdChange,
      onSessionCancelled,
      queryClient,
      subscriptionIntent,
    ],
  );

  // Resume active remote login session if the user reloaded mid-OAuth.
  const activeLoginSessionQuery = useQuery({
    queryKey: queryKeys.agents.activeLoginSession(companyId, adapterType),
    queryFn: async ({ signal }) => {
      try {
        const session =
          adapterCaps.login?.panelMode === "submitted_browser_code"
            ? await agentsApi.getActiveClaudeSetupTokenLoginSession(companyId, { signal })
            : await agentsApi.getActiveAdapterAuthLoginSession(companyId, adapterType, { signal });
        if (session && !matchesAdapterLoginTarget(session, { environmentId: environmentId ?? "", aiConnection: subscriptionIntent })) {
          return null;
        }
        return session;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    enabled:
      Boolean(companyId) &&
      method === "subscription" &&
      canLogin &&
      Boolean(environmentId) &&
      adapterType !== "antigravity_runtime" &&
      !savedKeys.loading &&
      !savedSubscription &&
      !storedLogin.data &&
      !preparingEnvironment,
  });
  useEffect(() => {
    if (activeLoginSessionQuery.data && automaticComputer && !loginRequested) {
      setLoginRequested(true);
    }
  }, [activeLoginSessionQuery.data, automaticComputer, loginRequested]);

  const promoteDefaultIfRequested = useCallback(
    async (grantId: string | undefined, run: number) => {
      if (!setAsDefaultOnCreate || !grantId) return;
      await aiConnectionsApi.setDefault(companyId, grantId);
      if (run === epoch.current) {
        void queryClient.invalidateQueries({ queryKey: ["ai-connections", companyId] });
      }
    },
    [companyId, queryClient, setAsDefaultOnCreate],
  );

  const connect = useCallback(
    async (overrideConnection?: ProviderConnection) => {
      if (busy || externalBusy || disabled) return;
      const run = ++epoch.current;
      setBusy(true);
      setError(null);
      try {
        if (managedAccount && managedIntent) {
          if (method === "subscription" && !canUseLocalLogin) return;
          const result =
            savedManagedAccount.current ??
            (await (method === "api"
              ? aiConnectionsApi.create(companyId, {
                  ...managedIntent,
                  method: "api_key",
                  apiKey: normalizeApiKeyInput(apiKey),
                })
              : localLogin.connect(managedIntent)));
          savedManagedAccount.current = result;
          setApiKey("");
          if (run === epoch.current) {
            managedAccount.onComplete({
              ...result,
              method: method === "api" ? "api_key" : "subscription",
            });
          }
          return;
        }

        if (overrideConnection) {
          lastConnectionRef.current = overrideConnection;
          await onConnected(overrideConnection);
          return;
        }

        if (method === "api") {
          onApiKeySubmitted?.({ usedSavedKey: Boolean(selectedKey) });
          let connection: ProviderConnection;
          if (selectedKey) {
            connection = selectedKey.aiConnection
              ? { env: {}, aiConnection: selectedKey.aiConnection }
              : { env: { [envKey]: selectedKey.binding } };
          } else if (storedApiConnection && !apiKey.trim()) {
            connection = storedApiConnection;
          } else {
            const normalizedKey = normalizeApiKeyInput(apiKey);
            setApiKeyRejected(false);
            let grantId =
              cachedApiKeyStore.current?.key === normalizedKey &&
              cachedApiKeyStore.current.companyId === companyId &&
              cachedApiKeyStore.current.envKey === envKey
                ? cachedApiKeyStore.current.grantId
                : undefined;
            if (!grantId) {
              try {
                const created = await aiConnectionsApi.create(companyId, {
                  provider: aiProvider,
                  method: "api_key",
                  name: `My ${provider} API`,
                  ownership: "personal",
                  apiKey: normalizedKey,
                  agentIds: [],
                  allAgents: true,
                });
                grantId = created.grantId;
                cachedApiKeyStore.current = { key: normalizedKey, companyId, envKey, grantId };
              } catch (cause) {
                if (run !== epoch.current) return;
                onApiKeySaveFailed?.();
                const errorBody = cause instanceof Error ? describeError(cause).body : "";
                const rejected =
                  (cause instanceof ApiError && cause.code === "ai_connection_api_key_rejected") ||
                  errorBody.toLowerCase().includes("rejected this api key");
                setApiKeyRejected(rejected);
                setError(
                  cause instanceof Error
                    ? `Could not store the API key: ${errorBody}`
                    : "Could not store the API key.",
                );
                return;
              }
            }
            if (run !== epoch.current) return;
            await promoteDefaultIfRequested(grantId, run);
            if (run !== epoch.current) return;
            connection = {
              env: {},
              grantId,
              aiConnection: { provider: aiProvider, method: "api_key", mode: "responsible_user" },
            };
            setStoredApiConnection(connection);
          }
          if (run !== epoch.current) return;
          if (!selectedKey) setApiKey("");
          lastConnectionRef.current = connection;
          await onConnected(connection);
          return;
        }

        // Subscription mode
        let connection: ProviderConnection = {
          ...(savedSubscription?.aiConnection ? { aiConnection: savedSubscription.aiConnection } : {}),
          env: savedSubscription?.binding ? { CODEX_HOME: savedSubscription.binding } : {},
          ...(adapterType === "claude_local" && !savedSubscription && storedLogin.data
            ? {
                env: buildFixedClaudeOAuthBinding(),
                applyStoredClaudeLogin: true,
              }
            : {}),
        };
        if (canUseLocalLogin && !savedSubscription && !storedLogin.data) {
          const account = savedManagedAccount.current ?? (await localLogin.connect());
          savedManagedAccount.current = account;
          if (run !== epoch.current) return;
          await promoteDefaultIfRequested(account.grantId, run);
          if (run !== epoch.current) return;
          connection = {
            env: {},
            grantId: account.grantId,
            aiConnection: {
              provider: aiProvider,
              method: "subscription",
              mode: "responsible_user",
            },
          };
        }
        if (run !== epoch.current) return;
        lastConnectionRef.current = connection;
        await onConnected(connection);
      } catch (cause) {
        if (run !== epoch.current) return;
        if (managedAccount) setApiKey("");
        setError(
          cause instanceof Error ? describeError(cause).body : "Could not connect to the provider.",
        );
      } finally {
        if (run === epoch.current) setBusy(false);
      }
    },
    [
      adapterType,
      aiProvider,
      apiKey,
      busy,
      canUseLocalLogin,
      companyId,
      disabled,
      envKey,
      externalBusy,
      localLogin,
      managedAccount,
      managedIntent,
      method,
      onApiKeySaveFailed,
      onApiKeySubmitted,
      onConnected,
      promoteDefaultIfRequested,
      provider,
      savedSubscription,
      selectedKey,
      setApiKey,
      storedApiConnection,
      storedLogin.data,
    ],
  );

  // Auto-continue when a live refresh adds a new subscription during sign-in (0d5ce488045).
  useEffect(() => {
    if (!signingInForNewSub.current || handedOff.current || method !== "subscription") return;
    if (busy || externalBusy || disabled) return;
    const newlyConnected = savedKeys.subscriptions.find(
      (sub) => !preExistingSubIds.current.has(sub.id),
    );
    if (!newlyConnected) return;
    handedOff.current = true;
    signingInForNewSub.current = false;
    const connection: ProviderConnection = newlyConnected.aiConnection
      ? { env: {}, aiConnection: newlyConnected.aiConnection }
      : { env: newlyConnected.binding ? { CODEX_HOME: newlyConnected.binding } : {} };
    void connect(connection);
  }, [busy, connect, disabled, externalBusy, method, savedKeys.subscriptions]);

  // Local login OAuth telemetry (started / failed).
  useEffect(() => {
    if (needsLogin || !canUseLocalLogin || method !== "subscription") return;
    if (localLogin.authorizationUrl && localLogin.authorizationUrl !== lastLocalAuthUrlRef.current) {
      lastLocalAuthUrlRef.current = localLogin.authorizationUrl;
      onOAuthEvent?.("started", activePhase);
    }
  }, [activePhase, canUseLocalLogin, localLogin.authorizationUrl, method, needsLogin, onOAuthEvent]);

  useEffect(() => {
    if (needsLogin || !canUseLocalLogin || method !== "subscription") return;
    if (localLogin.error && localLogin.error !== lastLocalErrorRef.current) {
      lastLocalErrorRef.current = localLogin.error;
      onLoginFailed?.();
    }
  }, [canUseLocalLogin, localLogin.error, method, needsLogin, onLoginFailed]);

  // Auto-save / continue when local login finishes (`localLogin.status === "ready"`).
  const localReady =
    method === "subscription" &&
    !needsLogin &&
    !savedSubscription &&
    !storedLogin.data &&
    localLogin.status === "ready";
  const localAutoSaved = useRef(false);
  useEffect(() => {
    if (!localReady) {
      localAutoSaved.current = false;
    } else if (!disabled && !localAutoSaved.current && !handedOff.current) {
      localAutoSaved.current = true;
      handedOff.current = true;
      onOAuthEvent?.("connected", activePhase);
      void connect();
    }
  }, [activePhase, connect, disabled, localReady, onOAuthEvent]);

  // Onboarding (no saved credentials): if the host auth signal already reports `present`
  // without a login panel needed, auto-continue once (e.g. local host CLI already signed in).
  useEffect(() => {
    if (
      managedAccount ||
      allowSavedCredentials ||
      method !== "subscription" ||
      needsLogin ||
      canUseLocalLogin ||
      disabled ||
      busy ||
      externalBusy ||
      auth.data?.status !== "present" ||
      hostAuthAutoConnected.current
    ) {
      return;
    }
    hostAuthAutoConnected.current = true;
    void connect({ env: {} });
  }, [
    allowSavedCredentials,
    auth.data?.status,
    busy,
    canUseLocalLogin,
    connect,
    disabled,
    externalBusy,
    managedAccount,
    method,
    needsLogin,
  ]);

  const switchMode = (nextMode: CredentialMode) => {
    if (nextMode === method) return;
    onDraftChanged?.();
    onMethodChange?.(method, nextMode);
    cancelRunningSignIn(method === "subscription" && nextMode === "api");
    setMethodChoice(nextMode);
    setApiKey("");
    setApiKeyRejected(false);
    setStoredApiConnection(null);
  };

  const handleOpenAuthorization = useCallback(() => {
    if (!authorizationUrl || retryLogin) return;
    onOAuthEvent?.("auth_link_opened", loginPhase);
    setLoginPhase("waiting");
  }, [authorizationUrl, loginPhase, onOAuthEvent, retryLogin]);

  const handleRetryRemoteLogin = useCallback(() => {
    if (!retryLogin) return;
    onOAuthEvent?.("retried", loginPhase);
    setAuthorizationUrl(null);
    setSubmitLoginCode(null);
    setRetryLogin(null);
    setLoginPhase("loading");
    retryLogin();
  }, [loginPhase, onOAuthEvent, retryLogin]);

  const signInMark = <ModelSourceMark type={adapterType} Fallback={Loader2} />;

  const browserSignInUnavailable =
    method === "subscription" &&
    !needsLogin &&
    !canUseLocalLogin &&
    !savedSubscription &&
    !storedLogin.data &&
    !preparingEnvironment &&
    !(needsHealth && health.isPending) &&
    auth.data?.status !== "present" &&
    !(auth.isPending && !managedAccount && adapterType !== "antigravity_runtime");

  const inlineSubscriptionActive =
    method === "subscription" &&
    !savedSubscription &&
    !storedLogin.data &&
    (needsLogin || canUseLocalLogin || preparingEnvironment);

  const combinedError = externalError ?? error;

  // If a caller reports an external verification/hire error after auth succeeded,
  // release the handoff latch so the user can retry cleanly without re-authenticating.
  useEffect(() => {
    if (!externalError) return;
    handedOff.current = false;
    setLoginPhase((phase) => (phase === "connecting" ? "ready" : phase));
  }, [externalError]);

  const primaryAction = (() => {
    if (footerPrimaryOverride) {
      return {
        label: footerPrimaryOverride.label,
        icon: footerPrimaryOverride.icon ?? ("arrow" as FooterPrimaryIcon),
        disabled: Boolean(footerPrimaryOverride.disabled || disabled || busy || externalBusy),
        onClick: footerPrimaryOverride.onClick,
      };
    }
    if (externalProgressLabel) {
      return {
        label: externalProgressLabel,
        icon: "spinner" as FooterPrimaryIcon,
        disabled: true,
        onClick: () => {},
      };
    }
    if (
      busy ||
      externalBusy ||
      (needsLogin && loginPhase === "connecting") ||
      localLoginPrimary.action?.kind === "connecting"
    ) {
      return {
        label: "Connecting…",
        icon: "spinner" as FooterPrimaryIcon,
        disabled: true,
        onClick: () => {},
      };
    }
    if (localReady && combinedError) {
      return {
        label: "Connect",
        icon: "arrow" as FooterPrimaryIcon,
        disabled: disabled,
        onClick: () => {
          handedOff.current = false;
          void connect();
        },
      };
    }
    if (inlineSubscriptionActive) {
      if (!needsLogin && canUseLocalLogin && adapterType === "antigravity_runtime" && localLoginPrimary.action) {
        const action = localLoginPrimary.action;
        return {
          label: action.label,
          icon: action.icon,
          disabled: action.disabled || disabled,
          onClick: () => {
            if (action.kind === "retry") onOAuthEvent?.("retried", activePhase);
            else if (action.kind === "open_sign_in") onOAuthEvent?.("auth_link_opened", activePhase);
            localLoginPrimary.runPrimary();
          },
        };
      }
      if ((loginPhase === "ready" || loginPhase === "waiting") && submitLoginCode) {
        return {
          label: "Submit code",
          icon: "arrow" as FooterPrimaryIcon,
          disabled: disabled,
          onClick: () => submitLoginCode(),
        };
      }
      if (combinedError && lastConnectionRef.current) {
        return {
          label: "Connect",
          icon: "arrow" as FooterPrimaryIcon,
          disabled: disabled,
          onClick: () => {
            handedOff.current = false;
            void connect(lastConnectionRef.current!);
          },
        };
      }
      if (combinedError && !needsLogin && !canUseLocalLogin) {
        return {
          label: "Connect",
          icon: "arrow" as FooterPrimaryIcon,
          disabled: disabled,
          onClick: () => void connect(),
        };
      }
      if (combinedError && (savedSubscription || storedLogin.data || localReady || auth.data?.status === "present")) {
        return {
          label: "Connect",
          icon: "arrow" as FooterPrimaryIcon,
          disabled: disabled,
          onClick: () => void connect(),
        };
      }
      // Inline subscription card owns the "Sign in" pill button; keep footer passive.
      return {
        label: "Next",
        icon: "arrow" as FooterPrimaryIcon,
        disabled: true,
        onClick: () => {},
      };
    }
    if (method === "api") {
      return {
        label: selectedKey ? "Use saved API key" : "Connect",
        icon: "arrow" as FooterPrimaryIcon,
        disabled:
          disabled ||
          savedKeys.loading ||
          (!apiKey.trim() && !storedApiConnection && !selectedKey),
        onClick: () => void connect(),
      };
    }
    if (savedSubscription || storedLogin.data) {
      return {
        label: "Use saved subscription",
        icon: "arrow" as FooterPrimaryIcon,
        disabled: disabled || savedKeys.loading,
        onClick: () => void connect(),
      };
    }
    if (auth.data?.status === "present") {
      return {
        label: "Connect",
        icon: "arrow" as FooterPrimaryIcon,
        disabled: disabled,
        onClick: () => void connect({ env: {} }),
      };
    }
    return {
      label: "Connect",
      icon: "arrow" as FooterPrimaryIcon,
      disabled: true,
      onClick: () => {},
    };
  })();

  useEffect(() => {
    if (!onPrimarySubmitRef) return;
    onPrimarySubmitRef.current = primaryAction.disabled ? null : primaryAction.onClick;
    return () => {
      onPrimarySubmitRef.current = null;
    };
  }, [onPrimarySubmitRef, primaryAction.disabled, primaryAction.onClick]);

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  const deliverRemoteConnection = useCallback(
    async (connection: ProviderConnection, run: number) => {
      try {
        await onConnectedRef.current(connection);
      } catch (cause) {
        if (run !== epoch.current) return;
        handedOff.current = false;
        setLoginPhase("ready");
        setError(
          cause instanceof Error
            ? describeError(cause).body
            : "Could not finish connecting your subscription.",
        );
      }
    },
    [],
  );

  useEffect(() => {
    if (!pendingRemoteConnection || disabled || busy || externalBusy) return;
    const pending = pendingRemoteConnection;
    setPendingRemoteConnection(null);
    if (pending.run !== epoch.current) return;
    void deliverRemoteConnection(pending.connection, pending.run);
  }, [pendingRemoteConnection, disabled, busy, externalBusy, deliverRemoteConnection]);

  const loginPanelKey = `${adapterType}:${environmentId ?? ""}:${agentId ?? ""}`;
  const loginPanelMounted = Boolean(
    !externalProgressLabel &&
      method !== "api" &&
      needsLogin &&
      !loginComputerError &&
      !loginHostPending &&
      !preparingEnvironment &&
      !awaitingLoginRequest,
  );
  useEffect(() => {
    if (!loginPanelMounted) {
      setAdmittedLoginKey(null);
      return;
    }
    if (!disabled) {
      setAdmittedLoginKey((current) => (current === loginPanelKey ? current : loginPanelKey));
    }
  }, [loginPanelMounted, disabled, loginPanelKey]);
  const loginPanelActive = !disabled || admittedLoginKey === loginPanelKey;

  const showFooter =
    !hideFooterOnInlineSubscription ||
    !inlineSubscriptionActive ||
    Boolean(localReady && combinedError) ||
    Boolean(footerPrimaryOverride);

  return (
    <div className="min-w-0 max-w-full">
      {showProviderHeader && (
        <ModelSourceTiles
          animateLayout={false}
          label="Connect your model provider"
          sources={[
            { id: adapterType, label: provider, icon: signInMark },
            ...(managedAccount?.onOtherModels ? [otherModelsTile] : []),
          ]}
          mode={null}
          selectedId={adapterType}
          collapsed={false}
          onSelect={(id) => {
            if (id === "other") managedAccount?.onOtherModels?.();
          }}
        />
      )}

      {accountFields && <div className="mt-6 grid gap-6">{accountFields}</div>}

      {allowSavedCredentials &&
        method === "subscription" &&
        savedKeys.subscriptions.length > 0 && (
          <div className="pt-5">
            <SavedProviderKeySelect
              options={savedKeys.subscriptions}
              value={savedSubscription?.id ?? ""}
              onChange={(id) => {
                onDraftChanged?.();
                if (id && (needsLogin || canUseLocalLogin) && !savedSubscription) {
                  cancelRunningSignIn(true);
                }
                handedOff.current = false;
                setSubscriptionId(id);
                setError(null);
              }}
              loading={false}
              error={false}
              kind="subscription"
              disabled={busy || externalBusy || disabledByParent}
            />
          </div>
        )}

      <OnboardingSignInRetry.Provider
        value={retryLogin ? handleRetryRemoteLogin : null}
      >
        <div className={showProviderHeader ? "pt-5" : undefined}>
          {externalProgressLabel ? (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {externalProgressLabel}
            </p>
          ) : method === "api" ? (
            <OnboardingLoginCard
              revealTogether
              instruction={
                apiCardInstructionOverride ??
                (allowSavedCredentials && savedKeys.options.length > 0
                  ? "Choose a saved API key or enter a new one"
                  : `Provide your ${provider} API key to connect.`)
              }
            >
              {apiCardOverride ?? (
                <>
                  {allowSavedCredentials && (
                    <SavedProviderKeySelect
                      {...savedKeys}
                      value={selectedKey?.id ?? ""}
                      disabled={busy || externalBusy || disabled}
                      onChange={(id) => {
                        onDraftChanged?.();
                        setSelectedKeyId(id);
                        setApiKey("");
                        setApiKeyRejected(false);
                        setStoredApiConnection(null);
                        setError(null);
                      }}
                    />
                  )}
                  {!selectedKey && (
                    <ProviderApiKeyField
                      adapterType={adapterType}
                      value={apiKey}
                      placeholder={
                        storedApiConnection
                          ? "Key entered. Retry the connection."
                          : "Enter API key here"
                      }
                      rejected={apiKeyRejected || externalApiKeyRejected}
                      disabled={busy || externalBusy || disabled}
                      availableAdapterTypes={availableAdapterTypes}
                      onSwitchProvider={
                        onSwitchProvider
                          ? (target) => {
                              preservingApiKeyOnSwitchRef.current = true;
                              onSwitchProvider(target);
                            }
                          : undefined
                      }
                      onChange={(value) => {
                        onDraftChanged?.();
                        setSelectedKeyId("");
                        setApiKeyRejected(false);
                        setApiKey(value);
                        setStoredApiConnection(null);
                        setError(null);
                      }}
                      onSubmit={() => {
                        if (!primaryAction.disabled) primaryAction.onClick();
                      }}
                    />
                  )}
                </>
              )}
            </OnboardingLoginCard>
          ) : savedSubscription && !needsLogin ? null : savedKeys.loading ? (
            <p role="status" className="text-sm text-muted-foreground">Checking saved subscriptions…</p>
          ) : needsLogin && loginComputerError ? (
            <div className="space-y-2">
              <p role="alert" className="text-sm text-destructive">
                {loginComputerError}
              </p>
              {onRetryLoginComputer && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={retryingLoginComputer}
                  onClick={onRetryLoginComputer}
                >
                  Retry preparation
                </Button>
              )}
            </div>
          ) : needsLogin && loginHostPending ? (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Sign-in starts when your agent&rsquo;s computer is ready.
            </p>
          ) : preparingEnvironment ||
            (needsHealth && health.isPending && !needsLogin) ||
            (canUseLocalLogin &&
              !needsLogin &&
              !savedSubscription &&
              !storedLogin.data &&
              !localLogin.error &&
              localLogin.status !== "expired" &&
              !localReady &&
              (localLogin.preparing || !localLogin.authorizationUrl)) ? (
            <ProviderSubscriptionCard
              adapterType={adapterType}
              loading
              providerName={provider}
              mode={adapterType === "claude_local" ? "submitted_code" : "displayed_code"}
            >
              {null}
            </ProviderSubscriptionCard>
          ) : needsLogin && awaitingLoginRequest ? (
            <OnboardingLoginCard
              revealTogether
              instruction={`Connect your ${provider} subscription.`}
            >
              <Button
                type="button"
                disabled={disabled}
                className="w-fit gap-1 rounded-full py-0 pl-3 pr-6"
                onClick={() => setLoginRequested(true)}
              >
                <span className="size-(--sz-30px) shrink-0">{signInMark}</span>
                Prepare sign-in
              </Button>
            </OnboardingLoginCard>
          ) : needsLogin ? (
            <AdapterLoginPanel
              key={loginPanelKey}
              companyId={companyId}
              adapterType={adapterType}
              environmentId={environmentId!}
              requiresAgent={requiresAgent}
              agentId={agentId}
              chrome="onboarding"
              aiConnection={subscriptionIntent}
              autoStart
              active={loginPanelActive}
              onStored={() => {
                void queryClient.invalidateQueries({
                  queryKey: queryKeys.agents.authSignal(companyId, adapterType, environmentId),
                });
              }}
              onPromptReady={(url) => {
                if (url && url !== authorizationUrl) {
                  onOAuthEvent?.("started", loginPhase);
                }
                setAuthorizationUrl(url);
                setLoginPhase((phase) =>
                  url ? (phase === "loading" ? "ready" : phase) : "loading",
                );
              }}
              onOpenAuthorization={handleOpenAuthorization}
              onReopenAuthorization={() => onOAuthEvent?.("auth_link_opened", loginPhase)}
              onRetryReady={(retry) => setRetryLogin(() => retry)}
              onSubmitReady={(submit) => setSubmitLoginCode(() => submit)}
              onCodeSubmitted={() => {
                onOAuthEvent?.("code_submitted", loginPhase);
                phaseBeforeSubmit.current = loginPhase === "waiting" ? "waiting" : "ready";
                setLoginPhase("connecting");
              }}
              onSubmitFailed={() => {
                setLoginPhase((phase) =>
                  phase === "connecting" ? phaseBeforeSubmit.current : phase,
                );
              }}
              onLoginFailed={onLoginFailed}
              onSessionChange={(sessionId) => {
                activeSessionIdRef.current = sessionId;
              }}
              onConnected={(sessionId) => {
                onOAuthEvent?.("connected", loginPhase);
                setAuthorizationUrl(null);
                if (managedAccount) {
                  if (!sessionId) {
                    setError("The login did not return a saved connection. Try again.");
                    return;
                  }
                  const run = epoch.current;
                  setLoginPhase("connecting");
                  void aiConnectionsApi
                    .loginResult(companyId, sessionId)
                    .then((result) => {
                      if (run === epoch.current) {
                        managedAccount.onComplete({ ...result, method: "subscription" });
                      }
                    })
                    .catch(() => {
                      if (run !== epoch.current) return;
                      setLoginPhase("ready");
                      setError("Could not retrieve the saved connection. Go back and retry.");
                    });
                  return;
                }
                if (handedOff.current) return;
                handedOff.current = true;
                signingInForNewSub.current = false;
                const run = epoch.current;
                setLoginPhase("connecting");
                void (async () => {
                  try {
                    let grantId: string | undefined;
                    if (setAsDefaultOnCreate && sessionId) {
                      const result = await aiConnectionsApi.loginResult(companyId, sessionId);
                      grantId = result.grantId;
                      if (run !== epoch.current) return;
                      await promoteDefaultIfRequested(grantId, run);
                    }
                    if (run !== epoch.current) return;
                    const connection: ProviderConnection = {
                      env: {},
                      storedSessionId: sessionId,
                      grantId,
                      aiConnection: {
                        provider: aiProvider,
                        method: "subscription",
                        mode: "responsible_user",
                      },
                    };
                    lastConnectionRef.current = connection;
                    if (disabledRef.current) {
                      setPendingRemoteConnection({ connection, run });
                      return;
                    }
                    await deliverRemoteConnection(connection, run);
                  } catch (cause) {
                    if (run !== epoch.current) return;
                    handedOff.current = false;
                    setLoginPhase("ready");
                    setError(
                      cause instanceof Error
                        ? describeError(cause).body
                        : "Could not finish connecting your subscription.",
                    );
                  }
                })();
              }}
            />
          ) : localReady ? (
            <p role="status" className="text-sm text-muted-foreground">
              {combinedError
                ? "Retry saving your connected account."
                : "Saving your connected account…"}
            </p>
          ) : canUseLocalLogin && !storedLogin.data ? (
            <LocalProviderLoginInstructions
              adapterType={adapterType}
              hostedRedirect={googleHostedRedirect}
              primaryHandlesRetry={
                !hideFooterOnInlineSubscription &&
                adapterType === "antigravity_runtime" &&
                Boolean(localLoginPrimary.action)
              }
              onSubmittingChange={(submitting) => {
                if (submitting) onOAuthEvent?.("code_submitted", activePhase);
                localLoginPrimary.instructionsProps.onSubmittingChange(submitting);
              }}
              authorizationOpened={Boolean(
                openedClaudeSessionId && openedClaudeSessionId === localLogin.sessionId,
              )}
              onAuthorizationOpened={() => {
                onOAuthEvent?.("auth_link_opened", activePhase);
                if (adapterType === "claude_local") {
                  onOpenedClaudeSessionIdChange?.(localLogin.sessionId ?? null);
                }
              }}
              login={{
                ...localLogin,
                retry: () => {
                  onOAuthEvent?.("retried", activePhase);
                  onOpenedClaudeSessionIdChange?.(null);
                  setError(null);
                  localLogin.retry();
                },
              }}
            />
          ) : browserSignInUnavailable ? (
            <p role="status" className="text-sm text-muted-foreground">
              This environment does not support browser sign-in. Switch to an API key below instead.
            </p>
          ) : storedLogin.data ? (
            <p className="text-sm text-muted-foreground">
              Use your saved Claude subscription for this agent.
            </p>
          ) : auth.data?.status === "present" ? (
            <p className="text-sm text-muted-foreground">
              Use the existing provider connection for this environment.
            </p>
          ) : null}
        </div>
      </OnboardingSignInRetry.Provider>

      {!fixedMethod && !apiCardOverride && (
        <div className="-ml-3 mt-2">
          <CredentialModeLink mode={method} onChange={switchMode} />
        </div>
      )}

      {allowSavedCredentials && method === "subscription" && storedLoginView.kind === "error" && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          Could not check your saved Claude subscription. Try again.
        </p>
      )}
      {combinedError && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {combinedError}
        </p>
      )}
      {needsHealth && healthView.kind === "error" && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          Could not prepare sign-in. Reload this page to try again.
        </p>
      )}

      {diagnosticsSlot && <div className="mt-4">{diagnosticsSlot}</div>}
      {accessSettings && <div className="mt-6">{accessSettings}</div>}
      {advancedSlot && <div className="mt-3">{advancedSlot}</div>}

      {showFooter ? (
        <FooterNav
          compact={compactFooter}
          secondaryAction={footerSecondaryAction}
          onBack={
            hideBackButton || !onBack
              ? undefined
              : () => {
                  cancelRunningSignIn(true);
                  onBack();
                }
          }
          primaryLabel={primaryAction.label}
          primaryDisabled={primaryAction.disabled}
          primaryIcon={primaryAction.icon}
          loading={false}
          onPrimary={primaryAction.onClick}
        />
      ) : footerSecondaryAction ? <div className="pt-4.5">{footerSecondaryAction}</div> : null}
    </div>
  );
}

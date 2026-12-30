import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  CircleHelp,
  Copy,
  ExternalLink,
  Loader2,
} from "lucide-react";
import {
  isAgentStatusInvokable,
  resolveAgentAppearance,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { authApi } from "@/api/auth";
import { healthApi } from "@/api/health";
import {
  chatEndpointsApi,
  type ChatEndpoint,
  type ChatEndpointSetupAction,
} from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { AgentSelect } from "@/components/AgentMultiSelect";
import { ChatSetupNavigation } from "@/components/chat/ChatSetupNavigation";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { agentAvatarUrl } from "@/lib/agent-avatar-url";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate, useSearchParams } from "@/lib/router";
import { sanitizedSetupErrorMessage } from "../chat-setup-error";
import { isChatEndpointRepairing } from "../ChatEndpointSetup";
import { TelegramAvatarContent } from "./TelegramAvatarStep";
import { TelegramIdentityStep } from "./TelegramIdentityStep";
import {
  markTelegramAvatarDone,
  readTelegramAvatarDone,
  telegramBotLink,
  telegramSetupState,
  telegramWebhookUrlSupport,
  validateTelegramBotToken,
} from "./setup-state";

export function TelegramSetup() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();

  const preselectedAgent = params.get("agentId") ?? "";
  const resumeEndpointId = params.get("resume") ?? "";
  const reconnectRequested = params.get("reconnect") === "1";

  const [agentId, setAgentId] = useState(preselectedAgent);
  const [endpoint, setEndpoint] = useState<ChatEndpoint | null>(null);
  const [botToken, setBotToken] = useState("");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [viewedStep, setViewedStep] = useState<number | null>(null);
  const [avatarDone, setAvatarDone] = useState(false);
  const [identityReady, setIdentityReady] = useState(false);
  const [starterCopied, setStarterCopied] = useState(false);
  const [starterCopyError, setStarterCopyError] = useState(false);
  const [tokenHelpOpen, setTokenHelpOpen] = useState(false);
  const tokenHelpOpenOnPointerDownRef = useRef<boolean | null>(null);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Plugins", href: "/apps" },
      { label: "Connect Telegram" },
    ]);
    return () => setBreadcrumbs([]);
  }, [setBreadcrumbs]);

  const agentsQuery = useQuery({
    queryKey: ["chat-endpoint-setup-agents", selectedCompanyId],
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });
  const resumeQuery = useQuery({
    queryKey: ["chat-endpoint-setup-resume", resumeEndpointId],
    queryFn: () => chatEndpointsApi.get(resumeEndpointId),
    enabled: Boolean(resumeEndpointId),
  });
  const resumeView = useQueryView(resumeQuery);

  const previousResumeEndpointIdRef = useRef(resumeEndpointId);
  useEffect(() => {
    if (previousResumeEndpointIdRef.current === resumeEndpointId) return;
    previousResumeEndpointIdRef.current = resumeEndpointId;
    setViewedStep(null);
    setIdentityReady(false);
    setBotToken("");
    setSetupError(null);
    if (!resumeEndpointId) {
      setEndpoint(null);
      setAgentId(preselectedAgent);
      setAvatarDone(false);
    }
  }, [resumeEndpointId, preselectedAgent]);

  useEffect(() => {
    if (!resumeQuery.data || resumeQuery.data.provider !== "telegram") return;
    setEndpoint(resumeQuery.data);
    setAgentId(resumeQuery.data.assignedAgentId);
    setAvatarDone(
      readTelegramAvatarDone(resumeQuery.data.companyId, resumeQuery.data.id),
    );
  }, [resumeQuery.data]);

  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: healthApi.get,
  });
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: authApi.getSession,
  });
  const local = healthQuery.data?.deploymentMode === "local_trusted";
  const currentUserId = local ? "local-board" : sessionQuery.data?.user.id;

  const principalsQuery = useQuery({
    queryKey: queryKeys.chatEndpoints.principals(endpoint?.id ?? ""),
    queryFn: () => chatEndpointsApi.listPrincipals(endpoint!.id),
    enabled: Boolean(
      endpoint?.id &&
        (endpoint.setup?.step === "test" ||
          endpoint.setup?.step === "complete"),
    ),
  });
  useEffect(() => {
    if (!principalsQuery.data || !currentUserId) return;
    const linked = principalsQuery.data.some(
      (identity) =>
        identity.status === "linked" &&
        identity.paperclipUserId === currentUserId,
    );
    setIdentityReady(linked);
  }, [principalsQuery.data, currentUserId]);

  const activeAgents = useMemo(
    () =>
      (agentsQuery.data ?? []).filter((agent) =>
        isAgentStatusInvokable(agent.status),
      ),
    [agentsQuery.data],
  );
  const selectedAgent = (agentsQuery.data ?? []).find(
    (agent) => agent.id === agentId,
  );
  const agentName = selectedAgent?.name ?? endpoint?.assignedAgentName ?? "your agent";
  const avatarUrl = selectedAgent
    ? agentAvatarUrl(
        resolveAgentAppearance(selectedAgent.appearance, selectedAgent.id),
        512,
        1,
        "rest",
      )
    : !agentsQuery.isPending && endpoint?.assignedAgentId
      ? agentAvatarUrl(
          resolveAgentAppearance(null, endpoint.assignedAgentId),
          512,
          1,
          "rest",
        )
      : null;

  const syncEndpointSnapshot = (next: ChatEndpoint) => {
    setEndpoint(next);
    queryClient.setQueryData(["chat-endpoint-setup-resume", next.id], next);
    queryClient.setQueryData(queryKeys.chatEndpoints.detail(next.id), next);
    void queryClient.invalidateQueries({
      queryKey: queryKeys.chatEndpoints.list(next.companyId),
    });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.apps.gallery(next.companyId),
    });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.apps.attention(next.companyId),
    });
    void queryClient.invalidateQueries({
      queryKey: ["tools", next.companyId],
    });
  };

  const createEndpoint = useMutation({
    mutationFn: ({ exit: _exit }: { exit?: boolean }) =>
      chatEndpointsApi.create(selectedCompanyId!, {
        provider: "telegram",
        assignedAgentId: agentId,
      }),
    onSuccess: (next, { exit }) => {
      syncEndpointSnapshot(next);
      if (exit) {
        navigate("/apps");
        return;
      }
      setViewedStep(1);
      const resumed = new URLSearchParams(params);
      resumed.set("resume", next.id);
      setParams(resumed, { replace: true });
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't start setup",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const setupAction = useMutation({
    mutationFn: ({
      action,
      credentials,
    }: {
      action: ChatEndpointSetupAction;
      credentials?: Record<string, string>;
    }) =>
      chatEndpointsApi.setup(endpoint!.id, {
        action,
        credentials,
      }),
    onMutate: () => setSetupError(null),
    onSuccess: (next) => {
      setSetupError(null);
      setBotToken("");
      syncEndpointSnapshot(next);
      setViewedStep(null);
    },
    onError: (error, variables) =>
      setSetupError(sanitizedSetupErrorMessage(error, variables.credentials)),
  });

  const finishSetupMutation = useMutation({
    mutationFn: () => chatEndpointsApi.finishSlackSetup(endpoint!.id),
    onSuccess: (next) => {
      syncEndpointSnapshot(next);
      if (next.status === "active") {
        navigate(`/apps/chat/${next.id}/settings`);
      }
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't finish setup",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const repairing = isChatEndpointRepairing(
    endpoint,
    resumeEndpointId,
    reconnectRequested,
  );

  const allowIdentitySkip = Boolean(endpoint?.activatedAt);

  const navState = telegramSetupState({
    endpoint,
    repairing,
    avatarDone,
    identityReady,
    allowIdentitySkip,
  });

  const step =
    viewedStep !== null && viewedStep <= navState.availableStep
      ? viewedStep
      : navState.defaultStep;
  const stepKind = navState.stepKinds[step] ?? "agent";

  const setupAlreadyComplete =
    endpoint?.setup?.step === "complete" && endpoint.status === "active";

  const testStatusQuery = useQuery({
    queryKey: ["chat-endpoint-setup-test-status", endpoint?.id],
    queryFn: () => chatEndpointsApi.setupTestStatus(endpoint!.id),
    enabled: Boolean(
      endpoint?.id &&
        stepKind === "try" &&
        identityReady &&
        !setupAlreadyComplete,
    ),
    refetchInterval: (query) =>
      query.state.data?.messageReceivedAt ? false : 2_000,
    refetchIntervalInBackground: false,
  });

  const tokenValidation = validateTelegramBotToken(botToken);
  const webhookSupport = telegramWebhookUrlSupport(endpoint?.setup?.webhookUrl);
  const cleanBotUsername = endpoint?.botUsername?.replace(/^@/, "").trim();
  const starterMessage = `Hi ${agentName}, can you confirm you received this?`;

  const handleSaveExitFromAgent = () => {
    if (!endpoint && agentId && selectedCompanyId) {
      createEndpoint.mutate({ exit: true });
      return;
    }
    navigate("/apps");
  };

  const handleContinueFromAgent = () => {
    if (endpoint) {
      setViewedStep(1);
      return;
    }
    if (!agentId || !selectedCompanyId) return;
    createEndpoint.mutate({ exit: false });
  };

  const handleCompleteAvatarStep = () => {
    if (endpoint) {
      markTelegramAvatarDone(endpoint.companyId, endpoint.id);
    }
    setAvatarDone(true);
    const identityIndex = navState.stepKinds.indexOf("identity");
    setViewedStep(identityIndex >= 0 ? identityIndex : 3);
  };

  const handleFinish = () => {
    if (!endpoint) return;
    if (endpoint.setup?.step === "complete" && endpoint.status === "active") {
      navigate(`/apps/chat/${endpoint.id}/settings`);
      return;
    }
    finishSetupMutation.mutate();
  };

  if (resumeEndpointId && resumeQuery.isLoading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Loading Telegram setup…
      </div>
    );
  }

  if (resumeEndpointId && resumeView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={resumeQuery.error}
        action="load this Telegram connection"
        onRetry={resumeView.retry}
        retrying={resumeView.isFetching}
      />
    );
  }

  if (
    resumeEndpointId &&
    resumeQuery.data &&
    resumeQuery.data.provider !== "telegram"
  ) {
    return (
      <div className="max-w-2xl space-y-4">
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive"
        >
          This connection is not a Telegram bot endpoint and cannot be resumed
          in Telegram setup.
        </div>
        <Button variant="outline" onClick={() => navigate("/apps")}>
          Back to Plugins
        </Button>
      </div>
    );
  }

  const hasPersistedCredentials = Boolean(
    endpoint?.setup?.botTokenConfigured ??
      (endpoint?.providerAccountId &&
        (endpoint.status !== "attention" || endpoint.setup?.webhookVerifiedAt)),
  );
  const credentialsSaved = hasPersistedCredentials;
  const canContinueWithSavedCredentials =
    !repairing && credentialsSaved && !botToken.trim();

  return (
    <div className="max-w-2xl space-y-6 pb-12">
      <ChatSetupNavigation
        labels={navState.labels}
        step={step}
        availableStep={navState.availableStep}
        onSelect={(targetStep) => {
          if (targetStep <= navState.availableStep) setViewedStep(targetStep);
        }}
      />

      {stepKind === "agent" && (
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">
              Choose an agent for Telegram
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              This agent is permanent for this Telegram bot connection. Create
              another Telegram connection to represent a different agent.
            </p>
          </div>
          {endpoint ? (
            <Input
              aria-label="Assigned agent"
              value={endpoint.assignedAgentName ?? selectedAgent?.name ?? agentId}
              readOnly
            />
          ) : (
            <AgentSelect
              agents={activeAgents}
              value={agentId}
              onChange={setAgentId}
              placeholder="Choose an active agent"
              emptyMessage="No active agents are available."
            />
          )}
          <SetupWizardFooter
            disabled={createEndpoint.isPending}
            onSaveExit={handleSaveExitFromAgent}
          >
            <Button
              disabled={
                !agentId ||
                (!endpoint && !selectedCompanyId) ||
                createEndpoint.isPending
              }
              onClick={handleContinueFromAgent}
            >
              {createEndpoint.isPending && (
                <Loader2 className="size-4 animate-spin" />
              )}
              Continue
            </Button>
          </SetupWizardFooter>
        </div>
      )}

      {stepKind === "connect" && endpoint && (
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">
              {repairing
                ? `Reconnect ${agentName} in Telegram`
                : `Create a Telegram bot for ${agentName}`}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {repairing
                ? "Verify this same BotFather bot and refresh its Paperclip transport and command menu. Leave the token blank to reuse the saved token."
                : "Create a dedicated bot with BotFather, then paste the HTTP API token below."}
            </p>
          </div>

          {webhookSupport === "unsupported" && (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="space-y-1">
                <p className="font-medium text-destructive">
                  Unsupported public webhook URL
                </p>
                <p className="text-muted-foreground">
                  Telegram webhooks require{" "}
                  <code className="font-mono">
                    PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL
                  </code>{" "}
                  to use HTTPS on port 443, 80, 88, or 8443. Update that URL, or
                  unset it to use local long-polling.
                </p>
              </div>
            </div>
          )}

          {webhookSupport === "unconfigured" && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/40 p-3.5 text-sm text-muted-foreground"
            >
              No public HTTPS webhook URL is configured on this server.
              Paperclip will connect over{" "}
              <strong className="text-foreground">
                Telegram long-polling
              </strong>{" "}
              (no tunnel required for local or self-hosted setups).
            </div>
          )}

          {setupError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive"
            >
              <p className="font-medium">Connection failed</p>
              <p className="mt-1">{setupError}</p>
            </div>
          )}

          <ol className="list-decimal space-y-2.5 pl-5 text-sm">
            <li>
              <a
                href="https://t.me/BotFather"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                Open @BotFather <ExternalLink className="inline size-3" />
              </a>{" "}
              in Telegram and send <code className="font-mono">/newbot</code>.
            </li>
            <li>
              Enter <strong>{agentName}</strong> as the bot display name and
              choose an available username ending in{" "}
              <code className="font-mono">bot</code>.
            </li>
            <li>
              Copy the <strong>HTTP API token</strong> BotFather replies with
              and paste it below.
            </li>
          </ol>

          <div className="space-y-2">
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="telegram-bot-token"
                className="text-sm font-medium"
              >
                Bot token
              </label>
              <Tooltip open={tokenHelpOpen} onOpenChange={setTokenHelpOpen}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="BotFather API token instructions"
                    onPointerDown={(event) => {
                      tokenHelpOpenOnPointerDownRef.current = tokenHelpOpen;
                      event.preventDefault();
                    }}
                    onClick={() => {
                      const wasOpen = tokenHelpOpenOnPointerDownRef.current;
                      tokenHelpOpenOnPointerDownRef.current = null;
                      setTokenHelpOpen((open) => !(wasOpen ?? open));
                    }}
                    className="inline-flex text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                  >
                    <CircleHelp className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}>
                  In @BotFather, run /newbot (or /mybots → API Token) and copy
                  the token in the format 123456789:ABCdef...
                </TooltipContent>
              </Tooltip>
            </div>
            <Input
              id="telegram-bot-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={
                credentialsSaved
                  ? "Saved — leave blank to keep"
                  : "123456789:ABCdef..."
              }
              value={botToken}
              aria-invalid={Boolean(tokenValidation.error) || undefined}
              aria-describedby={
                tokenValidation.error ? "telegram-bot-token-error" : undefined
              }
              onChange={(event) => setBotToken(event.target.value)}
            />
            {tokenValidation.error && (
              <p
                id="telegram-bot-token-error"
                role="alert"
                className="text-sm text-destructive"
              >
                {tokenValidation.error}
              </p>
            )}
          </div>

          <SetupWizardFooter
            disabled={setupAction.isPending}
            onSaveExit={() => navigate("/apps")}
          >
            <Button
              disabled={
                setupAction.isPending ||
                webhookSupport === "unsupported" ||
                Boolean(tokenValidation.error) ||
                (!credentialsSaved && !tokenValidation.valid)
              }
              onClick={() => {
                if (canContinueWithSavedCredentials) {
                  const nextKind =
                    navState.avatarAutoSynced || avatarDone
                      ? "identity"
                      : "avatar";
                  const nextIdx = navState.stepKinds.indexOf(nextKind);
                  setViewedStep(nextIdx >= 0 ? nextIdx : 2);
                  return;
                }
                const trimmed = botToken.trim();
                setupAction.mutate({
                  action: repairing || credentialsSaved ? "reconnect" : "configure",
                  ...(trimmed ? { credentials: { botToken: trimmed } } : {}),
                });
              }}
            >
              {setupAction.isPending && (
                <Loader2 className="size-4 animate-spin" />
              )}
              {canContinueWithSavedCredentials
                ? "Continue"
                : repairing || credentialsSaved
                  ? "Reconnect bot"
                  : "Connect bot"}
            </Button>
          </SetupWizardFooter>
        </div>
      )}

      {stepKind === "avatar" && endpoint && (
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">Set your bot&apos;s avatar</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Optional. Give{" "}
              {cleanBotUsername ? `@${cleanBotUsername}` : agentName} the same
              avatar used in Paperclip so it&apos;s easy to recognize in
              Telegram.
            </p>
          </div>
          {avatarUrl ? (
            <TelegramAvatarContent
              agentName={agentName}
              botUsername={endpoint.botUsername}
              avatarUrl={avatarUrl}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Avatar preview is unavailable for this agent. You can continue to
              account linking.
            </p>
          )}
          <SetupWizardFooter onSaveExit={() => navigate("/apps")}>
            <Button variant="outline" onClick={handleCompleteAvatarStep}>
              Skip for now
            </Button>
            <Button onClick={handleCompleteAvatarStep}>Continue</Button>
          </SetupWizardFooter>
        </div>
      )}

      {stepKind === "identity" && endpoint && (
        <TelegramIdentityStep
          endpointId={endpoint.id}
          botUsername={endpoint.botUsername}
          testStartedAt={endpoint.setup?.testStartedAt}
          allowSkipForReconnect={allowIdentitySkip}
          onLinkedChange={setIdentityReady}
          onConnected={() => {
            const tryIndex = navState.stepKinds.indexOf("try");
            setViewedStep(tryIndex >= 0 ? tryIndex : navState.availableStep);
          }}
          onSaveExit={() => navigate("/apps")}
        />
      )}

      {stepKind === "try" && endpoint && (
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">
              Try {agentName} in Telegram
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Optional. Send a quick message to see your agent reply, or finish
              setup now.
            </p>
          </div>

          <ol className="list-decimal space-y-3 pl-5 text-sm">
            <li>
              <a
                href={telegramBotLink(endpoint.botUsername)}
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                Open{" "}
                {cleanBotUsername ? `@${cleanBotUsername}` : "your bot"} in
                Telegram <ExternalLink className="inline size-3" />
              </a>
              .
            </li>
            <li>
              Send a direct message:
              <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
                <code className="text-sm">{starterMessage}</code>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void copyTextToClipboard(starterMessage).then(
                      () => {
                        setStarterCopied(true);
                        setStarterCopyError(false);
                      },
                      () => setStarterCopyError(true),
                    );
                  }}
                >
                  <Copy className="size-4" />
                  {starterCopied ? "Copied" : "Copy message"}
                </Button>
              </div>
              {starterCopyError && (
                <p role="alert" className="mt-1 text-sm text-destructive">
                  Couldn&apos;t copy the message. Select and copy it above.
                </p>
              )}
            </li>
            <li>
              To talk in a group or forum later, add{" "}
              <strong>
                {cleanBotUsername ? `@${cleanBotUsername}` : "the bot"}
              </strong>{" "}
              to the chat, enable it in Allowed Chats &amp; Groups, and{" "}
              {endpoint.setup?.canReadAllGroupMessages ? (
                <>
                  mention{" "}
                  <code className="font-mono">
                    @{cleanBotUsername ?? "bot_username"}
                  </code>
                  , use{" "}
                  <code className="font-mono">
                    /task@{cleanBotUsername ?? "bot_username"} &lt;request&gt;
                  </code>
                  , or reply directly to a bot message.
                </>
              ) : (
                <>
                  start work with{" "}
                  <code className="font-mono">
                    /task@{cleanBotUsername ?? "bot_username"} &lt;request&gt;
                  </code>{" "}
                  or reply directly to a bot message (or disable Group Privacy
                  in @BotFather / make the bot a group admin to use{" "}
                  <code className="font-mono">
                    @{cleanBotUsername ?? "bot_username"}
                  </code>{" "}
                  mentions).
                </>
              )}
            </li>
          </ol>

          {setupAlreadyComplete || testStatusQuery.data?.messageReceivedAt ? (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-(--status-task-done)/30 bg-(--status-task-done)/10 p-3 text-sm"
            >
              <CheckCircle2 className="size-4 shrink-0 text-(--status-task-done)" />
              <span>
                {setupAlreadyComplete
                  ? "This Telegram connection is active and ready to use."
                  : "Message received from your Telegram account. Your connection is working."}
              </span>
            </div>
          ) : !identityReady ? (
            <p
              role="status"
              className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground"
            >
              Live message detection is skipped because your personal Telegram
              account is not linked. You can finish setup now, or go back to
              link your Telegram account to test a message here.
            </p>
          ) : (
            <p
              role="status"
              className="flex items-center gap-2 text-sm text-muted-foreground"
            >
              <Loader2 className="size-4 animate-spin" />
              Listening for your first Telegram message… (you can finish setup
              at any time)
            </p>
          )}

          <SetupWizardFooter
            disabled={finishSetupMutation.isPending}
            onSaveExit={() => navigate("/apps")}
          >
            <Button
              disabled={finishSetupMutation.isPending}
              onClick={handleFinish}
            >
              {finishSetupMutation.isPending && (
                <Loader2 className="size-4 animate-spin" />
              )}
              Finish setup
            </Button>
          </SetupWizardFooter>
        </div>
      )}
    </div>
  );
}

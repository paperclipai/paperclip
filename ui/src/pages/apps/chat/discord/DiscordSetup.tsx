import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { isAgentStatusInvokable } from "@paperclipai/shared";
import { agentSetupProgressApi } from "@/api/agentSetupProgress";
import { agentsApi } from "@/api/agents";
import { useAccountIdentity } from "@/api/companies-query";
import { authApi } from "@/api/auth";
import { healthApi } from "@/api/health";
import {
  chatEndpointsApi,
  type ChatEndpoint,
  type ChatEndpointSetupAction,
} from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { AgentSelect } from "@/components/AgentMultiSelect";
import { consumeAgentSetupHandoff } from "@/components/AgentSetupProgress";
import { ChatSetupNavigation } from "@/components/chat/ChatSetupNavigation";
import { InlineBanner } from "@/components/InlineBanner";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import {
  chatEndpointSetupPrincipalsQuery,
  chatEndpointSetupResumeQuery,
} from "@/lib/chat-endpoint-setup-query";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate, useSearchParams } from "@/lib/router";
import { sanitizedSetupErrorMessage } from "../chat-setup-error";
import { isChatEndpointRepairing } from "../ChatEndpointSetup";
import { DiscordChannelsStep } from "./DiscordChannelsStep";
import { DiscordCredentialsStep } from "./DiscordCredentialsStep";
import { DiscordIdentityStep } from "./DiscordIdentityStep";
import { DiscordTryStep } from "./DiscordTryStep";
import { discordSetupState } from "./setup-state";

export function DiscordSetup() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { selectedCompanyId, selectedCompany } = useCompany();
  const accountIdentity = useAccountIdentity();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();

  const preselectedAgent = params.get("agentId") ?? "";
  const resumeEndpointId = params.get("resume") ?? "";
  const reconnectRequested = params.get("reconnect") === "1";

  const [agentId, setAgentId] = useState(preselectedAgent);
  const [endpoint, setEndpoint] = useState<ChatEndpoint | null>(null);
  const [applicationId, setApplicationId] = useState("");
  const [botToken, setBotToken] = useState("");
  const [guildId, setGuildId] = useState("");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [viewedStep, setViewedStep] = useState<number | null>(null);
  const [identityReady, setIdentityReady] = useState(false);
  const [channelsVisited, setChannelsVisited] = useState(false);
  const [agentSetupActive, setAgentSetupActive] = useState(false);
  const [cleanupFailure, setCleanupFailure] = useState<{
    progressId: string;
    companyId: string;
    endpointId: string;
    accountId: string;
    message: string;
  } | null>(null);
  const activeSetupProgressRef = useRef<{
    progressId: string | null;
    hasDiscordBot: boolean;
  }>({ progressId: null, hasDiscordBot: false });

  useEffect(() => {
    setBreadcrumbs([
      { label: "Plugins", href: "/apps" },
      { label: "Connect Discord" },
    ]);
    return () => setBreadcrumbs([]);
  }, [setBreadcrumbs]);

  const agentsQuery = useQuery({
    queryKey: ["chat-endpoint-setup-agents", selectedCompanyId],
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });
  const activeEndpointId = resumeEndpointId || endpoint?.id || "";
  const resumeQuery = useQuery(
    chatEndpointSetupResumeQuery(activeEndpointId, {
      enabled: Boolean(resumeEndpointId || (agentSetupActive && endpoint?.id)),
      pollUntilProviderConfigured: agentSetupActive,
    }),
  );
  const resumeView = useQueryView(resumeQuery);

  const previousResumeEndpointIdRef = useRef(resumeEndpointId);
  useEffect(() => {
    if (previousResumeEndpointIdRef.current === resumeEndpointId) return;
    previousResumeEndpointIdRef.current = resumeEndpointId;
    setViewedStep(null);
    setIdentityReady(false);
    setChannelsVisited(false);
    setBotToken("");
    setSetupError(null);
    setCleanupFailure(null);
    if (!resumeEndpointId) {
      setEndpoint(null);
      setAgentId(preselectedAgent);
      setApplicationId("");
      setGuildId("");
    }
  }, [resumeEndpointId, preselectedAgent]);

  useEffect(() => {
    if (!resumeQuery.data || resumeQuery.data.provider !== "discord") return;
    setEndpoint(resumeQuery.data);
    setAgentId(resumeQuery.data.assignedAgentId);
    if (resumeQuery.data.botExternalId) {
      setApplicationId((prev) => prev || resumeQuery.data.botExternalId || "");
    }
    if (resumeQuery.data.providerAccountId) {
      setGuildId((prev) => prev || resumeQuery.data.providerAccountId || "");
    }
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

  const principalsQuery = useQuery(
    chatEndpointSetupPrincipalsQuery(endpoint?.id ?? "", {
      enabled: Boolean(
        endpoint?.id &&
          (endpoint.setup?.step === "test" ||
            endpoint.setup?.step === "complete"),
      ),
      currentUserId,
    }),
  );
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
  const agentName =
    selectedAgent?.name ?? endpoint?.assignedAgentName ?? "your agent";

  const syncEndpointSnapshot = (next: ChatEndpoint) => {
    setEndpoint(next);
    queryClient.setQueryData(["chat-endpoint-setup-resume", next.id], next);
    queryClient.setQueryData(queryKeys.chatEndpoints.detail(next.id), next);
  };

  const createEndpoint = useMutation({
    mutationFn: ({ exit: _exit }: { exit?: boolean }) =>
      chatEndpointsApi.create(selectedCompanyId!, {
        provider: "discord",
        assignedAgentId: agentId,
      }),
    onSuccess: (next, { exit }) => {
      syncEndpointSnapshot(next);
      setViewedStep(exit ? 0 : 1);
      const resumed = new URLSearchParams(params);
      resumed.set("resume", next.id);
      setParams(resumed, { replace: true });
      if (exit) navigate("/apps");
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't start setup",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const cleanupSetupHandoff = useMutation({
    mutationFn: async (target: {
      progressId: string;
      companyId: string;
      endpointId: string;
      accountId: string;
      hasDiscordBot: boolean;
    }) => {
      if (target.hasDiscordBot) {
        await agentSetupProgressApi.consumeDiscordBot(target.progressId);
      }
      return target;
    },
    onSuccess: (target) => {
      setCleanupFailure((prev) =>
        prev?.progressId === target.progressId ? null : prev,
      );
      consumeAgentSetupHandoff(queryClient, {
        accountId: target.accountId,
        companyId: target.companyId,
        purpose: "discord_bot_connection",
        subjectId: target.endpointId,
        progressId: target.progressId,
      });
    },
    onError: (error, target) => {
      const message = describeError(error).body;
      setCleanupFailure({
        progressId: target.progressId,
        companyId: target.companyId,
        endpointId: target.endpointId,
        accountId: target.accountId,
        message,
      });
      pushToast({
        title: "Couldn't clear temporary setup handoff",
        body: message,
        tone: "error",
      });
    },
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
      const activeProgress = activeSetupProgressRef.current;
      activeSetupProgressRef.current = {
        progressId: null,
        hasDiscordBot: false,
      };
      if (activeProgress.progressId) {
        cleanupSetupHandoff.mutate({
          progressId: activeProgress.progressId,
          companyId: next.companyId,
          endpointId: next.id,
          accountId: accountIdentity.userId ?? "anonymous",
          hasDiscordBot: activeProgress.hasDiscordBot,
        });
      }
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
  const allowIdentitySkip = Boolean(
    endpoint?.activatedAt || endpoint?.allowUnlinkedPeople,
  );

  const navState = discordSetupState({
    endpoint,
    repairing,
    identityReady,
    allowIdentitySkip,
    channelsVisited,
  });

  const step =
    viewedStep !== null && viewedStep <= navState.availableStep
      ? viewedStep
      : navState.defaultStep;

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

  const handleSubmitCredentials = () => {
    if (!endpoint) return;
    const credentialsSaved = Boolean(
      endpoint.setup?.botTokenConfigured ??
        (endpoint.botExternalId && endpoint.providerAccountId),
    );
    const trimmedAppId = applicationId.trim();
    const trimmedGuildId = guildId.trim();
    const trimmedToken = botToken.trim();
    const credentials: Record<string, string> = {};
    if (trimmedAppId) credentials.applicationId = trimmedAppId;
    if (trimmedGuildId) credentials.guildId = trimmedGuildId;
    if (trimmedToken) credentials.botToken = trimmedToken;
    setupAction.mutate({
      action: repairing || credentialsSaved ? "reconnect" : "configure",
      ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
    });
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
        Loading Discord setup…
      </div>
    );
  }

  if (resumeEndpointId && resumeView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={resumeQuery.error}
        action="load this Discord connection"
        onRetry={resumeView.retry}
        retrying={resumeView.isFetching}
      />
    );
  }

  if (
    resumeEndpointId &&
    resumeQuery.data &&
    resumeQuery.data.provider !== "discord"
  ) {
    return (
      <div className="max-w-2xl space-y-4">
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive"
        >
          This connection is not a Discord bot endpoint and cannot be resumed in
          Discord setup.
        </div>
        <Button variant="outline" onClick={() => navigate("/apps")}>
          Back to Plugins
        </Button>
      </div>
    );
  }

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

      {cleanupFailure ? (
        <InlineBanner
          tone="warning"
          data-testid="discord-handoff-cleanup-warning"
          title="Couldn’t clear temporary setup handoff"
          actions={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={cleanupSetupHandoff.isPending}
              onClick={() =>
                cleanupSetupHandoff.mutate({
                  ...cleanupFailure,
                  hasDiscordBot: true,
                })
              }
            >
              {cleanupSetupHandoff.isPending && (
                <Loader2 className="size-3.5 animate-spin" />
              )}
              Retry cleanup
            </Button>
          }
        >
          Your Discord bot is connected, but Paperclip couldn’t delete the
          temporary agent setup credentials ({cleanupFailure.message}). Retry
          cleanup to remove them.
        </InlineBanner>
      ) : null}

      {step === 0 && (
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">Choose an agent for Discord</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              This agent is permanent for this Discord bot connection (1:1
              binding). Create another Discord connection to represent a
              different agent.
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

      {step === 1 && endpoint && (
        <DiscordCredentialsStep
          endpoint={endpoint}
          companyPrefix={selectedCompany?.issuePrefix ?? null}
          agentName={agentName}
          repairing={repairing}
          applicationId={applicationId}
          botToken={botToken}
          guildId={guildId}
          setupError={setupError}
          submitting={setupAction.isPending}
          onAgentProgressIdChange={(state) => {
            activeSetupProgressRef.current = state;
          }}
          onAgentProgressActiveChange={setAgentSetupActive}
          onAgentProgressFinished={() => {
            if (activeEndpointId) void resumeQuery.refetch();
          }}
          onApplicationIdChange={setApplicationId}
          onBotTokenChange={setBotToken}
          onGuildIdChange={setGuildId}
          onSubmit={handleSubmitCredentials}
          onContinueWithSaved={() => setViewedStep(2)}
          onSaveExit={() => navigate("/apps")}
        />
      )}

      {step === 2 && endpoint && (
        <DiscordIdentityStep
          endpoint={endpoint}
          agentName={agentName}
          allowSkipForReconnect={allowIdentitySkip}
          onEndpointSaved={syncEndpointSnapshot}
          onLinkedChange={setIdentityReady}
          onConnected={() => setViewedStep(3)}
          onSaveExit={() => navigate("/apps")}
        />
      )}

      {step === 3 && endpoint && (
        <DiscordChannelsStep
          endpoint={endpoint}
          agentName={agentName}
          onEndpointSaved={syncEndpointSnapshot}
          onContinue={() => {
            setChannelsVisited(true);
            setViewedStep(4);
          }}
          onSaveExit={() => navigate("/apps")}
        />
      )}

      {step === 4 && endpoint && (
        <DiscordTryStep
          endpoint={endpoint}
          agentName={agentName}
          identityReady={identityReady}
          finishing={finishSetupMutation.isPending}
          onFinish={handleFinish}
          onSaveExit={() => navigate("/apps")}
        />
      )}
    </div>
  );
}

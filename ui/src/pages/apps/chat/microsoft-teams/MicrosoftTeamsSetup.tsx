import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import {
  isAgentStatusInvokable,
  resolveAgentAppearance,
} from "@paperclipai/shared";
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
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { agentAvatarUrl } from "@/lib/agent-avatar-url";
import {
  chatEndpointSetupPrincipalsQuery,
  chatEndpointSetupResumeQuery,
} from "@/lib/chat-endpoint-setup-query";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate, useSearchParams } from "@/lib/router";
import { sanitizedSetupErrorMessage } from "../chat-setup-error";
import { isChatEndpointRepairing } from "../ChatEndpointSetup";
import { MicrosoftTeamsCredentialsStep } from "./MicrosoftTeamsCredentialsStep";
import { MicrosoftTeamsIdentityStep } from "./MicrosoftTeamsIdentityStep";
import { MicrosoftTeamsPackageStep } from "./MicrosoftTeamsPackageStep";
import { MicrosoftTeamsTryStep } from "./MicrosoftTeamsTryStep";
import {
  markMicrosoftTeamsPackageDone,
  microsoftTeamsSetupState,
  readMicrosoftTeamsPackageDone,
} from "./setup-state";

export function MicrosoftTeamsSetup() {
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
  const [clientId, setClientId] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [viewedStep, setViewedStep] = useState<number | null>(null);
  const [packageDone, setPackageDone] = useState(false);
  const [identityReady, setIdentityReady] = useState(false);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Plugins", href: "/apps" },
      { label: "Connect Microsoft Teams" },
    ]);
    return () => setBreadcrumbs([]);
  }, [setBreadcrumbs]);

  const agentsQuery = useQuery({
    ...companyAgentsQuery(selectedCompanyId ?? ""),
    enabled: Boolean(selectedCompanyId),
  });
  const resumeQuery = useQuery(
    chatEndpointSetupResumeQuery(resumeEndpointId, {
      enabled: Boolean(resumeEndpointId),
    }),
  );
  const resumeView = useQueryView(resumeQuery);

  const previousResumeEndpointIdRef = useRef(resumeEndpointId);
  useEffect(() => {
    if (previousResumeEndpointIdRef.current === resumeEndpointId) return;
    previousResumeEndpointIdRef.current = resumeEndpointId;
    setViewedStep(null);
    setIdentityReady(false);
    setClientId("");
    setTenantId("");
    setClientSecret("");
    setSetupError(null);
    if (!resumeEndpointId) {
      setEndpoint(null);
      setAgentId(preselectedAgent);
      setPackageDone(false);
    }
  }, [resumeEndpointId, preselectedAgent]);

  useEffect(() => {
    if (!resumeQuery.data) return;
    setEndpoint(resumeQuery.data);
    setAgentId(resumeQuery.data.assignedAgentId);
    setPackageDone(
      readMicrosoftTeamsPackageDone(
        resumeQuery.data.companyId,
        resumeQuery.data.id,
      ),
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
  const avatarUrl = selectedAgent
    ? agentAvatarUrl(
        resolveAgentAppearance(selectedAgent.appearance, selectedAgent.id),
        128,
        1,
        "rest",
      )
    : endpoint?.assignedAgentId
      ? agentAvatarUrl(
          resolveAgentAppearance(null, endpoint.assignedAgentId),
          128,
          1,
          "rest",
        )
      : null;

  const syncEndpointSnapshot = (next: ChatEndpoint) => {
    setEndpoint(next);
    queryClient.setQueryData(["chat-endpoint-setup-resume", next.id], next);
    queryClient.setQueryData(queryKeys.chatEndpoints.detail(next.id), next);
  };

  const createEndpoint = useMutation({
    mutationFn: ({ exit: _exit }: { exit?: boolean }) =>
      chatEndpointsApi.create(selectedCompanyId!, {
        provider: "microsoft-teams",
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
      setClientSecret("");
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

  const navState = microsoftTeamsSetupState({
    endpoint,
    repairing,
    packageDone,
    identityReady,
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

  const handleMarkPackageDone = () => {
    if (endpoint) {
      markMicrosoftTeamsPackageDone(endpoint.companyId, endpoint.id);
    }
    setPackageDone(true);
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
        Loading Microsoft Teams setup…
      </div>
    );
  }

  if (resumeEndpointId && resumeView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={resumeQuery.error}
        action="load this Microsoft Teams connection"
        onRetry={resumeView.retry}
        retrying={resumeView.isFetching}
      />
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

      {step === 0 && (
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">
              Choose an agent for Microsoft Teams
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              This agent is permanent for this Microsoft Teams bot connection.
              Create another Microsoft Teams connection to represent a different
              agent.
            </p>
          </div>
          {endpoint ? (
            <Input
              aria-label="Assigned agent"
              value={
                endpoint.assignedAgentName ?? selectedAgent?.name ?? agentId
              }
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
              disabled={!agentId || createEndpoint.isPending}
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
        <MicrosoftTeamsCredentialsStep
          endpoint={endpoint}
          agentName={agentName}
          repairing={repairing}
          packageDone={packageDone}
          clientId={clientId}
          tenantId={tenantId}
          clientSecret={clientSecret}
          setupError={setupError}
          isSubmitting={setupAction.isPending}
          onClientIdChange={setClientId}
          onTenantIdChange={setTenantId}
          onClientSecretChange={setClientSecret}
          onContinueWithSavedCredentials={setViewedStep}
          onSubmitCredentials={(input) => setupAction.mutate(input)}
          onSaveExit={() => navigate("/apps")}
        />
      )}

      {step === 2 && endpoint && (
        <MicrosoftTeamsPackageStep
          endpoint={endpoint}
          agentName={agentName}
          avatarUrl={avatarUrl}
          onEndpointSaved={syncEndpointSnapshot}
          onPackageDownloaded={() => {
            handleMarkPackageDone();
            setViewedStep(2);
          }}
          onContinue={() => {
            handleMarkPackageDone();
            setViewedStep(3);
          }}
          onSaveExit={() => navigate("/apps")}
        />
      )}

      {step === 3 && endpoint && (
        <MicrosoftTeamsIdentityStep
          endpoint={endpoint}
          agentName={agentName}
          onEndpointSaved={syncEndpointSnapshot}
          onLinkedChange={setIdentityReady}
          onJustLinked={() => setViewedStep(3)}
          onConnected={() => {
            setIdentityReady(true);
            setViewedStep(4);
          }}
          onSaveExit={() => navigate("/apps")}
        />
      )}

      {step === 4 && endpoint && (
        <MicrosoftTeamsTryStep
          endpoint={endpoint}
          agentName={agentName}
          identityReady={identityReady}
          isFinishing={finishSetupMutation.isPending}
          onFinish={handleFinish}
          onSaveExit={() => navigate("/apps")}
        />
      )}
    </div>
  );
}

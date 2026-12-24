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
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate, useSearchParams } from "@/lib/router";
import { cn } from "@/lib/utils";
import { sanitizedSetupErrorMessage } from "../chat-setup-error";
import { isChatEndpointRepairing } from "../ChatEndpointSetup";
import { MicrosoftTeamsIdentityStep } from "./MicrosoftTeamsIdentityStep";
import { MicrosoftTeamsPackageStep } from "./MicrosoftTeamsPackageStep";
import {
  markMicrosoftTeamsPackageDone,
  microsoftTeamsMessagingEndpointSupport,
  microsoftTeamsSetupState,
  readMicrosoftTeamsPackageDone,
  validateMicrosoftTeamsCredentials,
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
  const [endpointCopied, setEndpointCopied] = useState(false);
  const [endpointCopyError, setEndpointCopyError] = useState(false);
  const [starterCopied, setStarterCopied] = useState(false);
  const [starterCopyError, setStarterCopyError] = useState(false);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Plugins", href: "/apps" },
      { label: "Connect Microsoft Teams" },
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
  const agentName =
    selectedAgent?.name ?? endpoint?.assignedAgentName ?? "your agent";
  const avatarUrl = selectedAgent
    ? agentAvatarUrl(
        resolveAgentAppearance(selectedAgent.appearance, selectedAgent.id),
        512,
        1,
        "rest",
      )
    : endpoint?.assignedAgentId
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

  const setupAlreadyComplete =
    endpoint?.setup?.step === "complete" && endpoint.status === "active";

  const testStatusQuery = useQuery({
    queryKey: ["chat-endpoint-setup-test-status", endpoint?.id],
    queryFn: () => chatEndpointsApi.setupTestStatus(endpoint!.id),
    enabled: Boolean(
      endpoint?.id && step === 4 && identityReady && !setupAlreadyComplete,
    ),
    refetchInterval: 2_000,
  });

  const credentialsSaved = Boolean(
    endpoint?.providerAccountId &&
      endpoint?.botExternalId &&
      (endpoint.status !== "attention" || endpoint.setup?.webhookVerifiedAt),
  );
  const credentialValidation = validateMicrosoftTeamsCredentials({
    clientId,
    tenantId,
    clientSecret,
    credentialsSaved: credentialsSaved || repairing,
  });
  const messagingEndpoint = endpoint?.setup?.messagingEndpoint ?? null;
  const messagingSupport =
    microsoftTeamsMessagingEndpointSupport(messagingEndpoint);
  const hasAnyTypedCredential = Boolean(
    clientId.trim() || tenantId.trim() || clientSecret.trim(),
  );
  const canContinueWithSavedCredentials =
    !repairing && credentialsSaved && !hasAnyTypedCredential;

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
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">
              {repairing
                ? `Reconnect ${agentName} in Microsoft Teams`
                : `Connect ${agentName} to Microsoft Teams`}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {repairing
                ? "Reconnect verifies this same Microsoft app, tenant, and bot identity. It does not upload or reinstall the Teams app. Leave credentials blank to reuse the saved values."
                : "Create a single-tenant Microsoft Entra app registration and Azure Bot, then enter their credentials below."}
            </p>
          </div>

          <div className="rounded-lg border border-border bg-muted/40 p-3.5 text-sm text-muted-foreground">
            Requires a Microsoft 365 work or school organization where you can
            register an Entra app, create an Azure Bot, and upload a custom
            Teams app. Personal or free Teams accounts at{" "}
            <code className="font-mono">teams.live.com</code> cannot complete
            this setup. Supports Microsoft 365 commercial cloud tenants only;
            GCC, GCC High, DoD, and Microsoft 365 operated by 21Vianet are not
            supported yet.
          </div>

          {messagingSupport === "missing_https" && (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="space-y-1">
                <p className="font-medium text-destructive">
                  Public HTTPS messaging endpoint required
                </p>
                <p className="text-muted-foreground">
                  Azure Bot Service cannot deliver Microsoft Teams webhooks to
                  localhost or plain HTTP. Configure{" "}
                  <code className="font-mono">PAPERCLIP_PUBLIC_URL</code> (or{" "}
                  <code className="font-mono">
                    PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL
                  </code>
                  ) with a public HTTPS URL before connecting.{" "}
                  <a
                    href="https://docs.paperclip.ing/reference/deploy/https/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline underline-offset-4 text-foreground"
                  >
                    HTTPS setup guide{" "}
                    <ExternalLink className="inline size-3" />
                  </a>
                </p>
              </div>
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

          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm">
              <a
                href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade"
                target="_blank"
                rel="noopener noreferrer"
              >
                Open Microsoft Entra <ExternalLink className="size-3.5" />
              </a>
            </Button>
            <Button asChild variant="outline" size="sm">
              <a
                href="https://portal.azure.com/#create/Microsoft.AzureBot"
                target="_blank"
                rel="noopener noreferrer"
              >
                Create Azure Bot <ExternalLink className="size-3.5" />
              </a>
            </Button>
          </div>

          <div className="space-y-1.5">
            <p className="text-sm font-medium">Paperclip messaging endpoint</p>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 p-3">
              <code
                className={cn(
                  "break-all font-mono text-xs",
                  !messagingEndpoint && "text-muted-foreground",
                )}
              >
                {messagingEndpoint ??
                  "Configure a public HTTPS URL to generate this messaging endpoint"}
              </code>
              {messagingEndpoint ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void copyTextToClipboard(messagingEndpoint).then(
                      () => {
                        setEndpointCopied(true);
                        setEndpointCopyError(false);
                      },
                      () => setEndpointCopyError(true),
                    );
                  }}
                >
                  <Copy className="size-4" />
                  {endpointCopied ? "Copied" : "Copy URL"}
                </Button>
              ) : null}
            </div>
            {endpointCopyError ? (
              <p role="alert" className="text-xs text-destructive">
                Couldn&apos;t copy the messaging endpoint. Select and copy it
                above.
              </p>
            ) : null}
          </div>

          <ol className="list-decimal space-y-2.5 pl-5 text-sm">
            <li>
              <strong>Microsoft Entra admin center · App registrations</strong>:
              select <strong>New registration</strong>, choose{" "}
              <strong>
                Accounts in this organizational directory only (Single tenant)
              </strong>
              , and select <strong>Register</strong>. Copy{" "}
              <strong>Application (client) ID</strong> and{" "}
              <strong>Directory (tenant) ID</strong>, then open{" "}
              <strong>Certificates &amp; secrets · Client secrets</strong>,
              select <strong>New client secret</strong>, and copy its{" "}
              <strong>Value</strong> (not Secret ID).
            </li>
            <li>
              <strong>Azure · Create Azure Bot</strong>: set{" "}
              <strong>Type of App</strong> to <strong>Single Tenant</strong>,
              choose <strong>Use existing app registration</strong>, and enter
              the Application ID and Tenant ID. Open{" "}
              <strong>Settings · Configuration</strong> to paste the{" "}
              <strong>Paperclip messaging endpoint</strong> above, then open{" "}
              <strong>Settings · Channels</strong> and enable{" "}
              <strong>Microsoft Teams</strong>.
            </li>
          </ol>

          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor="teams-client-id"
                  className="text-sm font-medium"
                >
                  Application / Client ID
                </label>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Where to find the Entra Application ID"
                      className="inline-flex text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                    >
                      <CircleHelp className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent
                    className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
                  >
                    In Microsoft Entra · App registrations · Overview, copy the
                    36-character Application (client) ID UUID. Reuse this same
                    ID in Azure Bot.
                  </TooltipContent>
                </Tooltip>
              </div>
              <Input
                id="teams-client-id"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  credentialsSaved && endpoint.botExternalId
                    ? `${endpoint.botExternalId} (saved)`
                    : "11111111-2222-4333-8444-555555555555"
                }
                value={clientId}
                aria-invalid={
                  Boolean(credentialValidation.clientId.error) || undefined
                }
                aria-describedby={
                  credentialValidation.clientId.error
                    ? "teams-client-id-error"
                    : undefined
                }
                onChange={(event) => setClientId(event.target.value)}
              />
              {credentialValidation.clientId.error ? (
                <p
                  id="teams-client-id-error"
                  role="alert"
                  className="text-sm text-destructive"
                >
                  {credentialValidation.clientId.error}
                </p>
              ) : null}
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor="teams-tenant-id"
                  className="text-sm font-medium"
                >
                  Directory / Tenant ID
                </label>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Where to find the Entra Tenant ID"
                      className="inline-flex text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                    >
                      <CircleHelp className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent
                    className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
                  >
                    In Microsoft Entra · App registrations · Overview, copy the
                    36-character Directory (tenant) ID UUID (not your
                    onmicrosoft.com domain or &quot;common&quot;).
                  </TooltipContent>
                </Tooltip>
              </div>
              <Input
                id="teams-tenant-id"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  credentialsSaved && endpoint.providerAccountId
                    ? `${endpoint.providerAccountId} (saved)`
                    : "22222222-3333-4444-8555-666666666666"
                }
                value={tenantId}
                aria-invalid={
                  Boolean(credentialValidation.tenantId.error) || undefined
                }
                aria-describedby={
                  credentialValidation.tenantId.error
                    ? "teams-tenant-id-error"
                    : undefined
                }
                onChange={(event) => setTenantId(event.target.value)}
              />
              {credentialValidation.tenantId.error ? (
                <p
                  id="teams-tenant-id-error"
                  role="alert"
                  className="text-sm text-destructive"
                >
                  {credentialValidation.tenantId.error}
                </p>
              ) : null}
              {credentialValidation.sameIdWarning ? (
                <p
                  role="status"
                  className="rounded-md border border-(--status-task-todo)/30 bg-(--status-task-todo)/10 p-2.5 text-xs text-foreground"
                >
                  {credentialValidation.sameIdWarning}
                </p>
              ) : null}
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor="teams-client-secret"
                  className="text-sm font-medium"
                >
                  Client secret value
                </label>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Where to find the Entra secret Value column"
                      className="inline-flex text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                    >
                      <CircleHelp className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent
                    className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
                  >
                    In Microsoft Entra · Certificates &amp; secrets · Client
                    secrets, copy the Value column right after creating the
                    secret — never the UUID in the Secret ID column.
                  </TooltipContent>
                </Tooltip>
              </div>
              <Input
                id="teams-client-secret"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  credentialsSaved || repairing
                    ? "Saved — leave blank to keep"
                    : "Paste the Value column from Certificates & secrets"
                }
                value={clientSecret}
                aria-invalid={
                  Boolean(credentialValidation.clientSecret.error) || undefined
                }
                aria-describedby={
                  credentialValidation.clientSecret.error
                    ? "teams-client-secret-error"
                    : undefined
                }
                onChange={(event) => setClientSecret(event.target.value)}
              />
              {credentialValidation.clientSecret.error ? (
                <p
                  id="teams-client-secret-error"
                  role="alert"
                  className="text-sm text-destructive"
                >
                  {credentialValidation.clientSecret.error}
                </p>
              ) : null}
            </div>
          </div>

          <SetupWizardFooter
            disabled={setupAction.isPending}
            onSaveExit={() => navigate("/apps")}
          >
            <Button
              disabled={
                setupAction.isPending ||
                messagingSupport === "missing_https" ||
                !credentialValidation.canSubmit
              }
              onClick={() => {
                if (canContinueWithSavedCredentials) {
                  setViewedStep(packageDone ? 3 : 2);
                  return;
                }
                const nextCredentials: Record<string, string> = {};
                if (clientId.trim()) {
                  nextCredentials.clientId = clientId.trim();
                }
                if (tenantId.trim()) {
                  nextCredentials.tenantId = tenantId.trim();
                }
                if (clientSecret.trim()) {
                  nextCredentials.clientSecret = clientSecret.trim();
                }
                setupAction.mutate({
                  action:
                    repairing || credentialsSaved ? "reconnect" : "configure",
                  ...(Object.keys(nextCredentials).length > 0
                    ? { credentials: nextCredentials }
                    : {}),
                });
              }}
            >
              {setupAction.isPending && (
                <Loader2 className="size-4 animate-spin" />
              )}
              {canContinueWithSavedCredentials
                ? "Continue"
                : repairing || credentialsSaved
                  ? "Reconnect Microsoft app"
                  : "Verify Microsoft credentials"}
            </Button>
          </SetupWizardFooter>
        </div>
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
        <div className="space-y-5">
          <div>
            <h1 className="text-xl font-bold">
              Try {agentName} in Microsoft Teams
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Optional. Send a quick message in Microsoft Teams to see your
              agent reply, or finish setup now.
            </p>
          </div>

          <ol className="list-decimal space-y-3 pl-5 text-sm">
            <li>
              <a
                href={endpoint.setup?.providerUrl ?? "https://teams.microsoft.com/"}
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                Open Microsoft Teams <ExternalLink className="inline size-3" />
              </a>{" "}
              and open your direct message with <strong>{agentName}</strong>.
            </li>
            <li>
              Send a message:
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
              {starterCopyError ? (
                <p role="alert" className="mt-1 text-sm text-destructive">
                  Couldn&apos;t copy the message. Select and copy it above.
                </p>
              ) : null}
            </li>
            <li>
              To talk in a team channel later, install the app in that team,
              enable the channel under <strong>Allowed Channels</strong>, and
              select <strong>@{agentName}</strong> from Teams&apos;{" "}
              <code className="font-mono">@mention</code> suggestions when
              starting a new post.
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
                  ? "This Microsoft Teams connection is active and ready to use."
                  : "Message received from your Microsoft Teams account. Your connection is working."}
              </span>
            </div>
          ) : (
            <p
              role="status"
              className="flex items-center gap-2 text-sm text-muted-foreground"
            >
              <Loader2 className="size-4 animate-spin" />
              Listening for your first Microsoft Teams message… (you can finish
              setup at any time)
            </p>
          )}

          <SetupWizardFooter
            disabled={finishSetupMutation.isPending}
            onSaveExit={() => navigate("/apps")}
          >
            <Button
              disabled={
                finishSetupMutation.isPending ||
                (!setupAlreadyComplete && !endpoint.setup?.webhookVerifiedAt)
              }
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

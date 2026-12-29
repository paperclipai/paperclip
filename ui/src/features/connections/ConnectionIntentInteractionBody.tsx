import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Clock,
  Loader2,
  Plug,
  RotateCcw,
  XCircle,
} from "lucide-react";
import {
  AI_CONNECTION_CAPABILITIES,
  aiProviderSchema,
  isSatisfiedConnectionIntent,
  projectRepairedAiAuthInterruption,
  type AiAuthMethod,
  type ConnectionIntentInteraction,
  type Issue,
} from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { AgentMailIntentSetup } from "./AgentMailIntentSetup";
import { connectionIntentsApi } from "@/api/connection-intents";
import { aiConnectionsApi } from "@/api/ai-connections";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { AiConnectionCredentialStep } from "@/components/ai-connections/AiConnectionCredentialStep";
import { AiProviderSetup } from "@/components/ai-connections/AiProviderSetup";
import { defaultAiConnectionName } from "@/components/ai-connections/model";
import { AppLogo } from "@/pages/apps/AppLogo";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  ConnectionSetupFlow,
  type ConnectionSetupCompletion,
  type ConnectionSetupFlowProps,
} from "./ConnectionSetupFlow";

import { DecisionCardFooter } from "@/components/DecisionCardFooter";
import { NeedsYouPanel, NeedsYouPanelNote, NeedsYouPanelRow } from "@/components/coordinator/NeedsYouCardKit";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

export interface ConnectionIntentInteractionBodyProps {
  footerSlot?: ReactNode;
  /** A Needs You card (PAP-775): the service in an inset panel, the verbs in the footer. */
  compact?: boolean;
  /** The Needs You page's artifact row, first in the panel. */
  artifactRow?: ReactNode;
  interaction: ConnectionIntentInteraction;
  currentUserId?: string | null;
  addresseeLabel: string;
  addresseeName?: string;
  renderSetup?: (props: ConnectionSetupFlowProps) => ReactNode;
}

export function ConnectionIntentInteractionBody({
  footerSlot,
  compact = false,
  artifactRow,
  interaction,
  currentUserId,
  addresseeLabel,
  addresseeName,
  renderSetup,
}: ConnectionIntentInteractionBodyProps) {
  const [open, setOpen] = useState(false);
  const [adoptionConnectionId, setAdoptionConnectionId] = useState<string | null>(null);
  const focusTargetRef = useRef<HTMLDivElement>(null);
  const setupGeneration = useRef(0);
  const generation = setupGeneration.current;
  const closeSetup = () => {
    setupGeneration.current += 1;
    selectAiAccountMutation.reset();
    usePersonalAiAccountMutation.reset();
    switchToResponsibleDefaultMutation.reset();
    setOpen(false);
  };
  const queryClient = useQueryClient();
  const isAddressee = Boolean(
    currentUserId && interaction.addresseeUserId === currentUserId,
  );
  const isPending = interaction.status === "pending";
  const isAi = interaction.payload.purpose === "ai";
  const isChatHandoff = Boolean(interaction.payload.savedSetup);
  const provider = isAi ? aiProviderSchema.safeParse(interaction.payload.serviceSlug).data : undefined;
  const serviceName = provider ? AI_CONNECTION_CAPABILITIES[provider].name : interaction.payload.serviceName;
  const isEmail = interaction.payload.purpose === "channel" && interaction.payload.serviceSlug === "agentmail";
  const serviceLogo = <AppLogo
    name={interaction.payload.serviceName}
    brandKey={interaction.payload.serviceSlug.startsWith("connection:") ? undefined : interaction.payload.serviceSlug}
    logoUrl={interaction.payload.serviceLogoUrl}
    darkLogoUrl={interaction.payload.serviceDarkLogoUrl}
    size={20}
    compact
  />;
  const accessRequest = interaction.payload.accessRequest;
  const agentQuery = useQuery({
    queryKey: ["agents", "detail", interaction.payload.requestingAgentId, interaction.companyId],
    queryFn: () => agentsApi.get(interaction.payload.requestingAgentId, interaction.companyId),
    enabled: Boolean(accessRequest) && isPending,
  });
  const focusTargetId = `connection-intent-focus-target-${interaction.id}`;

  const invalidateTask = async (
    updatedInteraction?: ConnectionIntentInteraction,
  ) => {
    if (updatedInteraction) {
      queryClient.setQueriesData<ConnectionIntentInteraction[]>(
        { queryKey: ["issues", "interactions"] },
        (current) =>
          current?.map((candidate) =>
            candidate.id === updatedInteraction.id
              ? updatedInteraction
              : candidate,
          ),
      );
      if (
        Boolean(updatedInteraction.sourceRunId)
        && isSatisfiedConnectionIntent(updatedInteraction, { purpose: "ai", excludeAgentSetup: true })
      ) {
        queryClient.setQueriesData<Issue>(
          { queryKey: ["issues", "detail"] },
          (current) => {
            if (
              !current
              || !current.interruption
              || current.id !== updatedInteraction.issueId
              || current.interruption.observedRunId !== updatedInteraction.sourceRunId
            ) {
              return current;
            }
            return {
              ...current,
              interruption: projectRepairedAiAuthInterruption(current.interruption),
            };
          },
        );
      }
    }
    await Promise.all([
      // Task routes may key these caches by either UUID or human identifier.
      // Prefix invalidation reaches the mounted task without requiring that
      // routing identity to leak into the reusable interaction card.
      queryClient.invalidateQueries({ queryKey: ["connection-intent", interaction.id, "setup-options"] }),
      queryClient.invalidateQueries({ queryKey: ["issues", "interactions"] }),
      queryClient.invalidateQueries({ queryKey: ["issues", "detail"] }),
      queryClient.invalidateQueries({ queryKey: ["issues", "live-runs"] }),
      queryClient.invalidateQueries({ queryKey: ["issues", "active-run"] }),
      queryClient.invalidateQueries({ queryKey: ["issues", "runs"] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.allRecoveryActions(interaction.issueId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(interaction.companyId) }),
    ]);
  };
  const returnFocusToCard = () => {
    // Completing an intent can move it from the composer takeover to the
    // durable timeline. That replaces this component instance, so its ref can
    // be cleared before focus restoration runs. Retry for a few paint frames
    // and resolve the stable interaction-specific target from the new host.
    const focusCurrentTarget = (remainingAttempts: number) => {
      window.requestAnimationFrame(() => {
        const target =
          document.getElementById(focusTargetId) ?? focusTargetRef.current;
        target?.focus();
        if (remainingAttempts > 1) {
          focusCurrentTarget(remainingAttempts - 1);
        }
      });
    };
    focusCurrentTarget(3);
  };

  const setupQuery = useQuery({
    queryKey: ["connection-intent", interaction.id, "setup-options"],
    queryFn: () => connectionIntentsApi.setupOptions(interaction.id),
    enabled: isAddressee && isPending,
    staleTime: 30_000,
    refetchInterval: isPending && (open || interaction.payload.phase === "authorizing") ? 2_000 : false,
  });
  const setupView = useQueryView(setupQuery);
  // Loaded options stay usable through a transient refetch failure (`stale`);
  // only a real failure, or nothing loaded yet, shows the setup placeholder.
  const setupUnavailable = setupQuery.isLoading || setupView.kind === "reconnecting" || setupView.kind === "error";

  useEffect(() => {
    const current = setupQuery.data?.interaction;
    if (current && current.status !== "pending" && isPending) {
      void invalidateTask(current);
      setOpen(false);
      returnFocusToCard();
    }
  }, [setupQuery.data?.interaction, isPending]);

  const completeMutation = useMutation({
    mutationFn: (connectionId: string) =>
      connectionIntentsApi.complete(interaction.id, connectionId),
    onSuccess: async (updatedInteraction) => {
      await invalidateTask(updatedInteraction);
      setOpen(false);
      returnFocusToCard();
    },
  });
  const adoptMutation = useMutation({
    mutationFn: (connectionId: string) => agentsApi.adoptAiConnection(
      interaction.payload.requestingAgentId, interaction.id, connectionId, interaction.companyId,
    ),
    onSuccess: async (updatedInteraction) => {
      await Promise.all([
        invalidateTask(updatedInteraction),
        queryClient.invalidateQueries({ queryKey: ["agents"] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(interaction.companyId) }),
      ]);
      setAdoptionConnectionId(null);
      setOpen(false);
      returnFocusToCard();
    },
  });
  const declineMutation = useMutation({
    mutationFn: () => connectionIntentsApi.decline(interaction.id),
    onSuccess: async (updatedInteraction) => {
      await invalidateTask(updatedInteraction);
      setOpen(false);
      returnFocusToCard();
    },
  });
  const phaseMutation = useMutation({
    mutationFn: (phase: ConnectionIntentInteraction["payload"]["phase"]) =>
      connectionIntentsApi.setPhase(interaction.id, phase),
    onSuccess: invalidateTask,
  });
  const mutatePhase = phaseMutation.mutate;
  const handlePhaseChange = useCallback(
    (phase: ConnectionIntentInteraction["payload"]["phase"]) =>
      mutatePhase(phase),
    [mutatePhase],
  );

  const finishNewConnection = async (completion: ConnectionSetupCompletion) => {
    // A completed credential save survives cancellation, but an abandoned form
    // must not accept the task request (even if a new form has since opened).
    if (isAi && generation !== setupGeneration.current) {
      await setupQuery.refetch();
      return;
    }
    if (completion.resolvedByCallback) {
      // A browser message cannot establish authorization. Read the durable result.
      const verified = await setupQuery.refetch();
      if (verified.data?.interaction.status !== "accepted") return;
      await invalidateTask(verified.data.interaction);
      setOpen(false);
      returnFocusToCard();
      return;
    }
    if (setupQuery.data?.aiConnectionRequiresAdoption) {
      setAdoptionConnectionId(completion.connectionId);
    } else {
      completeMutation.mutate(completion.connectionId);
    }
  };

  const selectAiAccountMutation = useMutation({
    mutationFn: async (result: { connectionId: string; grantId: string; method: AiAuthMethod; generation: number }) => {
      if (result.generation !== setupGeneration.current) {
        await setupQuery.refetch();
        return;
      }
      const binding = setupQuery.data?.aiConnection;
      const previous = setupQuery.data?.aiRepair?.connection;
      if (binding && previous && result.connectionId !== previous.id) {
        if (binding.mode === "responsible_user") {
          await aiConnectionsApi.setDefault(interaction.companyId, result.grantId);
        } else {
          const agent = await agentsApi.get(interaction.payload.requestingAgentId, interaction.companyId);
          const current = agent.runtimeConfig.aiConnection;
          if (!current || current.mode === "responsible_user" || current.mode === "router" || current.connectionId !== previous.id || current.grantId !== previous.grantId) {
            throw new Error("The agent’s AI connection changed. Reload the task and try again.");
          }
          if (result.generation !== setupGeneration.current) return;
          await agentsApi.update(agent.id, {
            runtimeConfig: { ...agent.runtimeConfig, aiConnection: { ...binding, method: result.method, connectionId: result.connectionId, grantId: result.grantId } },
          }, interaction.companyId);
        }
        await queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(interaction.companyId) });
      }
      if (result.generation === setupGeneration.current) await finishNewConnection(result);
    },
  });

  const usePersonalAiAccountMutation = useMutation({
    mutationFn: async (account: { id: string; grantId: string; isDefault: boolean }) => {
      if (!account.isDefault) {
        await aiConnectionsApi.setDefault(interaction.companyId, account.grantId);
        await queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(interaction.companyId) });
      }
      return connectionIntentsApi.complete(interaction.id, account.id);
    },
    onSuccess: async (updatedInteraction) => {
      await invalidateTask(updatedInteraction);
      setOpen(false);
      returnFocusToCard();
    },
  });

  const switchToResponsibleDefaultMutation = useMutation({
    mutationFn: async () => {
      const binding = setupQuery.data?.aiConnection;
      const personalDefault = setupQuery.data?.aiAccessMismatch?.availableConnections.find(
        (c) => c.ownership === "personal" && c.isDefault,
      );
      if (!binding || binding.mode === "responsible_user" || !personalDefault) return;
      // Complete first so the server installs the requesting agent on the user's
      // personal default before PATCH /agents/:id validates the responsible_user binding.
      const updatedInteraction = await connectionIntentsApi.complete(interaction.id, personalDefault.id);
      const agent = await agentsApi.get(interaction.payload.requestingAgentId, interaction.companyId);
      await agentsApi.update(agent.id, {
        runtimeConfig: {
          ...agent.runtimeConfig,
          aiConnection: {
            provider: binding.provider,
            method: personalDefault.method,
            mode: "responsible_user",
          },
        },
      }, interaction.companyId);
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
      return updatedInteraction;
    },
    onSuccess: async (updatedInteraction) => {
      if (updatedInteraction) {
        await invalidateTask(updatedInteraction);
        setOpen(false);
        returnFocusToCard();
      }
    },
  });

  const isLowTrustRequester = setupQuery.data?.requestedAgentLowTrust === true;
  const setupProps: ConnectionSetupFlowProps | null = setupQuery.data ? {
    host: "dialog",
    upstreamServiceName: interaction.payload.upstreamService?.name,
    serviceSlug: interaction.payload.serviceSlug.startsWith("connection:") ? undefined : interaction.payload.serviceSlug,
    configuredConnection: interaction.payload.serviceSlug.startsWith("connection:") ? setupQuery.data.existingConnections[0] : undefined,
    // Tool setup uses the same audience defaults and controls as Apps, except
    // low-trust requesters must always receive a dedicated per-agent connection.
    // Runtime authentication and inboxes still belong to the requesting agent.
    requestedAgentId: interaction.payload.purpose || isLowTrustRequester ? setupQuery.data.requestedAgentId : undefined,
    requiredAgentId: interaction.payload.purpose || isLowTrustRequester ? undefined : setupQuery.data.requestedAgentId,
    forceNewConnection: !interaction.payload.purpose && isLowTrustRequester ? true : undefined,
    setupAccess: setupQuery.data.interaction?.payload.setupAccess,
    aiConnection: setupQuery.data.aiConnection,
    interactionId: interaction.id,
    existingConnections: setupQuery.data.existingConnections,
    onUseExisting: async (connectionId) => { await completeMutation.mutateAsync(connectionId); },
    onComplete: (completion) => { void finishNewConnection(completion); },
    onOAuthDeclined: () => declineMutation.mutate(),
    onPhaseChange: handlePhaseChange,
    onCancel: () => { closeSetup(); returnFocusToCard(); },
  } : null;

  const resultOutcome = interaction.result?.outcome;
  const status =
    interaction.status === "accepted"
      ? {
          icon: CheckCircle2,
          title: accessRequest ? `${serviceName} access granted` : interaction.payload.upstreamService ? "External provider connected" : `${serviceName} connected`,
          body: accessRequest ? null : interaction.payload.upstreamService ? `${interaction.payload.requestingAgentName} can now verify and authorize ${interaction.payload.upstreamService.name} through this provider. The app is not yet verified.` : isAi ? "This agent can now use the connection." : `${interaction.payload.requestingAgentName} can use this connection on the continuation run.`,
        }
      : interaction.status === "cancelled"
        ? {
            icon: XCircle,
            title: "Connection request withdrawn",
            body: "This request is no longer active.",
          }
      : interaction.status === "rejected"
        ? {
            icon: XCircle,
            title: accessRequest ? "Access declined" : "Connection declined",
            body: accessRequest ? null : isAi ? "The task still needs a working AI connection before it can run." : `${interaction.payload.requestingAgentName} was notified and can continue without it.`,
          }
        : interaction.status === "expired"
          ? {
              icon: Clock,
              title:
                resultOutcome === "superseded"
                  ? "Request superseded"
                  : "Connection request expired",
              body:
                resultOutcome === "superseded"
                  ? "This request was replaced. Use the latest connection card instead."
                  : // The server stores the reason an expiry happened and what to
                    // do next; without it the card only says the request is gone.
                    interaction.result?.reason?.trim()
                    || "This request is no longer active.",
            }
          : null;
  const StatusIcon = status?.icon;

  if (status && StatusIcon) {
    return (
      <div
        id={focusTargetId}
        ref={focusTargetRef}
        tabIndex={-1}
        data-testid="connection-intent-focus-target"
      >
        <div
          className="flex items-start gap-3"
          data-testid="connection-intent-terminal"
        >
          <StatusIcon className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
          <div>
            <p className="font-medium text-foreground">{status.title}</p>
            {status.body ? <p className="mt-1 text-sm text-muted-foreground">{status.body}</p> : null}
          </div>
        </div>
        <DecisionCardFooter leading={footerSlot} className="mt-4" />
      </div>
    );
  }

  if (!isAddressee) {
    return (
      <div
        id={focusTargetId}
        ref={focusTargetRef}
        tabIndex={-1}
        data-testid="connection-intent-focus-target"
      >
        <div
          className="flex items-start gap-3"
          data-testid="connection-intent-waiting"
        >
          <Clock className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
          <div>
            <p className="font-medium text-foreground">
              Waiting for {addresseeLabel}
            </p>
            {!accessRequest ? <p className="mt-1 text-sm text-muted-foreground">
              Only the addressed person can choose an identity or authorize this
              connection.
            </p> : null}
          </div>
        </div>
        <DecisionCardFooter leading={footerSlot} className="mt-4" />
      </div>
    );
  }

  const needsRetry = interaction.payload.phase === "needs_retry";
  const authorizing = interaction.payload.phase === "authorizing";

  if (accessRequest && compact) {
    const busy = completeMutation.isPending || declineMutation.isPending;
    const askFirst = accessRequest.tools.filter(tool => tool.permission === "ask_first").length;
    return <div id={focusTargetId} ref={focusTargetRef} tabIndex={-1} data-testid="connection-intent-focus-target">
      <div data-testid="connection-intent-access-request" className={cn("space-y-4", ANALYTICS_MASK_CLASS)}>
        <NeedsYouPanel>
          {artifactRow}
          <NeedsYouPanelRow icon={serviceLogo} title={`${interaction.payload.serviceName} · ${accessRequest.connectionName}`}
            meta={`${accessRequest.tools.length} ${accessRequest.tools.length === 1 ? "tool" : "tools"} for ${interaction.payload.requestingAgentName}`} />
          <ul aria-label="Tool permissions" className="flex max-h-48 flex-col gap-1 overflow-y-auto text-xs">
            {accessRequest.tools.map(tool => <li key={tool.catalogEntryId} className="flex items-start justify-between gap-3">
              <span className="min-w-0 break-all font-mono text-foreground">{tool.toolName}</span>
              <span className="shrink-0 text-muted-foreground">{tool.permission === "allowed" ? "Allowed" : "Ask first"}</span>
            </li>)}
          </ul>
          <NeedsYouPanelNote>
            Access applies to {interaction.payload.requestingAgentName} only{askFirst > 0 ? ` · ${askFirst} still ${askFirst === 1 ? "asks" : "ask"} you first` : ""}.
          </NeedsYouPanelNote>
        </NeedsYouPanel>
        {setupView.kind === "error" ? <QueryErrorState error={setupView.error} onRetry={setupView.retry} /> : null}
        {completeMutation.error || declineMutation.error ? <p role="alert" className="text-sm text-destructive">{describeError(completeMutation.error ?? declineMutation.error).body}</p> : null}
        {setupQuery.data?.canGrantAccess === false ? <p role="status" className="text-sm text-muted-foreground">Connection manager required.</p> : null}
        <DecisionCardFooter leading={footerSlot}>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => declineMutation.mutate()}>Deny</Button>
          <Button size="sm" disabled={busy || !setupQuery.data?.canGrantAccess} onClick={() => completeMutation.mutate(accessRequest.connectionId)}>
            {completeMutation.isPending ? "Granting access…" : "Grant access"}
          </Button>
        </DecisionCardFooter>
      </div>
    </div>;
  }

  if (accessRequest) {
    const busy = completeMutation.isPending || declineMutation.isPending;
    return <div id={focusTargetId} ref={focusTargetRef} tabIndex={-1} data-testid="connection-intent-focus-target">
      <div data-testid="connection-intent-access-request" className="space-y-3 rounded-lg border border-border bg-card p-4">
        <div className="flex items-center gap-3">
          <AgentAvatar agent={agentQuery.data ?? { id: interaction.payload.requestingAgentId, name: interaction.payload.requestingAgentName }} size={32} label={interaction.payload.requestingAgentName} />
          <div className="min-w-0 flex-1">
            <p className={cn("text-sm font-medium text-foreground", ANALYTICS_MASK_CLASS)}>Grant {interaction.payload.requestingAgentName} access to “{accessRequest.connectionName}”?</p>
          </div>
          <AppLogo name={interaction.payload.serviceName} logoUrl={interaction.payload.serviceLogoUrl} darkLogoUrl={interaction.payload.serviceDarkLogoUrl} size={32} />
        </div>
        <ul aria-label="Tool permissions" className="max-h-48 space-y-2 overflow-y-auto text-xs">
          {accessRequest.tools.map(tool => <li key={tool.catalogEntryId} className="flex items-start justify-between gap-3">
            <span className="min-w-0 break-all font-mono text-foreground">{tool.toolName}</span>
            <span className="shrink-0 text-muted-foreground">{tool.permission === "allowed" ? "Allowed" : "Ask first"}</span>
          </li>)}
        </ul>
        {setupView.kind === "error" ? <QueryErrorState size="inline" error={setupQuery.error} action="load this access request" onRetry={setupView.retry} retrying={setupView.isFetching} /> : null}
        {completeMutation.error || declineMutation.error ? <p role="alert" className="text-sm text-destructive">{describeError(completeMutation.error ?? declineMutation.error).body}</p> : null}
        {setupQuery.data?.canGrantAccess === false ? <p role="status" className="text-sm text-muted-foreground">Connection manager required.</p> : null}
        <DecisionCardFooter leading={footerSlot}>
          <div className={footerSlot ? "flex flex-wrap items-center justify-end gap-2" : "flex items-center justify-between gap-2"}>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => declineMutation.mutate()}>Not now</Button>
          <Button size="sm" disabled={busy || !setupQuery.data?.canGrantAccess} onClick={() => completeMutation.mutate(accessRequest.connectionId)}>
            {completeMutation.isPending ? "Granting access…" : "Grant access"}
          </Button>
          </div>
        </DecisionCardFooter>
      </div>
    </div>;
  }

  const repair = setupQuery.data?.aiRepair;
  const selectedReady = repair && setupQuery.data?.existingConnections.some((connection) => connection.id === repair.connection.id);
  const readyForAdoption = setupQuery.data?.aiConnectionRequiresAdoption
    ? adoptionConnectionId ?? (selectedReady ? repair.connection.id : null)
    : null;
  const setupContent = setupQuery.isLoading || setupView.kind === "reconnecting" ? (
                <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading
                  connection options…
                </div>
              ) : setupView.kind === "error" ? (
                <div className="py-6">
                  <QueryErrorState
                    error={setupQuery.error}
                    action="load connection setup"
                    onRetry={setupView.retry}
                    retrying={setupView.isFetching}
                  />
                </div>
              ) : setupProps ? (
                renderSetup ? renderSetup(setupProps) : <ConnectionSetupFlow {...setupProps} />
              ) : null;
  const aiConnection = setupQuery.data?.aiConnection;
  const accessMismatch = isAi ? setupQuery.data?.aiAccessMismatch : undefined;
  const personalMismatchConnections = accessMismatch?.availableConnections.filter((c) => c.ownership === "personal") ?? [];
  const personalDefaultMismatchConnection = personalMismatchConnections.find((c) => c.isDefault);
  const hasNonDefaultPersonalMismatchConnection = personalMismatchConnections.some((c) => !c.isDefault);
  const needsOwnAiConnection = isAi && !accessMismatch && (!repair || setupQuery.data?.aiConnectionRequiresAdoption) && aiConnection?.mode === "responsible_user";
  const aiProviderName = aiConnection ? AI_CONNECTION_CAPABILITIES[aiConnection.provider].name : serviceName;
  const aiMismatchBusy = usePersonalAiAccountMutation.isPending || switchToResponsibleDefaultMutation.isPending || completeMutation.isPending;
  const inlineContent = setupUnavailable ? setupContent
    : readyForAdoption ? <div className="space-y-3">
        <p className="text-sm">
          Use your {aiProviderName} connection for {interaction.payload.requestingAgentName}? This replaces the agent’s existing authentication
          with each responsible person’s own account. The model stays the same.
        </p>
        <Button disabled={adoptMutation.isPending} onClick={() => adoptMutation.mutate(readyForAdoption)}>
          {adoptMutation.isPending ? "Checking connection…" : "Use connection and continue"}
        </Button>
      </div>
    : selectedReady ? <div className="space-y-3">
        <p className={cn("text-sm", ANALYTICS_MASK_CLASS)}>{repair.connection.name} is ready.</p>
        <Button disabled={completeMutation.isPending} onClick={() => completeMutation.mutate(repair.connection.id)}>
          {completeMutation.isPending ? "Continuing…" : "Continue task"}
        </Button>
      </div>
    : accessMismatch && aiConnection ? <div className="space-y-3" data-testid="ai-connection-access-mismatch">
        {personalMismatchConnections.length > 0 ? (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              Choose one of your {aiProviderName} accounts to run {interaction.payload.requestingAgentName}.
              {hasNonDefaultPersonalMismatchConnection
                ? ` Setting an account as your ${aiProviderName} default also applies to your other agents that use Responsible user’s default.`
                : ""}
            </p>
            <div className="flex flex-wrap gap-2">
              {personalMismatchConnections.map((account) => (
                <Button
                  key={account.id}
                  type="button"
                  disabled={aiMismatchBusy}
                  onClick={() => usePersonalAiAccountMutation.mutate({ id: account.id, grantId: account.grantId, isDefault: account.isDefault })}
                >
                  <span className={ANALYTICS_MASK_CLASS}>
                    {usePersonalAiAccountMutation.isPending && usePersonalAiAccountMutation.variables?.id === account.id
                      ? "Continuing…"
                      : account.isDefault
                        ? `Use ${account.name}`
                        : `Set ${account.name} as my default and use`}
                  </span>
                </Button>
              ))}
            </div>
          </div>
        ) : (
          <AiConnectionCredentialStep
            companyId={interaction.companyId}
            provider={aiConnection.provider}
            name={defaultAiConnectionName(addresseeName ?? addresseeLabel, aiConnection.provider, "subscription")}
            hideName
            nameForMethod={(method) => defaultAiConnectionName(addresseeName ?? addresseeLabel, aiConnection.provider, method)}
            ownership="personal"
            agentIds={[interaction.payload.requestingAgentId]}
            allAgents={false}
            onComplete={(result) => usePersonalAiAccountMutation.mutate({ id: result.connectionId, grantId: result.grantId, isDefault: false })}
            onCancel={() => { closeSetup(); returnFocusToCard(); }}
          />
        )}
        {accessMismatch.canSwitchToResponsibleUserDefault && personalDefaultMismatchConnection ? (
          <div className="pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={aiMismatchBusy}
              onClick={() => switchToResponsibleDefaultMutation.mutate()}
            >
              {switchToResponsibleDefaultMutation.isPending
                ? "Updating agent…"
                : `Switch ${interaction.payload.requestingAgentName} to Responsible user’s default`}
            </Button>
          </div>
        ) : null}
      </div>
    : repair ? repair.canReconnect ? repair.connection.routing ? <AiProviderSetup
        companyId={interaction.companyId}
        agentId={interaction.payload.requestingAgentId}
        reconnect={repair.connection}
        onComplete={(binding) => selectAiAccountMutation.mutate({ connectionId: binding.connectionId, grantId: binding.grantId, method: binding.method ?? "api_key", generation })}
        onCancel={() => { closeSetup(); returnFocusToCard(); }}
      /> : <AiConnectionCredentialStep
        companyId={interaction.companyId}
        provider={repair.connection.provider}
        initialMethod={repair.connection.method}
        fixedMethod={false}
        connectionId={repair.connection.id}
        name={repair.connection.name}
        nameForMethod={(method) => defaultAiConnectionName(addresseeName ?? addresseeLabel, repair.connection.provider, method)}
        hideName
        ownership={repair.connection.ownership}
        agentIds={[interaction.payload.requestingAgentId]}
        allAgents={false}
        onComplete={(result) => selectAiAccountMutation.mutate({ ...result, generation })}
        onCancel={() => { closeSetup(); returnFocusToCard(); }}
      /> : <p role="status" className={cn("text-sm text-muted-foreground", ANALYTICS_MASK_CLASS)}>
        {repair.connection.ownership === "personal" ? `${repair.connection.ownerName ?? "The account owner"} must reconnect ${repair.connection.name}.` : `The account owner must reconnect ${repair.connection.name}.`}
        {" "}You can continue here once it is restored.
      </p>
    : aiConnection && aiConnection.mode !== "responsible_user"
      ? <p role="status" className="text-sm text-muted-foreground">The selected account is no longer available to you. Ask its owner to restore access, or choose an available AI connection in the agent’s settings.</p>
      : aiConnection ? <AiConnectionCredentialStep
          companyId={interaction.companyId}
          provider={aiConnection.provider}
          name={defaultAiConnectionName(addresseeName ?? addresseeLabel, aiConnection.provider, "subscription")}
          hideName
          nameForMethod={(method) => defaultAiConnectionName(addresseeName ?? addresseeLabel, aiConnection.provider, method)}
          ownership="personal"
          agentIds={[interaction.payload.requestingAgentId]}
          allAgents={false}
          onComplete={(result) => selectAiAccountMutation.mutate({ ...result, generation })}
          onCancel={() => { closeSetup(); returnFocusToCard(); }}
        /> : setupContent;

  const headline = readyForAdoption
    ? `Use your ${aiProviderName} account`
    : accessMismatch
      ? `You don’t have access to ${interaction.payload.requestingAgentName}’s ${aiProviderName} account`
      : needsOwnAiConnection
        ? `Connect your ${aiProviderName} account`
        : isAi
          ? `${aiProviderName} authentication required`
          : `${interaction.payload.requestingAgentName} needs ${interaction.payload.serviceName}`;
  const description = readyForAdoption
    ? `Your account is connected. Use it for ${interaction.payload.requestingAgentName} to resume this task.`
    : accessMismatch
      ? personalMismatchConnections.length > 0
        ? `${interaction.payload.requestingAgentName} is configured to use a ${aiProviderName} account that isn’t shared with you. Use your own ${aiProviderName} connection to continue this task.`
        : `${interaction.payload.requestingAgentName} is configured to use a ${aiProviderName} account that isn’t shared with you. Connect your own ${aiProviderName} account or ask the owner for access.`
      : needsOwnAiConnection
        ? `${interaction.payload.requestingAgentName} needs your own AI connection. Connect here and the task will resume automatically.`
        : interaction.payload.purpose === "ai"
          ? "This task can’t run until the agent has a valid AI connection. Connect here and the task will resume automatically."
          : isChatHandoff ? "Complete the human sign-in step in the saved setup. Your task continues when the connection is ready."
          : isEmail ? "Connect AgentMail to create an email address for this agent."
          : isLowTrustRequester ? "Low-trust agents can’t use company-wide connections. Connect a dedicated account assigned explicitly to this agent."
          : "New connections default to all agents; you can choose fewer during setup. Reusing an account adds access for this agent.";
  // Paper "Connect a service": a plain connect names the service and its state
  // in the panel; AI, email and chat setups keep their own headline there.
  const plainConnect = !isAi && !isEmail && !isChatHandoff;
  const retryMessage = "Authorization didn’t finish. Your previous choices are safe; try again.";

  return (
    <div
      id={focusTargetId}
      ref={focusTargetRef}
      tabIndex={-1}
      data-testid="connection-intent-focus-target"
    >
      <div data-testid="connection-intent-actions">
        {compact ? <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{description}</p>
          <NeedsYouPanel>
            {artifactRow}
            <NeedsYouPanelRow icon={serviceLogo} title={plainConnect ? interaction.payload.serviceName : headline}
              meta={plainConnect ? authorizing ? "Authorizing…" : "Not connected" : undefined} />
            {needsRetry ? <NeedsYouPanelNote>{retryMessage}</NeedsYouPanelNote>
              : plainConnect ? <NeedsYouPanelNote>Requested by {interaction.payload.requestingAgentName}.</NeedsYouPanelNote> : null}
          </NeedsYouPanel>
        </div> : <div className="flex items-start gap-3">
          <AppLogo
            name={interaction.payload.serviceName}
            logoUrl={interaction.payload.serviceLogoUrl}
            darkLogoUrl={interaction.payload.serviceDarkLogoUrl}
            size={40}
          />
          <div>
            <p className="font-medium text-foreground">
              {headline}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              {description}
            </p>
          </div>
        </div>}

        {needsRetry && !compact ? (
          <p className="mt-4 flex items-center gap-2 text-sm text-destructive">
            <RotateCcw className="h-4 w-4" />
            {retryMessage}
          </p>
        ) : null}

        {isChatHandoff ? <div className="mt-4 flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" disabled={declineMutation.isPending} onClick={() => declineMutation.mutate()}>Not now</Button>
          {setupQuery.data?.chatSetup ? <Button asChild><a href={setupQuery.data.chatSetup.path} target="_blank" rel="noopener noreferrer">Continue authentication</a></Button> : setupContent}
        </div> : isEmail ? setupUnavailable ? <>
          {setupContent}
          <Button type="button" variant="ghost" disabled={declineMutation.isPending} onClick={() => declineMutation.mutate()}>Not now</Button>
        </> : <AgentMailIntentSetup
          companyId={interaction.companyId}
          agentId={interaction.payload.requestingAgentId}
          requestId={interaction.id}
          savedCredentialId={setupQuery.data?.emailSetup?.credentialConnectionId}
          readyConnectionId={setupQuery.data?.emailSetup?.readyConnectionId}
          onComplete={async connectionId => { await completeMutation.mutateAsync(connectionId); }}
          onDecline={() => declineMutation.mutate()}
          declining={declineMutation.isPending}
        /> : <DecisionCardFooter leading={footerSlot} className="mt-4">
          <div className={footerSlot ? "flex flex-wrap items-center justify-end gap-2" : "mt-4 flex flex-wrap justify-end gap-2"}>
            {!isAi && <Button
              type="button"
              variant="ghost"
              disabled={declineMutation.isPending || completeMutation.isPending || authorizing}
              onClick={() => declineMutation.mutate()}
            >
              Not now
            </Button>}
            {isAi ? <Button type="button" disabled={completeMutation.isPending || adoptMutation.isPending || selectAiAccountMutation.isPending || aiMismatchBusy} onClick={() => open ? closeSetup() : setOpen(true)}>
              <Plug className="h-4 w-4" />{open ? "Close setup" : readyForAdoption ? "Continue setup" : accessMismatch ? (personalMismatchConnections.length > 0 ? `Use my ${aiProviderName} connection` : `Connect ${aiProviderName}`) : needsOwnAiConnection ? `Connect ${aiProviderName}` : "Fix connection"}
            </Button> : <Dialog open={open} onOpenChange={setOpen}>
              <DialogTrigger asChild>
                <Button type="button">
                  {authorizing ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : compact ? null : (
                    <Plug className="h-4 w-4" />
                  )}
                  {authorizing
                    ? "Continue setup"
                    : needsRetry
                      ? "Try again"
                      : compact ? `Connect ${interaction.payload.serviceName}`
                      : setupQuery.data?.existingConnections.length ? "Connect / Use existing" : "Connect"}
                </Button>
              </DialogTrigger>
              <DialogContent
                className={cn("max-h-(--sz-85vh) overflow-y-auto sm:max-w-3xl", ANALYTICS_MASK_CLASS)}
                showCloseButton={false}
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  focusTargetRef.current?.focus();
                }}
              >
                <DialogHeader className="sr-only">
                  <DialogTitle>
                    Connect {interaction.payload.serviceName}
                  </DialogTitle>
                  <DialogDescription>
                    Complete connection setup without leaving this task.
                  </DialogDescription>
                </DialogHeader>
                {setupContent}
              </DialogContent>
            </Dialog>}
          </div>
        </DecisionCardFooter>}
        {isEmail ? <DecisionCardFooter leading={footerSlot} className="mt-4" /> : null}
        {isAi && open ? <div className="mt-4 border-t border-border pt-4" data-testid="ai-connection-inline-repair">{inlineContent}</div> : null}

        {(!isEmail && completeMutation.error) ||
        (selectAiAccountMutation.error && selectAiAccountMutation.variables?.generation === generation) ||
        usePersonalAiAccountMutation.error ||
        switchToResponsibleDefaultMutation.error ||
        adoptMutation.error ||
        declineMutation.error ||
        phaseMutation.error ? (
          <p className="mt-3 text-sm text-destructive" role="alert">
            {describeError(
              completeMutation.error ??
                selectAiAccountMutation.error ??
                usePersonalAiAccountMutation.error ??
                switchToResponsibleDefaultMutation.error ??
                adoptMutation.error ??
                declineMutation.error ??
                phaseMutation.error,
            ).body}
          </p>
        ) : null}
        {selectAiAccountMutation.error && selectAiAccountMutation.variables?.generation === generation && (
          <Button className="mt-3" onClick={() => selectAiAccountMutation.mutate(selectAiAccountMutation.variables!)}>
            Retry using this connection
          </Button>
        )}
      </div>
    </div>
  );
}

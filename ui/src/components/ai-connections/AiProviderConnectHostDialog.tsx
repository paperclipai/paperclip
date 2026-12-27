import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, Loader2, RotateCcw } from "lucide-react";
import {
  AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
  type AiConnectionBinding,
  type Issue,
} from "@paperclipai/shared";
import { adapterAvailabilityQueryOptions } from "@/adapters/adapters-query";
import { agentsApi } from "@/api/agents";
import { aiConnectionsApi } from "@/api/ai-connections";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCloudHarnessPolicy } from "@/hooks/useCloudHarnessPolicy";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { aiConnectionsQueryOptions } from "@/lib/ai-connections-query";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";
import { cn } from "@/lib/utils";
import { buildAgentUpdateForAiBinding } from "../new-agent/agent-basics-config";
import {
  CORE_MODEL_SOURCE_DEFAULT_NAMES,
  getAntigravityAvailability,
  resolveCoreModelSources,
  toCoreModelSourceTile,
} from "../onboarding/core-model-sources";
import { ModelSourceTiles } from "../onboarding/ModelSourceTiles";
import { OnboardingCloudProviderSetup } from "../onboarding/OnboardingGatewaySetup";
import type { ProviderAuthAdapterType } from "../provider-auth/ProviderAuthStep";
import { AiConnectionCredentialStep } from "./AiConnectionCredentialStep";
import { AiProviderSetup } from "./AiProviderSetup";

export const AI_PROVIDER_CONNECT_EVENT = "paperclip:connect-ai-provider" as const;

export type ConnectableAiBinding = Exclude<AiConnectionBinding, { mode: "responsible_user" }>;

export interface ConnectAiProviderCompletionResult {
  title?: string;
  description?: string;
}

export interface ApplyAiProviderAgentsResult {
  applied: true;
  migratedCount: number;
  migratedAgentNames: string[];
  failedAgents: Array<{ id: string; name: string; error: string }>;
}

export interface ConnectAiProviderEventDetail {
  companyId: string;
  title?: string;
  description?: string;
  submitLabel?: string;
  agentIds?: string[];
  /**
   * When true, Core applies the connected provider to `agentIds` using the
   * shared New Agent / Onboarding adapter config builder before invoking
   * `onConnected`.
   */
  applyToAgents?: boolean;
  /**
   * Optional guard when `applyToAgents` is true: skip any agent whose current
   * `runtimeConfig.aiConnection.connectionId` no longer matches this ID.
   */
  onlyIfConnectionId?: string;
  onConnected?: (
    binding: ConnectableAiBinding,
    applyResult?: ApplyAiProviderAgentsResult,
  ) =>
    | Promise<ConnectAiProviderCompletionResult | void>
    | ConnectAiProviderCompletionResult
    | void;
  onClose?: () => void;
}

type DialogPhase = "connect" | "applying" | "done" | "error";

function isAutoRetryableAiInterruption(
  interruption: Issue["interruption"],
): interruption is NonNullable<Issue["interruption"]> & { observedRunId: string } {
  if (
    !interruption ||
    !interruption.observedRunId ||
    interruption.state === "working" ||
    interruption.state === "retry_scheduled"
  ) {
    return false;
  }
  if (interruption.userAction === "reconnect") {
    return !interruption.retryWait;
  }
  if (!interruption.canRetry) {
    return false;
  }
  if (interruption.userAction === "provider_billing") {
    return true;
  }
  return (
    interruption.state === "failed" &&
    interruption.retryWait?.reason === AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE
  );
}

function invalidateAfterProviderConnect(
  queryClient: ReturnType<typeof useQueryClient>,
  companyId: string,
) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(companyId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
  void queryClient.invalidateQueries({ queryKey: ["agents"] });
  void queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
  void queryClient.invalidateQueries({ queryKey: ["issues", "detail"] });
  void queryClient.invalidateQueries({ queryKey: ["issues", "runs"] });
  void queryClient.invalidateQueries({ queryKey: ["issues", "live-runs"] });
  void queryClient.invalidateQueries({ queryKey: ["issues", "active-run"] });
  void queryClient.invalidateQueries({ queryKey: ["issues", "interactions"] });
}

function readAgentConnectionId(runtimeConfig: unknown): string | null {
  if (!runtimeConfig || typeof runtimeConfig !== "object" || Array.isArray(runtimeConfig)) {
    return null;
  }
  const aiConnection = (runtimeConfig as Record<string, unknown>).aiConnection;
  if (!aiConnection || typeof aiConnection !== "object" || Array.isArray(aiConnection)) {
    return null;
  }
  const connectionId = (aiConnection as Record<string, unknown>).connectionId;
  return typeof connectionId === "string" && connectionId.trim().length > 0
    ? connectionId.trim()
    : null;
}

async function applyBindingToAgents(input: {
  companyId: string;
  agentIds: readonly string[];
  binding: ConnectableAiBinding;
  onlyIfConnectionId?: string;
  antigravityCandidateModel?: string;
  queryClient: ReturnType<typeof useQueryClient>;
}): Promise<ApplyAiProviderAgentsResult> {
  const requestedIds = new Set(input.agentIds);
  if (requestedIds.size === 0) {
    return {
      applied: true,
      migratedCount: 0,
      migratedAgentNames: [],
      failedAgents: [],
    };
  }

  let matchedConnection: { routing?: import("@paperclipai/shared").AiProviderRouting } | undefined;
  try {
    const connectionsRes = await aiConnectionsApi.list(input.companyId);
    matchedConnection = connectionsRes.connections.find(
      (entry) => entry.id === input.binding.connectionId,
    );
  } catch {
    // Fall back to provider-based target defaults when connection metadata lookup fails.
  }

  const latestAgents = await agentsApi.list(input.companyId);
  const currentTargets = latestAgents.filter((agent) => {
    if (!requestedIds.has(agent.id)) return false;
    if (agent.status === "terminated" || agent.status === "pending_approval") return false;
    if (
      input.onlyIfConnectionId &&
      readAgentConnectionId(agent.runtimeConfig) !== input.onlyIfConnectionId
    ) {
      return false;
    }
    return true;
  });

  if (currentTargets.length === 0) {
    return {
      applied: true,
      migratedCount: 0,
      migratedAgentNames: [],
      failedAgents: [],
    };
  }

  let migratedCount = 0;
  const migratedAgentNames: string[] = [];
  const failedAgents: Array<{ id: string; name: string; error: string }> = [];

  for (const agent of currentTargets) {
    try {
      const interruptedIssues = await issuesApi
        .listAll(input.companyId, {
          assigneeAgentId: agent.id,
          status: "todo,in_progress,in_review,blocked",
          projection: "rows",
        })
        .then((issues) =>
          issues
            .filter((issue) => isAutoRetryableAiInterruption(issue.interruption))
            .map((issue) => ({
              id: issue.id,
              observedRunId: issue.interruption!.observedRunId,
            })),
        )
        .catch(() => [] as Array<{ id: string; observedRunId: string }>);
      const patch = await buildAgentUpdateForAiBinding({
        companyId: input.companyId,
        agent,
        binding: input.binding,
        connectionSummary: matchedConnection,
        antigravityCandidateModel: input.antigravityCandidateModel,
      });
      await agentsApi.update(agent.id, patch, input.companyId);
      migratedCount += 1;
      migratedAgentNames.push(agent.name);
      await agentsApi.resetSession(agent.id, null, input.companyId).catch(() => undefined);
      if (interruptedIssues.length > 0) {
        const retryResults = await Promise.allSettled(
          interruptedIssues.map(async (issue) => ({
            issueId: issue.id,
            result: await issuesApi.retryTask(issue.id, {
              idempotencyKey: createUuid(),
              observedRunId: issue.observedRunId,
            }),
          })),
        );
        for (const settled of retryResults) {
          if (settled.status === "fulfilled" && settled.value.result.accepted) {
            const { issueId, result } = settled.value;
            input.queryClient.setQueriesData<Issue>(
              { queryKey: ["issues", "detail"] },
              (current) =>
                current && current.id === issueId
                  ? { ...current, interruption: result.presentation }
                  : current,
            );
          }
        }
      }
    } catch (error) {
      const described = describeError(error);
      failedAgents.push({
        id: agent.id,
        name: agent.name,
        error:
          error instanceof Error && error.message.trim()
            ? error.message
            : described.body || described.title,
      });
    }
  }

  if (migratedCount === 0 && failedAgents.length > 0) {
    throw new Error(failedAgents[0]!.error);
  }

  return {
    applied: true,
    migratedCount,
    migratedAgentNames,
    failedAgents,
  };
}

function Step2ConnectModelContent({
  companyId,
  agentIds,
  submitLabel,
  selectedAdapter,
  onSelectAdapter,
  onCancel,
  onComplete,
}: {
  companyId: string;
  agentIds?: string[];
  submitLabel?: string;
  selectedAdapter: ProviderAuthAdapterType | null;
  onSelectAdapter: (adapter: ProviderAuthAdapterType | null) => void;
  onCancel: () => void;
  onComplete: (
    binding: ConnectableAiBinding,
    context: { antigravityCandidateModel?: string },
  ) => void;
}) {
  const cloud = useCloudInstance();
  const harnessPolicy = useCloudHarnessPolicy();

  const targetAgentIds = agentIds ?? [];
  const primaryAgentId = targetAgentIds[0];

  const accountsQuery = useQuery(aiConnectionsQueryOptions(companyId));
  const accountsView = useQueryView(accountsQuery);
  const agentsQuery = useQuery({
    ...companyAgentsQuery(companyId),
    enabled: Boolean(primaryAgentId),
  });

  const canManageConnections = Boolean(accountsQuery.data?.canManageConnections);
  const ownership: "shared" | "personal" = canManageConnections ? "shared" : "personal";
  const targetAgent = primaryAgentId
    ? agentsQuery.data?.find((agent) => agent.id === primaryAgentId)
    : undefined;
  const targetEnvironmentId = targetAgent?.defaultEnvironmentId ?? undefined;
  const resolvedLoginAgentId = targetAgent ? targetAgent.id : undefined;

  const adaptersQuery = useQuery({
    ...adapterAvailabilityQueryOptions(companyId, targetEnvironmentId ?? null),
    enabled: !primaryAgentId || !agentsQuery.isPending,
  });
  const adaptersView = useQueryView(adaptersQuery);

  const recommendedSources = useMemo(() => {
    const listed = adaptersView.data;
    if (!listed) return [];
    return resolveCoreModelSources({
      adapters: listed,
      cloud,
      harnessPolicy,
      requireListedServerAdapter: true,
    });
  }, [adaptersView.data, cloud, harnessPolicy]);

  const antigravityCandidateModel = useMemo(
    () =>
      getAntigravityAvailability(adaptersView.data, { cloud, harnessPolicy }).candidate
        ?.model,
    [adaptersView.data, cloud, harnessPolicy],
  );

  const selectedEntry = selectedAdapter
    ? recommendedSources.find((entry) => entry.type === selectedAdapter) ?? null
    : null;

  useEffect(() => {
    if (adaptersView.data && selectedAdapter && !selectedEntry) {
      onSelectAdapter(null);
    }
  }, [adaptersView.data, selectedAdapter, selectedEntry, onSelectAdapter]);

  if (
    ((adaptersView.kind === "loading" || adaptersView.kind === "reconnecting") && !adaptersView.data) ||
    ((accountsView.kind === "loading" || accountsView.kind === "reconnecting") && !accountsView.data) ||
    (Boolean(primaryAgentId) && agentsQuery.isPending && !agentsQuery.data)
  ) {
    return (
      <div className="flex items-center justify-center py-8 text-sm text-muted-foreground" role="status">
        <Loader2 className="mr-2 size-4 animate-spin" aria-hidden="true" />
        Loading model providers…
      </div>
    );
  }

  if (adaptersView.kind === "error" && !adaptersView.data) {
    return (
      <div className="space-y-4 py-2">
        <p className="text-sm text-muted-foreground">
          Could not check available model providers. Try again before connecting a provider.
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>
            Close
          </Button>
          <Button type="button" onClick={adaptersView.retry}>
            <RotateCcw className="mr-1.5 size-3.5" aria-hidden="true" />
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (accountsView.kind === "error" && !accountsView.data) {
    return (
      <div className="space-y-4 py-2">
        <p className="text-sm text-muted-foreground">
          Could not load model connection permissions. Try again before connecting a provider.
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>
            Close
          </Button>
          <Button type="button" onClick={accountsView.retry}>
            <RotateCcw className="mr-1.5 size-3.5" aria-hidden="true" />
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (recommendedSources.length === 0) {
    return (
      <AiProviderSetup
        companyId={companyId}
        initialAgentIds={agentIds}
        environmentId={targetEnvironmentId}
        providerGrid
        hideCancel
        hideProviderHeading
        submitLabel={submitLabel}
        onCancel={onCancel}
        onComplete={(binding) => onComplete(binding, { antigravityCandidateModel })}
      />
    );
  }

  if (selectedEntry) {
    const defaultName = CORE_MODEL_SOURCE_DEFAULT_NAMES[selectedEntry.type];
    return (
      <AiConnectionCredentialStep
        providerDialog
        hideName
        companyId={companyId}
        provider={selectedEntry.provider}
        name={defaultName("subscription")}
        nameForMethod={(method) =>
          defaultName(method === "api_key" ? "api_key" : "subscription")
        }
        ownership={ownership}
        allAgents={canManageConnections}
        agentIds={targetAgentIds}
        environmentId={targetEnvironmentId}
        loginAgentId={resolvedLoginAgentId}
        onCancel={() => onSelectAdapter(null)}
        onComplete={(result) => {
          onComplete(
            {
              provider: selectedEntry.provider,
              method: result.method,
              mode: ownership === "shared" ? "shared" : "delegated",
              connectionId: result.connectionId,
              grantId: result.grantId,
            },
            { antigravityCandidateModel },
          );
        }}
      />
    );
  }

  return (
    <div className="space-y-4">
      <ModelSourceTiles
        label="Model source"
        sources={recommendedSources.map((entry) => toCoreModelSourceTile(entry))}
        mode={null}
        selectedId={null}
        collapsed={false}
        onSelect={(id) => {
          const match = recommendedSources.find((entry) => entry.type === id);
          if (match) onSelectAdapter(match.type);
        }}
      />
      <OnboardingCloudProviderSetup
        companyId={companyId}
        agentId={resolvedLoginAgentId}
        environmentId={targetEnvironmentId}
        onComplete={(binding) => onComplete(binding, { antigravityCandidateModel })}
      />
    </div>
  );
}

/**
 * Generic app-shell host dialog that lets any host surface or plugin UI slot
 * open Paperclip's Step 2 ("Connect a model") provider flow via a DOM
 * CustomEvent (`paperclip:connect-ai-provider`) without embedding
 * provider-specific logic in Core.
 */
export function AiProviderConnectHostDialog() {
  const queryClient = useQueryClient();
  const [requestState, setRequestState] = useState<{
    id: number;
    detail: ConnectAiProviderEventDetail;
  } | null>(null);
  const [phase, setPhase] = useState<DialogPhase>("connect");
  const [selectedAdapter, setSelectedAdapter] = useState<ProviderAuthAdapterType | null>(null);
  const [completion, setCompletion] = useState<ConnectAiProviderCompletionResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastBinding, setLastBinding] = useState<{
    binding: ConnectableAiBinding;
    antigravityCandidateModel?: string;
    priorApplyResult?: ApplyAiProviderAgentsResult;
  } | null>(null);
  const requestIdRef = useRef(0);
  const phaseRef = useRef<DialogPhase>(phase);
  phaseRef.current = phase;
  const activeRequestRef = useRef<ConnectAiProviderEventDetail | null>(null);
  activeRequestRef.current = requestState?.detail ?? null;

  useEffect(() => {
    const handleOpen = (event: Event) => {
      const detail = (event as CustomEvent<ConnectAiProviderEventDetail | undefined>).detail;
      if (!detail || typeof detail.companyId !== "string" || !detail.companyId.trim()) {
        return;
      }
      if (phaseRef.current === "applying") {
        return;
      }
      const previous = activeRequestRef.current;
      const nextId = ++requestIdRef.current;
      activeRequestRef.current = detail;
      setRequestState({ id: nextId, detail });
      setPhase("connect");
      setSelectedAdapter(null);
      setCompletion(null);
      setErrorMessage(null);
      setLastBinding(null);
      previous?.onClose?.();
    };
    window.addEventListener(AI_PROVIDER_CONNECT_EVENT, handleOpen);
    return () => {
      window.removeEventListener(AI_PROVIDER_CONNECT_EVENT, handleOpen);
    };
  }, []);

  if (!requestState) return null;
  const request = requestState.detail;

  const closeDialog = () => {
    const activeRequest = requestState.detail;
    requestIdRef.current += 1;
    setRequestState(null);
    setPhase("connect");
    setSelectedAdapter(null);
    setCompletion(null);
    setErrorMessage(null);
    setLastBinding(null);
    activeRequest.onClose?.();
  };

  const runOnConnected = async (
    expectedRequestId: number,
    activeRequest: ConnectAiProviderEventDetail,
    binding: ConnectableAiBinding,
    context: {
      antigravityCandidateModel?: string;
      priorApplyResult?: ApplyAiProviderAgentsResult;
    } = {},
  ) => {
    if (requestIdRef.current !== expectedRequestId) return;
    const companyId = activeRequest.companyId;
    setLastBinding({
      binding,
      antigravityCandidateModel: context.antigravityCandidateModel,
      priorApplyResult: context.priorApplyResult,
    });
    invalidateAfterProviderConnect(queryClient, companyId);

    const shouldApplyToAgents =
      activeRequest.applyToAgents === true && Boolean(activeRequest.agentIds?.length);
    if (!shouldApplyToAgents && !activeRequest.onConnected) {
      closeDialog();
      return;
    }

    setPhase("applying");
    setErrorMessage(null);
    try {
      let applyResult: ApplyAiProviderAgentsResult | undefined = context.priorApplyResult;
      if (!applyResult && shouldApplyToAgents && activeRequest.agentIds) {
        applyResult = await applyBindingToAgents({
          companyId,
          agentIds: activeRequest.agentIds,
          binding,
          onlyIfConnectionId: activeRequest.onlyIfConnectionId,
          antigravityCandidateModel: context.antigravityCandidateModel,
          queryClient,
        });
        if (requestIdRef.current !== expectedRequestId) return;
        setLastBinding({
          binding,
          antigravityCandidateModel: context.antigravityCandidateModel,
          priorApplyResult: applyResult,
        });
      }
      const result = activeRequest.onConnected
        ? applyResult
          ? await activeRequest.onConnected(binding, applyResult)
          : await activeRequest.onConnected(binding)
        : applyResult
          ? {
              title:
                applyResult.failedAgents.length > 0
                  ? `Updated ${applyResult.migratedCount} ${applyResult.migratedCount === 1 ? "agent" : "agents"}`
                  : "Model provider connected",
              description:
                applyResult.failedAgents.length > 0
                  ? `Could not update ${applyResult.failedAgents[0]!.name} automatically. Switch it from Agent settings.`
                  : applyResult.migratedCount === 1
                    ? `Updated ${applyResult.migratedAgentNames[0] || "your agent"} to use your new model provider.`
                    : applyResult.migratedCount > 1
                      ? `Updated ${applyResult.migratedCount} agents to use your new model provider.`
                      : "Your model provider is connected and ready to use.",
            }
          : undefined;
      if (requestIdRef.current !== expectedRequestId) return;
      invalidateAfterProviderConnect(queryClient, companyId);
      if (result && (result.title || result.description)) {
        setCompletion(result);
        setPhase("done");
      } else {
        closeDialog();
      }
    } catch (err) {
      if (requestIdRef.current !== expectedRequestId) return;
      const described = describeError(err);
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : described.body || described.title,
      );
      setPhase("error");
    }
  };

  const title = request.title?.trim() || "Connect a model";
  const description = request.description?.trim() || "Paperclip works with your subscription or API keys.";

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && phase !== "applying") {
          closeDialog();
        }
      }}
    >
      <DialogContent
        className={cn("max-h-(--sz-85dvh) overflow-y-auto p-6 sm:max-w-xl", ANALYTICS_MASK_CLASS)}
        showCloseButton={phase !== "applying"}
        onEscapeKeyDown={(event) => {
          if (phase === "applying") event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (phase === "applying") event.preventDefault();
        }}
      >
        {phase === "connect" && (
          <>
            <DialogHeader className="space-y-2 text-left">
              {selectedAdapter && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-ml-2 -mt-1 w-fit text-muted-foreground hover:text-foreground"
                  onClick={() => setSelectedAdapter(null)}
                >
                  <ArrowLeft className="size-4" aria-hidden="true" />
                  Back
                </Button>
              )}
              <DialogTitle className="text-lg font-semibold tracking-tight">
                {title}
              </DialogTitle>
              {description && (
                <DialogDescription className="text-sm leading-relaxed text-muted-foreground">
                  {description}
                </DialogDescription>
              )}
            </DialogHeader>
            <div className="pt-2">
              <Step2ConnectModelContent
                key={requestState.id}
                companyId={request.companyId}
                agentIds={request.agentIds}
                submitLabel={request.submitLabel}
                selectedAdapter={selectedAdapter}
                onSelectAdapter={setSelectedAdapter}
                onCancel={closeDialog}
                onComplete={(binding, context) => {
                  void runOnConnected(requestState.id, request, binding, context);
                }}
              />
            </div>
          </>
        )}

        {phase === "applying" && (
          <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
            <Loader2 className="size-7 animate-spin text-muted-foreground" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-base font-medium text-foreground">Updating your agent…</p>
              <p className="text-sm text-muted-foreground">
                Switching onto your newly connected model provider.
              </p>
            </div>
          </div>
        )}

        {phase === "done" && (
          <div className="space-y-5 py-2">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/60 text-foreground">
                <CheckCircle2 className="size-4" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-foreground">
                  {completion?.title || "Model provider connected"}
                </h2>
                {completion?.description && (
                  <p className="text-sm text-muted-foreground">{completion.description}</p>
                )}
              </div>
            </div>
            <div className="flex justify-end">
              <Button type="button" onClick={closeDialog}>
                Done
              </Button>
            </div>
          </div>
        )}

        {phase === "error" && (
          <div className="space-y-5 py-2">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">
                Could not finish updating your agent
              </h2>
              <p className="text-sm text-muted-foreground">
                {errorMessage || "Something went wrong while applying your new model provider."}
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={closeDialog}>
                Close
              </Button>
              {lastBinding && (
                <Button
                  type="button"
                  onClick={() => {
                    void runOnConnected(requestState.id, request, lastBinding.binding, {
                      antigravityCandidateModel: lastBinding.antigravityCandidateModel,
                      priorApplyResult: lastBinding.priorApplyResult,
                    });
                  }}
                >
                  <RotateCcw className="mr-1.5 size-3.5" aria-hidden="true" />
                  Try again
                </Button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

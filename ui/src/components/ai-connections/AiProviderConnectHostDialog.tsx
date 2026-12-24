import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2, RotateCcw, Sparkles } from "lucide-react";
import { PAPERCLIP_RUNNER_ACPX_PROFILES } from "@paperclipai/adapter-utils";
import type { AiConnectionBinding, AiProvider } from "@paperclipai/shared";
import { adapterAvailabilityQueryOptions } from "@/adapters/adapters-query";
import { describeError } from "@/api/errors";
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
import { cn } from "@/lib/utils";
import { CONNECT_SOURCE_NAMES } from "../AdapterLoginChrome";
import { ModelSourceMark } from "../onboarding/ModelSourceMark";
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

export interface ConnectAiProviderEventDetail {
  companyId: string;
  title?: string;
  description?: string;
  submitLabel?: string;
  agentIds?: string[];
  onConnected?: (
    binding: ConnectableAiBinding,
  ) =>
    | Promise<ConnectAiProviderCompletionResult | void>
    | ConnectAiProviderCompletionResult
    | void;
  onClose?: () => void;
}

type DialogPhase = "connect" | "applying" | "done" | "error";

const STEP2_CORE_ADAPTERS: ReadonlyArray<{
  type: ProviderAuthAdapterType;
  provider: Extract<AiProvider, "anthropic" | "openai" | "xai" | "google">;
  label: string;
  defaultName: (method: "subscription" | "api_key") => string;
}> = [
  {
    type: "claude_local",
    provider: "anthropic",
    label: "Claude",
    defaultName: (method) => (method === "subscription" ? "Claude subscription" : "Anthropic API key"),
  },
  {
    type: "codex_local",
    provider: "openai",
    label: "OpenAI",
    defaultName: (method) => (method === "subscription" ? "OpenAI subscription" : "OpenAI API key"),
  },
  {
    type: "grok_local",
    provider: "xai",
    label: "Grok",
    defaultName: (method) => (method === "subscription" ? "Grok subscription" : "xAI API key"),
  },
  {
    type: "antigravity_runtime",
    provider: "google",
    label: "Antigravity",
    defaultName: (method) => (method === "subscription" ? "Google subscription" : "Gemini API key"),
  },
];

function Step2ConnectModelContent({
  companyId,
  agentIds,
  submitLabel,
  onCancel,
  onComplete,
}: {
  companyId: string;
  agentIds?: string[];
  submitLabel?: string;
  onCancel: () => void;
  onComplete: (binding: ConnectableAiBinding) => void;
}) {
  const [selectedAdapter, setSelectedAdapter] = useState<ProviderAuthAdapterType | null>(null);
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
    if (!listed) {
      return [];
    }
    const enabledTypes = new Set(
      listed
        .filter((adapter) => !adapter.disabled)
        .map((adapter) => adapter.type),
    );
    const disabledTypes = new Set(
      listed
        .filter((adapter) => adapter.disabled)
        .map((adapter) => adapter.type),
    );
    const nativeRunner = listed.find(
      (adapter) =>
        adapter.type === "paperclip_runner" &&
        adapter.loaded !== false &&
        !adapter.disabled &&
        adapter.supportedRunners?.length !== 0,
    );
    const antigravityQualified = PAPERCLIP_RUNNER_ACPX_PROFILES.some(
      (profile) => profile.value === "antigravity" && profile.qualified,
    );
    const antigravityCandidate = nativeRunner?.candidateHarnesses?.find(
      (candidate) => candidate.agent === "antigravity",
    );
    const antigravityAvailable =
      (!cloud || harnessPolicy.isCloudRunnerProviderAllowed("antigravity")) &&
      Boolean(nativeRunner) &&
      (!nativeRunner?.supportedAdapters ||
        nativeRunner.supportedAdapters.includes("antigravity_runtime")) &&
      (antigravityQualified || Boolean(antigravityCandidate));

    return STEP2_CORE_ADAPTERS.filter((entry) => {
      if (entry.type === "antigravity_runtime") {
        return antigravityAvailable;
      }
      return (
        enabledTypes.has(entry.type) &&
        !disabledTypes.has(entry.type) &&
        (!cloud || harnessPolicy.isCloudHarnessAllowed(entry.type))
      );
    });
  }, [adaptersView.data, cloud, harnessPolicy]);

  const selectedEntry = selectedAdapter
    ? STEP2_CORE_ADAPTERS.find((entry) => entry.type === selectedAdapter) ?? null
    : null;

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
        onComplete={onComplete}
      />
    );
  }

  if (selectedEntry) {
    return (
      <AiConnectionCredentialStep
        providerDialog
        hideName
        companyId={companyId}
        provider={selectedEntry.provider}
        name={selectedEntry.defaultName("subscription")}
        nameForMethod={(method) =>
          selectedEntry.defaultName(method === "api_key" ? "api_key" : "subscription")
        }
        ownership={ownership}
        allAgents={canManageConnections}
        agentIds={targetAgentIds}
        environmentId={targetEnvironmentId}
        loginAgentId={resolvedLoginAgentId}
        onOtherModels={() => setSelectedAdapter(null)}
        onCancel={() => setSelectedAdapter(null)}
        onComplete={(result) => {
          onComplete({
            provider: selectedEntry.provider,
            method: result.method,
            mode: ownership === "shared" ? "shared" : "delegated",
            connectionId: result.connectionId,
            grantId: result.grantId,
          });
        }}
      />
    );
  }

  return (
    <div className="space-y-4">
      <ModelSourceTiles
        label="Model source"
        sources={recommendedSources.map((entry) => ({
          id: entry.type,
          label: CONNECT_SOURCE_NAMES[entry.type] ?? entry.label,
          icon: <ModelSourceMark type={entry.type} Fallback={Sparkles} />,
        }))}
        mode={null}
        selectedId={null}
        collapsed={false}
        onSelect={(id) => {
          const match = STEP2_CORE_ADAPTERS.find((entry) => entry.type === id);
          if (match) setSelectedAdapter(match.type);
        }}
      />
      <OnboardingCloudProviderSetup
        companyId={companyId}
        agentId={resolvedLoginAgentId}
        environmentId={targetEnvironmentId}
        onComplete={onComplete}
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
  const [completion, setCompletion] = useState<ConnectAiProviderCompletionResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastBinding, setLastBinding] = useState<ConnectableAiBinding | null>(null);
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
    setCompletion(null);
    setErrorMessage(null);
    setLastBinding(null);
    activeRequest.onClose?.();
  };

  const runOnConnected = async (
    expectedRequestId: number,
    activeRequest: ConnectAiProviderEventDetail,
    binding: ConnectableAiBinding,
  ) => {
    if (requestIdRef.current !== expectedRequestId) return;
    const companyId = activeRequest.companyId;
    setLastBinding(binding);
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(companyId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });

    if (!activeRequest.onConnected) {
      closeDialog();
      return;
    }

    setPhase("applying");
    setErrorMessage(null);
    try {
      const result = await activeRequest.onConnected(binding);
      if (requestIdRef.current !== expectedRequestId) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.all(companyId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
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
                onCancel={closeDialog}
                onComplete={(binding) => {
                  void runOnConnected(requestState.id, request, binding);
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
                    void runOnConnected(requestState.id, request, lastBinding);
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

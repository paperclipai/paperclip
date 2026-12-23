import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  aiRoutingModel,
  isAiConnectionCompatible,
  type AiConnectionBinding,
  type AiConnectionList,
  type AiProviderRouting,
  type AiRuntimeConnectionBinding,
} from "@paperclipai/shared";
import { aiConnectionsQueryOptions } from "@/lib/ai-connections-query";
import { agentsApi } from "@/api/agents";
import { useQueryView } from "@/components/QueryView";
import { queryKeys } from "@/lib/queryKeys";
import { isAiConnectionCompatibleForSelection } from "./model";

export type ConnectionModelResolution =
  | { status: "keep" }
  | { status: "pending" }
  | { status: "update"; model: string };

/**
 * Resolve whether the current model must change when a user selects an AI
 * connection. Compatible models stay intact; incompatible models are replaced
 * with the connection's preferred declared model or cleared so the user picks
 * a compatible one.
 */
export function resolveModelForAiConnectionChange({
  binding,
  harness,
  currentModel,
  accounts,
}: {
  binding: AiRuntimeConnectionBinding | undefined;
  harness: string;
  currentModel: string;
  accounts: AiConnectionList | undefined;
}): ConnectionModelResolution {
  if (!binding || binding.mode === "router") {
    return { status: "keep" };
  }
  const trimmedModel = currentModel.trim();
  const account = accounts?.connections.find((c) =>
    binding.mode === "responsible_user"
      ? c.provider === binding.provider &&
        c.isDefault &&
        c.ownerUserId === accounts.currentUserId &&
        c.ownership === "personal"
      : c.id === binding.connectionId && c.grantId === binding.grantId,
  );
  if (!account && binding.mode !== "responsible_user" && binding.method === "api_key") {
    // Fixed API bindings do not carry routing metadata; wait for the accounts
    // list to include the selected or newly created connection before deciding.
    return { status: "pending" };
  }
  if (!isAiConnectionCompatibleForSelection(account ?? binding, harness)) {
    return { status: "keep" };
  }

  const routing = account?.routing;
  const openRouter =
    routing?.kind === "openrouter" || (!routing && binding.provider === "openrouter");

  if (routing) {
    const declaredModels = routing.models.map((m) => aiRoutingModel(routing, harness, m.id));
    if (declaredModels.length > 0) {
      if (trimmedModel && declaredModels.includes(trimmedModel)) {
        return { status: "keep" };
      }
      if (routing.kind === "plugin" && routing.pluginKey) {
        const pluginProvider = accounts?.pluginProviders?.find(
          (p) => p.pluginKey === routing.pluginKey,
        );
        if (pluginProvider?.defaultModel) {
          const preferred = aiRoutingModel(routing, harness, pluginProvider.defaultModel);
          if (declaredModels.includes(preferred)) {
            return { status: "update", model: preferred };
          }
        }
      }
      return { status: "update", model: declaredModels[0]! };
    }
    if (openRouter && ["opencode_local", "pi_local"].includes(harness)) {
      return trimmedModel && !trimmedModel.startsWith("openrouter/")
        ? { status: "update", model: "" }
        : { status: "keep" };
    }
    if (harness === "opencode_local") {
      return trimmedModel && !trimmedModel.startsWith("paperclip/")
        ? { status: "update", model: "" }
        : { status: "keep" };
    }
    return { status: "keep" };
  }

  if (openRouter && ["opencode_local", "pi_local"].includes(harness)) {
    return trimmedModel && !trimmedModel.startsWith("openrouter/")
      ? { status: "update", model: "" }
      : { status: "keep" };
  }

  if (trimmedModel && !isAiConnectionCompatible(account ?? binding, harness, trimmedModel)) {
    return { status: "update", model: "" };
  }

  return { status: "keep" };
}

export function useConnectionModelsState(
  companyId: string | null | undefined,
  binding: AiConnectionBinding | undefined,
  harness: string,
  agentId?: string,
) {
  const accounts = useQuery(
    aiConnectionsQueryOptions(companyId, {
      agentId,
      enabled: Boolean(binding),
    }),
  );
  const connection = accounts.data?.connections.find((c) =>
    binding?.mode === "responsible_user"
      ? c.provider === binding.provider && c.isDefault && c.ownerUserId === accounts.data?.currentUserId && c.ownership === "personal"
      : c.id === binding?.connectionId && c.grantId === binding?.grantId,
  );
  const routing = connection?.routing;
  const openRouter = routing?.kind === "openrouter" || (!routing && binding?.provider === "openrouter");
  const boundless = routing?.kind === "boundless";
  const catalogProvider = openRouter ? "openrouter" : boundless ? "boundless" : undefined;
  const discover = Boolean(catalogProvider && !routing?.models.length);
  const pendingManualRefreshCountRef = useRef(0);
  // Reuse the existing public catalog and its query cache. OpenRouter returns
  // OpenCode IDs; strip only that transport prefix for other harnesses
  // (openrouter/auto is itself a valid upstream model ID). Boundless returns
  // raw upstream IDs and aiRoutingModel adds paperclip/ for OpenCode.
  const catalog = useQuery({
    queryKey: queryKeys.agents.adapterModels(companyId ?? "none", "opencode_local", null, catalogProvider ?? "openrouter"),
    queryFn: () => {
      const refresh = pendingManualRefreshCountRef.current > 0;
      return agentsApi.adapterModels(companyId!, "opencode_local", {
        provider: catalogProvider!,
        ...(refresh ? { refresh: true } : {}),
      });
    },
    enabled: Boolean(companyId && discover),
    staleTime: 60_000,
  });
  const catalogView = useQueryView(catalog);
  const effectiveRouting: AiProviderRouting | undefined = routing ?? (openRouter
    ? { kind: "openrouter", protocol: "chat", auth: "bearer", models: [] }
    : undefined);
  const modelOptions = discover
    ? (catalog.data ?? []).map((m) => ({
        ...m,
        id: openRouter
          ? (["opencode_local", "pi_local"].includes(harness) ? m.id : m.id.replace(/^openrouter\//, ""))
          : m.id,
      }))
    : routing?.models ?? [];
  const connectionModels = effectiveRouting
    ? {
        models: modelOptions.map((m) => ({
          id: aiRoutingModel(effectiveRouting, harness, m.id),
          label: m.label ?? m.id,
        })),
        isLoading: discover && (catalog.isLoading || catalogView.kind === "reconnecting"),
        error: discover && catalogView.kind === "error" ? catalog.error : null,
        refreshing: discover && catalog.isFetching,
        refreshModels: discover
          ? async () => {
              if (!companyId) return;
              pendingManualRefreshCountRef.current += 1;
              try {
                await catalog.refetch();
              } finally {
                pendingManualRefreshCountRef.current = Math.max(0, pendingManualRefreshCountRef.current - 1);
              }
            }
          : undefined,
        resolveModel: (model: string) =>
          aiRoutingModel(effectiveRouting, harness, model),
      }
    : undefined;
  return {
    connectionModels,
    loading: accounts.isLoading,
    refreshing: accounts.isFetching,
    error: accounts.error,
    refresh: async () => { await accounts.refetch(); },
  };
}

export function useConnectionModels(
  companyId: string | null | undefined,
  binding: AiConnectionBinding | undefined,
  harness: string,
  agentId?: string,
) {
  return useConnectionModelsState(companyId, binding, harness, agentId).connectionModels;
}

import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { AiConnectionBinding } from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";

function findResponsibleCodexConnection(
  accounts: Awaited<ReturnType<typeof aiConnectionsApi.list>> | undefined,
  binding: AiConnectionBinding | undefined,
) {
  if (!accounts || binding?.mode !== "responsible_user") return undefined;
  return accounts.connections.find(
    (c) =>
      c.provider === binding.provider
      && c.isDefault
      && c.ownerUserId === accounts.currentUserId
      && c.ownership === "personal",
  );
}

export function useCodexPlanType(
  companyId: string | undefined,
  binding: AiConnectionBinding | undefined,
  enabled: boolean,
): string | null | undefined {
  const accounts = useQuery({
    queryKey: ["ai-connections", companyId],
    queryFn: () => aiConnectionsApi.list(companyId!),
    enabled: Boolean(companyId && enabled && binding?.mode === "responsible_user"),
    staleTime: 60_000,
  });
  const resolved = findResponsibleCodexConnection(accounts.data, binding);
  const connectionId =
    binding?.mode === "responsible_user"
      ? resolved?.id ?? null
      : binding?.connectionId ?? null;
  const grantId =
    binding?.mode === "responsible_user"
      ? resolved?.grantId ?? undefined
      : binding?.grantId ?? undefined;
  const usage = useQuery({
    queryKey: ["ai-connection-usage", companyId, connectionId, grantId ?? null],
    queryFn: () => aiConnectionsApi.probeUsage(companyId!, connectionId!, grantId),
    enabled: Boolean(companyId && enabled && connectionId),
    staleTime: 60_000,
  });
  return usage.data?.planType;
}

export async function resolveCodexPlanType(
  cache: QueryClient,
  companyId: string | undefined,
  binding: AiConnectionBinding | undefined,
  fallbackPlanType?: string | null,
): Promise<string | null | undefined> {
  if (!companyId || !binding) return fallbackPlanType;
  let connectionId: string | null = null;
  let grantId: string | undefined = undefined;
  if (binding.mode === "responsible_user") {
    try {
      const accounts = await cache.ensureQueryData({
        queryKey: ["ai-connections", companyId],
        queryFn: () => aiConnectionsApi.list(companyId),
        staleTime: 60_000,
      });
      const matched = findResponsibleCodexConnection(accounts, binding);
      connectionId = matched?.id ?? null;
      grantId = matched?.grantId ?? undefined;
    } catch {
      return fallbackPlanType;
    }
  } else {
    connectionId = binding.connectionId ?? null;
    grantId = binding.grantId ?? undefined;
  }
  if (!connectionId) return undefined;
  try {
    const usage = await cache.ensureQueryData({
      queryKey: ["ai-connection-usage", companyId, connectionId, grantId ?? null],
      queryFn: () => aiConnectionsApi.probeUsage(companyId, connectionId, grantId),
      staleTime: 60_000,
    });
    return usage?.planType;
  } catch {
    return fallbackPlanType;
  }
}

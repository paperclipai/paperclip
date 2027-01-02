import { queryOptions } from "@tanstack/react-query";
import { dotInvitationsApi } from "@/api/dotInvitations";

export function dotConnectionKey(companyId: string | undefined, agentId: string | undefined, userId: string | null) {
  return ["dot-binding", companyId, agentId, ...(userId ? [userId] : [])] as const;
}

export function dotConnectionQuery(
  companyId: string | undefined,
  agentId: string | undefined,
  surface: "runtime" | "invitation",
  userId: string | null,
) {
  return queryOptions({
    queryKey: dotConnectionKey(companyId, agentId, userId),
    enabled: !!companyId && !!agentId,
    ...(surface === "invitation" ? { staleTime: 0 } : {}),
    refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) => {
      const startedAt = performance.now();
      // Both surfaces refetch before copying. Never reuse an HTTP read
      // started before the click, even when it came from a different query.
      const connection = await dotInvitationsApi.connection(companyId!, agentId!, signal, true);
      const lifetime = connection.binding?.subscriptionExpiresInMs;
      return { ...connection, recheckAt: lifetime == null ? null : startedAt + lifetime };
    },
    refetchOnMount: query => query.state.data?.binding?.subscriptionExpired ? "always" : true,
    refetchIntervalInBackground: false,
    refetchInterval: ({ state }) => {
      if (state.error || state.fetchStatus !== "idle" || !state.data) return false;
      const { binding, agentLifecycleState, canConfigureConnection, recheckAt } = state.data;
      const deadline = binding?.subscriptionVerified && recheckAt != null
        ? Math.min(2_147_483_647, Math.max(1_000, Math.ceil(recheckAt - performance.now())))
        : Infinity;
      const pending = surface === "invitation"
        ? agentLifecycleState !== "ready" || !canConfigureConnection || binding?.status !== "ready" || !binding.subscriptionVerified
        : binding?.status === "pairing" || (binding?.connected && !binding.subscriptionVerified)
          || binding?.hasPendingChallenge || binding?.assignment;
      if (pending) return Math.min(deadline, surface === "invitation" ? 2_500 : 5_000);
      return Number.isFinite(deadline) ? deadline : false;
    },
  });
}

import { queryOptions } from "@tanstack/react-query";
import { chatEndpointsApi, type ChatIdentityLink } from "@/api/chatEndpoints";
import { queryKeys } from "@/lib/queryKeys";

function hasLinkedCurrentUser(
  rows: readonly ChatIdentityLink[] | undefined,
  currentUserId?: string | null,
): boolean {
  if (!currentUserId || !rows) return false;
  return rows.some(
    (identity) =>
      identity.status === "linked" && identity.paperclipUserId === currentUserId,
  );
}

export function chatEndpointSetupResumeQuery(
  endpointId: string,
  options?: {
    enabled?: boolean;
    pollUntilWebhookVerified?: boolean;
    pollUntilProviderConfigured?: boolean;
  },
) {
  return queryOptions({
    queryKey: ["chat-endpoint-setup-resume", endpointId] as const,
    queryFn: () => chatEndpointsApi.get(endpointId),
    enabled: options?.enabled ?? Boolean(endpointId),
    refetchIntervalInBackground: false,
    refetchInterval: options?.pollUntilWebhookVerified
      ? (query) => (query.state.data?.setup?.webhookVerifiedAt ? false : 1_500)
      : options?.pollUntilProviderConfigured
        ? (query) => {
            const data = query.state.data;
            const configured = Boolean(
              data?.botExternalId &&
                data?.providerAccountId &&
                (data?.setup?.step === "test" ||
                  data?.setup?.step === "complete"),
            );
            return configured ? false : 2_500;
          }
        : false,
  });
}

export function chatEndpointSetupPrincipalsQuery(
  endpointId: string,
  options?: {
    enabled?: boolean;
    currentUserId?: string | null;
    pollWhileUnlinked?: boolean;
  },
) {
  return queryOptions({
    queryKey: queryKeys.chatEndpoints.principals(endpointId),
    queryFn: () => chatEndpointsApi.listPrincipals(endpointId),
    enabled: options?.enabled ?? Boolean(endpointId),
    refetchIntervalInBackground: false,
    refetchInterval: options?.pollWhileUnlinked
      ? (query) =>
          hasLinkedCurrentUser(query.state.data, options.currentUserId)
            ? false
            : 1_500
      : false,
  });
}

export function chatEndpointResourcesQuery(
  endpointId: string,
  options?: {
    enabled?: boolean;
    live?: boolean;
  },
) {
  return queryOptions({
    queryKey: queryKeys.chatEndpoints.resources(endpointId),
    queryFn: () => chatEndpointsApi.listResources(endpointId),
    enabled: options?.enabled ?? Boolean(endpointId),
    staleTime: 0,
    refetchInterval: options?.live ? 5_000 : false,
    refetchIntervalInBackground: false,
  });
}

export function chatEndpointSetupTestStatusQuery(
  endpointId: string,
  options?: {
    enabled?: boolean;
  },
) {
  return queryOptions({
    queryKey: ["chat-endpoint-setup-test-status", endpointId] as const,
    queryFn: () => chatEndpointsApi.setupTestStatus(endpointId),
    enabled: options?.enabled ?? Boolean(endpointId),
    refetchIntervalInBackground: false,
    refetchInterval: (query) =>
      query.state.data?.messageReceivedAt ? false : 2_000,
  });
}

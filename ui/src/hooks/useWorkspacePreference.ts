import { useContext } from "react";
import { QueryClient, QueryClientContext } from "@tanstack/react-query";
import type { BoardBootstrapSession, UpdateWorkspacePreference, WorkspacePreference } from "@paperclipai/shared";
import { useBootstrapQuery } from "@/api/bootstrap-query";
import { workspacePreferencesApi } from "@/api/workspacePreferences";
import { queryKeys } from "@/lib/queryKeys";
import { useAccountBoundMutation } from "./useAccountBoundMutation";
import { useResolvedViewerId } from "./useResolvedViewerId";

let detachedClient: QueryClient | null = null;

/** The viewer's personal preferences. Isolated previews without a query provider never fetch. */
export function useWorkspacePreference() {
  const contextClient = useContext(QueryClientContext);
  const client = contextClient ?? (detachedClient ??= new QueryClient());
  const viewer = useResolvedViewerId({ client, enabled: contextClient != null });
  const { userId } = viewer;
  const sessionState = contextClient ? client.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session) : undefined;
  const sessionBootstrap = sessionState?.status === "success" ? sessionState.data?.boardBootstrap : undefined;
  const bootstrapPreference: WorkspacePreference | undefined =
    userId &&
    sessionBootstrap?.userId === userId &&
    sessionBootstrap.workspacePreference?.userId === userId
      ? sessionBootstrap.workspacePreference
      : undefined;
  const query = useBootstrapQuery({
    queryKey: queryKeys.workspacePreferences.mine(userId),
    queryFn: () => workspacePreferencesApi.get(),
    enabled: contextClient != null && !!userId,
    refetchOnWindowFocus: false,
  }, contextClient && sessionBootstrap && bootstrapPreference
    ? { identity: sessionBootstrap, data: bootstrapPreference, updatedAt: sessionState?.dataUpdatedAt ?? 0 }
    : undefined, client);
  return {
    client,
    attached: contextClient != null,
    userId,
    /** Last known value for this viewer; kept when a later refresh fails. */
    preference: userId && query.data?.userId === userId ? query.data : undefined,
    isSuccess: query.isSuccess,
    loaded: !contextClient || (viewer.loaded && (!userId || query.isSuccess || query.isFetched)),
    error: viewer.error ?? query.error,
    retry: async () => {
      if (viewer.error) return viewer.retry();
      if (userId) return query.refetch();
    },
  };
}

/** Saves part of the viewer's preferences, bound to the account that asked for it. */
export function useSaveWorkspacePreference({ client, attached, userId }: Pick<
  ReturnType<typeof useWorkspacePreference>, "client" | "attached" | "userId"
>) {
  const mutation = useAccountBoundMutation({
    mutationFn: async ({ companyId, update, owner }: { companyId: string; update: UpdateWorkspacePreference; owner: string }) => {
      const result = await workspacePreferencesApi.update(companyId, update);
      if (result.userId !== owner) throw new Error("Your account changed. Reload your workspace preference and try again.");
      return result;
    },
    onSuccess: (result) => {
      // Only a response in its original verified account may update the cache.
      client.setQueryData(queryKeys.workspacePreferences.mine(result.userId), result);
    },
  }, client);
  const mine = mutation.variables?.owner === userId;
  return {
    error: mine ? mutation.error : null,
    isSaving: mutation.isPending && mine,
    reset: mutation.reset,
    save: async (companyId: string, update: UpdateWorkspacePreference) => {
      if (!attached || !userId) throw new Error("Sign in before changing your workspace.");
      return mutation.mutateAsync({ companyId, update, owner: userId });
    },
  };
}

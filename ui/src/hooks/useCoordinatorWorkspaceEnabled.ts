import { useContext, useLayoutEffect } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import type { BoardBootstrapSession, WorkspacePreference } from "@paperclipai/shared";
import { useAccountBoundMutation } from "./useAccountBoundMutation";
import { useResolvedViewerId } from "./useResolvedViewerId";
import { workspacePreferencesApi } from "@/api/workspacePreferences";
import { queryKeys } from "@/lib/queryKeys";

let detachedClient: QueryClient | null = null;
const getDetachedClient = () => detachedClient ??= new QueryClient();
const appliedBootstrapPreferences = new WeakMap<QueryClient, WeakSet<object>>();

export function useCoordinatorWorkspaceEnabled() {
  const contextClient = useContext(QueryClientContext);
  const client = contextClient ?? getDetachedClient();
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
  const bootstrapUpdatedAt = sessionState?.dataUpdatedAt ?? 0;
  const preferenceKey = queryKeys.workspacePreferences.mine(userId);
  const bootstrapPending =
    !!contextClient &&
    !!bootstrapPreference &&
    (!appliedBootstrapPreferences.get(contextClient)?.has(bootstrapPreference) ||
      client.getQueryState(preferenceKey)?.data === undefined);

  useLayoutEffect(() => {
    if (!contextClient || !bootstrapPreference) return;
    let applied = appliedBootstrapPreferences.get(contextClient);
    if (!applied) {
      applied = new WeakSet();
      appliedBootstrapPreferences.set(contextClient, applied);
    }
    if (applied.has(bootstrapPreference) && contextClient.getQueryState(preferenceKey)?.data !== undefined) {
      return;
    }
    applied.add(bootstrapPreference);
    void contextClient.cancelQueries({ queryKey: preferenceKey, exact: true });
    contextClient.setQueryData(preferenceKey, bootstrapPreference, { updatedAt: bootstrapUpdatedAt });
  }, [bootstrapPreference, bootstrapUpdatedAt, contextClient, preferenceKey]);

  const preference = useQuery({
    queryKey: preferenceKey,
    queryFn: () => workspacePreferencesApi.get(),
    initialData: bootstrapPreference,
    initialDataUpdatedAt: bootstrapPreference ? bootstrapUpdatedAt : undefined,
    enabled: contextClient != null && !!userId && !bootstrapPending,
  }, client);
  const effectivePreference = bootstrapPending && bootstrapPreference ? bootstrapPreference : preference.data;
  const preferenceLoaded = bootstrapPending || preference.isFetched || !!bootstrapPreference;
  const mutation = useAccountBoundMutation({
    mutationFn: async ({ companyId, enabled, owner }: { companyId: string; enabled: boolean; owner: string }) => {
      const result = await workspacePreferencesApi.update(companyId, { coordinatorWorkspaceEnabled: enabled });
      if (result.userId !== owner) throw new Error("Your account changed. Reload your workspace preference and try again.");
      return result;
    },
    onSuccess: (result) => {
      // Only a response in its original verified account may update the cache.
      client.setQueryData(queryKeys.workspacePreferences.mine(result.userId), result);
    },
  }, client);
  const classicWorkspaceEnabled = !!userId && (bootstrapPending || preference.isSuccess)
    && effectivePreference?.userId === userId && effectivePreference.coordinatorWorkspaceEnabled === false;
  return {
    enabled: !!contextClient && !classicWorkspaceEnabled,
    loaded: !contextClient || (viewer.loaded && (!userId || preferenceLoaded)),
    userId,
    error: viewer.error ?? preference.error
      ?? (mutation.variables?.owner === userId ? mutation.error : null),
    isSaving: mutation.isPending && mutation.variables?.owner === userId,
    setEnabled: async (companyId: string, enabled: boolean) => {
      if (!contextClient || !userId) throw new Error("Sign in before changing your workspace.");
      return mutation.mutateAsync({ companyId, enabled, owner: userId });
    },
    retry: async () => {
      mutation.reset();
      if (viewer.error) return viewer.retry();
      if (userId) return preference.refetch();
    },
  };
}

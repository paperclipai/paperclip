import { useContext, useLayoutEffect, useRef } from "react";
import { QueryClient, QueryClientContext } from "@tanstack/react-query";
import type { BoardBootstrapSession, WorkspacePreference } from "@paperclipai/shared";
import { useBootstrapQuery } from "@/api/bootstrap-query";
import { errorStatus } from "@/api/errors";
import { bindAccount } from "@/lib/account-scope";
import { useAccountBoundMutation } from "./useAccountBoundMutation";
import { useResolvedViewerId } from "./useResolvedViewerId";
import { workspacePreferencesApi } from "@/api/workspacePreferences";
import { queryKeys } from "@/lib/queryKeys";

let detachedClient: QueryClient | null = null;
const getDetachedClient = () => detachedClient ??= new QueryClient();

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
  const preference = useBootstrapQuery({
    queryKey: queryKeys.workspacePreferences.mine(userId),
    queryFn: () => workspacePreferencesApi.get(),
    enabled: contextClient != null && !!userId,
    refetchOnWindowFocus: false,
  }, contextClient && sessionBootstrap && bootstrapPreference
    ? { identity: sessionBootstrap, data: bootstrapPreference, updatedAt: bootstrapUpdatedAt }
    : undefined, client);
  const preferenceLoaded = preference.isSuccess || preference.isFetched;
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
  const lastWorkspace = useRef<{ userId: string; classic: boolean; account: ReturnType<typeof bindAccount> } | null>(null);
  const cachedSession = sessionState?.data;
  const cachedUserId = cachedSession?.user?.id ?? cachedSession?.session?.userId;
  const previousWorkspace = lastWorkspace.current;
  const retainWorkspace = !!contextClient && !userId && errorStatus(viewer.error) === 500
    && previousWorkspace?.userId === cachedUserId && previousWorkspace?.account.isCurrentAccount();
  const hasWorkspace = !!userId && preference.isSuccess && preference.data?.userId === userId;
  const classicWorkspaceEnabled = hasWorkspace && preference.data?.coordinatorWorkspaceEnabled === false;

  useLayoutEffect(() => {
    if (contextClient && userId && hasWorkspace) {
      const account = bindAccount(client);
      if (account.isCurrentAccount()) {
        lastWorkspace.current = { userId, classic: classicWorkspaceEnabled, account };
        return;
      }
    }
    if (!retainWorkspace) lastWorkspace.current = null;
  }, [client, contextClient, userId, hasWorkspace, classicWorkspaceEnabled, retainWorkspace]);

  return {
    enabled: !!contextClient && !(retainWorkspace ? previousWorkspace?.classic : classicWorkspaceEnabled),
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

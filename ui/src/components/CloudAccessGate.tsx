import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Navigate, Outlet, useLocation } from "@/lib/router";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { ApiError } from "@/api/client";
import { authApi } from "@/api/auth";
import { boardAccessQueryOptions } from "@/api/board-access-query";
import { markBootstrapSnapshotApplied, useBootstrapQuery } from "@/api/bootstrap-query";
import { healthApi } from "@/api/health";
import { isTemporaryApiError } from "@/api/response";
import { useConnectivityStore } from "@/lib/connectivity";
import { reconnectDelayFor, retryWhileTransient } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import { BootstrapPendingPage } from "@/components/BootstrapPendingPage";
import { PaperclipLoading } from "@/components/AnimatedPaperclipIcon";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CloudSignIn } from "@/components/CloudSignIn";
import { useSuppressConnectionBanner } from "@/components/ConnectionStatusBanner";
import { clearCloudSignInAttempt } from "@/lib/cloud-sign-in";

/** Poll while the server reports `starting`; outages are polled by `lib/connectivity`. */
const SERVER_STARTING_POLL_MS = 5_000;
const deniedBootstrapAccounts = new WeakMap<QueryClient, Map<string, object>>();

export function CloudAccessError({
  temporary,
  retrying,
  onRetry,
}: {
  temporary: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  useSuppressConnectionBanner(temporary);
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-4 px-4 py-16">
      <RefreshCw className="size-6 text-muted-foreground" aria-hidden="true" />
      <div className="flex flex-col gap-2" role="status">
        <h1 className="text-xl font-semibold">
          {temporary ? "Reconnecting to Paperclip" : "Unable to load Paperclip"}
        </h1>
        <p className="text-sm text-muted-foreground">
          {temporary
            ? "The server may be restarting or your connection was interrupted. We’ll try again every few seconds and reconnect automatically."
            : "We couldn’t check your access to this instance. Try again, or contact your instance administrator if this continues."}
        </p>
      </div>
      <div>
        <Button variant="outline" onClick={onRetry} disabled={retrying}>
          {retrying ? "Connecting…" : "Try again"}
        </Button>
      </div>
    </div>
  );
}

function NoBoardAccessPage() {
  return (
    <div className="mx-auto max-w-xl py-10">
      <Card className="block p-6">
        <h1 className="text-xl font-semibold">No organization access</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          This account is signed in, but it does not have an active organization membership or instance-admin access on
          this Paperclip instance.
        </p>
        <p className="mt-2 text-sm text-muted-foreground">
          Use an organization invite or sign in with an account that already belongs to this org.
        </p>
      </Card>
    </div>
  );
}

function LocalOperatorSignIn() {
  return (
    <div className="mx-auto max-w-xl py-10">
      <Card className="flex flex-col gap-3 p-6">
        <h1 className="text-xl font-semibold">Open Paperclip from your terminal</h1>
        <p className="text-sm text-muted-foreground">
          This board only opens in a browser you signed in from this computer. Run this command in a terminal:
        </p>
        <pre className="rounded-md bg-muted px-3 py-2 text-sm"><code>paperclipai open</code></pre>
        <p className="text-sm text-muted-foreground">
          It opens the board here and keeps this browser signed in.
        </p>
      </Card>
    </div>
  );
}

export function CloudAccessGate({ allowMembershipRequest = false }: { allowMembershipRequest?: boolean } = {}) {
  const location = useLocation();
  const queryClient = useQueryClient();
  const connectivity = useConnectivityStore();
  const [hasOpenedBoard, setHasOpenedBoard] = useState(false);
  // The board cannot open without these checks, so transient failures retry
  // until they succeed (never a 401/403). During an outage the retries pause
  // and the connectivity store's single probe loop decides when to resume.
  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data?.status === "starting") return SERVER_STARTING_POLL_MS;
      return data?.deploymentMode === "authenticated" && data.bootstrapStatus === "bootstrap_pending"
        ? 2000
        : false;
    },
    refetchIntervalInBackground: true,
  });

  const isAuthenticatedMode = healthQuery.data?.deploymentMode === "authenticated";
  const isBootstrapPending = isAuthenticatedMode && healthQuery.data?.bootstrapStatus === "bootstrap_pending";
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: isAuthenticatedMode,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  });

  useEffect(() => {
    if (sessionQuery.data) clearCloudSignInAttempt();
  }, [sessionQuery.data]);

  const sessionBootstrap = sessionQuery.isSuccess ? sessionQuery.data?.boardBootstrap : undefined;
  const sessionUserId = sessionQuery.data?.user.id ?? null;
  const previousSessionUserId = useRef<string | null>(null);
  const accessError = queryClient.getQueryState([...queryKeys.access.currentBoardAccess, sessionUserId])?.error;
  const accessDenied = (sessionUserId !== null && deniedBootstrapAccounts.get(queryClient)?.has(sessionUserId))
    || (accessError instanceof ApiError && (accessError.status === 401 || accessError.status === 403));
  const bootstrap = sessionBootstrap?.userId === sessionQuery.data?.user.id
    && sessionBootstrap?.boardAccess.userId === sessionQuery.data?.user.id && !accessDenied ? sessionBootstrap : undefined;
  const boardAccessQuery = useBootstrapQuery({
    ...boardAccessQueryOptions(
      sessionUserId,
      bootstrap,
      sessionQuery.dataUpdatedAt,
      () => {
        const current = queryClient.getQueryData<Awaited<ReturnType<typeof authApi.getSession>>>(queryKeys.auth.session);
        if (current?.user.id === sessionUserId) void queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
      },
      () => {
        if (!sessionUserId) return;
        let denied = deniedBootstrapAccounts.get(queryClient);
        if (!denied) deniedBootstrapAccounts.set(queryClient, denied = new Map());
        denied.set(sessionUserId, {});
      },
      (startedSnapshot) => {
        const denied = deniedBootstrapAccounts.get(queryClient);
        if (!sessionUserId || !denied?.has(sessionUserId)) return;
        const started = startedSnapshot as { bootstrap: object | undefined; denial: object | undefined };
        if (started.denial !== denied.get(sessionUserId)) return;
        if (started.bootstrap) markBootstrapSnapshotApplied(queryClient, [...queryKeys.access.currentBoardAccess, sessionUserId], started.bootstrap);
        denied.delete(sessionUserId);
      },
      () => {
        const current = queryClient.getQueryData<Awaited<ReturnType<typeof authApi.getSession>>>(queryKeys.auth.session);
        const bootstrap = current?.user.id === sessionUserId && current.boardBootstrap?.userId === sessionUserId
          && current.boardBootstrap.boardAccess.userId === sessionUserId ? current.boardBootstrap : undefined;
        return { bootstrap, denial: sessionUserId ? deniedBootstrapAccounts.get(queryClient)?.get(sessionUserId) : undefined };
      },
    ),
    enabled: isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  }, bootstrap ? { identity: bootstrap, data: bootstrap.boardAccess, updatedAt: sessionQuery.dataUpdatedAt } : undefined);
  useEffect(() => {
    const previous = previousSessionUserId.current;
    previousSessionUserId.current = sessionUserId;
    if (!previous || previous === sessionUserId) return;
    deniedBootstrapAccounts.get(queryClient)?.delete(previous);
    queryClient.removeQueries({ queryKey: [...queryKeys.access.currentBoardAccess, previous], exact: true });
  }, [queryClient, sessionUserId]);
  const claimMutation = useMutation({
    mutationFn: () => accessApi.claimBootstrapAdmin(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
      await queryClient.invalidateQueries({ queryKey: queryKeys.health });
      await queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      await queryClient.invalidateQueries({ queryKey: queryKeys.companies.stats });
      await queryClient.invalidateQueries({ queryKey: queryKeys.access.currentBoardAccess });
    },
  });

  const activeQueries = [
    healthQuery,
    ...(isAuthenticatedMode ? [sessionQuery] : []),
    ...(isAuthenticatedMode && !isBootstrapPending && sessionQuery.data ? [boardAccessQuery] : []),
  ];
  const isServerStarting = healthQuery.data?.status === "starting";
  // A background outage must not unmount editors and discard drafts. Cached
  // access is only retained for transport failures; 401/403 still fail closed.
  const blockingError = activeQueries.find((query) => query.error && !isTemporaryApiError(query.error))?.error
    ?? (isAuthenticatedMode && !isBootstrapPending && sessionQuery.data && accessDenied ? new ApiError("Access check denied", 401, null) : null);
  // Nothing cached yet and the check is retrying a transient failure, or is
  // paused because the connectivity store has confirmed an outage.
  const isWaitingForConnection = activeQueries.some((query) => query.data === undefined
    && (query.fetchStatus === "paused" || isTemporaryApiError(query.error ?? query.failureReason)));
  const isLoading =
    healthQuery.isLoading ||
    (isAuthenticatedMode && sessionQuery.isLoading) ||
    (isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data && boardAccessQuery.isLoading);
  const hasBoardAccess = allowMembershipRequest || !isAuthenticatedMode
    || !!boardAccessQuery.data?.isInstanceAdmin || (boardAccessQuery.data?.companyIds.length ?? 0) > 0;
  const canAccessBoard = !isLoading && !blockingError && !isBootstrapPending
    && (!isAuthenticatedMode || !!sessionQuery.data) && hasBoardAccess;
  useEffect(() => {
    if (!canAccessBoard) setHasOpenedBoard(false);
    else if (healthQuery.data?.status === "ok") setHasOpenedBoard(true);
  }, [canAccessBoard, healthQuery.data?.status]);
  // A restarting server answers health with `starting`. Hand that to the
  // connectivity store so the app-level banner shows and its probe loop
  // refreshes everything once health reports `ok`.
  useEffect(() => {
    if (isServerStarting) connectivity.reportServerStarting();
  }, [isServerStarting, connectivity]);

  if (blockingError || isWaitingForConnection || (isServerStarting && !hasOpenedBoard)) {
    return (
      <CloudAccessError
        temporary={!blockingError}
        // A query sleeping between retries is still "fetching"; only an attempt
        // the user is waiting on counts.
        retrying={activeQueries.some((query) => query.isFetching && query.failureCount === 0)}
        onRetry={() => {
          connectivity.probeNow();
          for (const query of activeQueries) {
            if (query.error || query.data === undefined || (query === healthQuery && isServerStarting)
              || (query === boardAccessQuery && accessDenied)) {
              // Skip the rest of the current backoff step: the user asked now.
              void query.refetch({ cancelRefetch: true });
            }
          }
        }}
      />
    );
  }

  if (isLoading) {
    return <PaperclipLoading />;
  }

  if (healthQuery.data?.localOperatorSignInRequired) {
    return <LocalOperatorSignIn />;
  }

  if (isAuthenticatedMode && healthQuery.data?.cloud && !sessionQuery.data) {
    return <CloudSignIn cloud={healthQuery.data.cloud} returnTo={`${location.pathname}${location.search}${location.hash}`} />;
  }

  if (isBootstrapPending) {
    const health = healthQuery.data;
    if (!health) {
      return <PaperclipLoading />;
    }
    const claimError = claimMutation.error instanceof ApiError
      ? { status: claimMutation.error.status, message: claimMutation.error.message }
      : claimMutation.error instanceof Error
        ? { message: claimMutation.error.message }
        : null;
    return (
      <BootstrapPendingPage
        claimAvailable={health.deploymentExposure === "private"}
        hasActiveInvite={health.bootstrapInviteActive}
        session={sessionQuery.data}
        claimState={claimMutation.isSuccess ? "success" : claimMutation.isPending ? "claiming" : "idle"}
        claimError={claimError}
        onClaim={() => claimMutation.mutate()}
      />
    );
  }

  if (isAuthenticatedMode && !sessionQuery.data) {
    const next = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate to={`/auth?next=${next}`} replace />;
  }

  // Private invitation pages may let signed-in nonmembers request access.
  // Their token APIs still enforce membership before granting any authority.
  if (!hasBoardAccess) {
    return <NoBoardAccessPage />;
  }

  // Outages after the board opened are shown by the app-level
  // `ConnectionStatusBanner`, not here.
  return <Outlet />;
}

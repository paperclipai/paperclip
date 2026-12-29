import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Navigate, Outlet, useLocation } from "@/lib/router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { ApiError } from "@/api/client";
import { authApi } from "@/api/auth";
import { boardAccessQueryOptions } from "@/api/board-access-query";
import { useBootstrapQuery } from "@/api/bootstrap-query";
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
import {
  getAdoptedEarlyAgentChatBootstrap,
  type EarlyAgentChatBootstrapPayload,
} from "@/lib/issue-chat-bootstrap";

/** Poll while the server reports `starting`; outages are polled by `lib/connectivity`. */
const SERVER_STARTING_POLL_MS = 5_000;

function parseAgentChatRouteParams(pathname: string): { companyPrefix: string; agentRef: string } | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== 3 || parts[1] !== "chats" || !parts[0] || !parts[2]) return null;
  try {
    const companyPrefix = decodeURIComponent(parts[0]);
    const agentRef = decodeURIComponent(parts[2]);
    if (!companyPrefix || companyPrefix.includes("/") || !agentRef || agentRef.includes("/")) return null;
    return { companyPrefix, agentRef };
  } catch {
    return null;
  }
}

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
  const agentChatRoute = parseAgentChatRouteParams(location.pathname);
  const earlyAgentChatRouteKey = agentChatRoute
    ? `${agentChatRoute.companyPrefix.toUpperCase()}:${agentChatRoute.agentRef.toLowerCase()}`
    : null;
  const earlyAgentChatHandle = agentChatRoute
    ? getAdoptedEarlyAgentChatBootstrap(queryClient, agentChatRoute.companyPrefix, agentChatRoute.agentRef)
    : null;
  const [earlyAgentChatState, setEarlyAgentChatState] = useState<{
    routeKey: string;
    payload: EarlyAgentChatBootstrapPayload | null;
  } | null>(() =>
    earlyAgentChatHandle && earlyAgentChatRouteKey
      ? { routeKey: earlyAgentChatRouteKey, payload: earlyAgentChatHandle.payload }
      : null,
  );
  useEffect(() => {
    if (!earlyAgentChatHandle || !earlyAgentChatRouteKey) {
      setEarlyAgentChatState(null);
      return;
    }
    if (earlyAgentChatHandle.settled) {
      setEarlyAgentChatState({ routeKey: earlyAgentChatRouteKey, payload: earlyAgentChatHandle.payload });
      return;
    }
    let cancelled = false;
    setEarlyAgentChatState({ routeKey: earlyAgentChatRouteKey, payload: earlyAgentChatHandle.payload });
    void earlyAgentChatHandle.promise.then((payload) => {
      if (!cancelled) {
        setEarlyAgentChatState({ routeKey: earlyAgentChatRouteKey, payload });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [earlyAgentChatHandle?.promise, earlyAgentChatHandle?.settled, earlyAgentChatRouteKey]);
  const resolvedEarlyAgentChat =
    earlyAgentChatHandle?.payload ??
    (earlyAgentChatRouteKey && earlyAgentChatState?.routeKey === earlyAgentChatRouteKey
      ? earlyAgentChatState.payload
      : null);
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
  const cachedSessionState = queryClient.getQueryState<{ user?: { id?: string } } | null>(queryKeys.auth.session);
  const hasCachedAuthenticatedSession = Boolean(cachedSessionState?.data?.user?.id);
  const sessionQueryEnabled = isAuthenticatedMode || (healthQuery.isLoading && hasCachedAuthenticatedSession);
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: sessionQueryEnabled,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  });

  useEffect(() => {
    if (sessionQuery.data) clearCloudSignInAttempt();
  }, [sessionQuery.data]);

  const sessionBootstrap = sessionQuery.isSuccess ? sessionQuery.data?.boardBootstrap : undefined;
  const bootstrap = sessionBootstrap?.userId === sessionQuery.data?.user.id
    && sessionBootstrap?.boardAccess.userId === sessionQuery.data?.user.id ? sessionBootstrap : undefined;
  const boardAccessQuery = useBootstrapQuery({
    ...boardAccessQueryOptions(
      sessionQuery.data?.user.id ?? null,
      sessionQuery.data?.boardBootstrap,
      sessionQuery.dataUpdatedAt,
      () => { void queryClient.invalidateQueries({ queryKey: queryKeys.auth.session }); },
    ),
    enabled: isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  }, bootstrap ? { identity: bootstrap, data: bootstrap.boardAccess, updatedAt: sessionQuery.dataUpdatedAt } : undefined);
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
    ...(sessionQueryEnabled ? [sessionQuery] : []),
    ...(isAuthenticatedMode && !isBootstrapPending && sessionQuery.data ? [boardAccessQuery] : []),
  ];
  const isServerStarting = healthQuery.data?.status === "starting";
  // A background outage must not unmount editors and discard drafts. Cached
  // access is only retained for transport failures; 401/403 still fail closed.
  const blockingError = activeQueries.find((query) => query.error && !isTemporaryApiError(query.error))?.error;
  // Nothing cached yet and the check is retrying a transient failure, or is
  // paused because the connectivity store has confirmed an outage.
  const isWaitingForConnection = activeQueries.some((query) => query.data === undefined
    && (query.fetchStatus === "paused" || isTemporaryApiError(query.error ?? query.failureReason)));
  const isLoading =
    healthQuery.isLoading ||
    (isAuthenticatedMode && sessionQuery.isLoading) ||
    (isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data && boardAccessQuery.isLoading);
  // An authenticated 200 OK early agent-chat bootstrap proves the browser
  // session is signed in and holds active access to the target company. While
  // `/api/health`, `/api/auth/get-session`, or same-user board access is still
  // in flight on a hard load, open `<Outlet />` immediately so `AgentChat`
  // paints without waiting serially on those queries. Any settled error,
  // outage, sign-out (`null` session), bootstrap-pending, local-operator gate,
  // or revoked board access still fails closed immediately once settled.
  const canOpenFromEarlyAgentChat =
    Boolean(resolvedEarlyAgentChat) &&
    !blockingError &&
    !isWaitingForConnection &&
    !isServerStarting &&
    !healthQuery.data?.localOperatorSignInRequired &&
    !isBootstrapPending &&
    (healthQuery.isLoading ||
      (isAuthenticatedMode && sessionQuery.isLoading) ||
      (isAuthenticatedMode &&
        !isBootstrapPending &&
        sessionQuery.data?.user.id === resolvedEarlyAgentChat?.userId &&
        boardAccessQuery.isLoading));
  const persistedSessionUserId = sessionQuery.data?.user.id ?? null;
  const persistedRouteCompanyId = agentChatRoute && persistedSessionUserId
    ? queryClient
        .getQueryData<{ companies?: Array<{ id?: string; issuePrefix?: string }> }>(
          queryKeys.companies.list(persistedSessionUserId),
        )
        ?.companies?.find(
          (company) => company.issuePrefix?.toUpperCase() === agentChatRoute.companyPrefix.toUpperCase(),
        )?.id ?? null
    : null;
  // On a warm reload of `/:prefix/chats/:agentRef`, a restored user-scoped
  // authenticated session plus matching persisted company allows opening
  // `<Outlet />` immediately while `/api/health`, `/api/auth/get-session`, and
  // board access revalidate in the background. Any 401/403, sign-out (`null`
  // session), user mismatch, or revoked board access still fails closed as
  // soon as the background check settles.
  const canOpenFromPersistedAgentChat =
    Boolean(agentChatRoute && persistedSessionUserId && persistedRouteCompanyId) &&
    !blockingError &&
    !isWaitingForConnection &&
    !isServerStarting &&
    !healthQuery.data?.localOperatorSignInRequired &&
    !isBootstrapPending &&
    (healthQuery.isLoading ||
      (isAuthenticatedMode && !isBootstrapPending && boardAccessQuery.isLoading));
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
            if (query.error || query.data === undefined || (query === healthQuery && isServerStarting)) {
              // Skip the rest of the current backoff step: the user asked now.
              void query.refetch({ cancelRefetch: true });
            }
          }
        }}
      />
    );
  }

  if (canOpenFromEarlyAgentChat || canOpenFromPersistedAgentChat) {
    return <Outlet />;
  }

  if (isLoading) {
    return <PaperclipLoading />;
  }

  if (healthQuery.data?.localOperatorSignInRequired) {
    return <LocalOperatorSignIn />;
  }

  if (isAuthenticatedMode && healthQuery.data?.auth?.externalSignInUrl !== undefined && !sessionQuery.data) {
    return <CloudSignIn auth={healthQuery.data.auth} returnTo={`${location.pathname}${location.search}${location.hash}`} />;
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

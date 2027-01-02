import { useEffect, useRef, useState } from "react";
import { hashKey, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { describeError } from "../api/errors";
import { useAccountIdentity } from "../api/companies-query";
import { dotInvitationsApi, type DotConnection, type DotPairing } from "../api/dotInvitations";
import { agentConnectionLifecycleGuidance, connectionLifecycleBlock } from "@/lib/agent-connection-lifecycle";
import { Button } from "./ui/button";
import { dotConnectionQuery } from "../lib/dot-connection-query";
import { buildDotSetupPrompt, dotChatPrompt, dotExpiredSubscriptionHelp, dotReconnect, dotSubscriptionRenewal, dotSubscriptionRenewalTarget, dotTestExpired, dotVerificationTarget } from "../lib/dot-setup-prompt";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { DotManualPairingGuide } from "./DotManualPairingGuide";
import { DotConnectionPrompt } from "./DotConnectionPrompt";
import { QueryErrorState, useQueryView } from "./QueryView";

function idleChatBinding(connection: DotConnection | undefined, userId: string) {
  const binding = connection?.binding;
  return connection?.enabled && connection.canConfigureConnection && connection.agentLifecycleState === "ready"
    && connection.agentStatus === "idle"
    && binding?.chatOperatorId === userId && binding.connected && binding.status === "ready"
    && binding.subscriptionVerified && !binding.subscriptionExpired && !binding.hasPendingChallenge && !binding.assignment
    && binding.generation != null ? { bindingId: binding.id, generation: binding.generation } : null;
}

type RuntimePairing = DotPairing & { scope: string; resourceUrl: string; operatorId: string };

function matchesPairing(pairing: RuntimePairing, connection: DotConnection | undefined) {
  const binding = connection?.binding;
  const expires = Date.parse(pairing.expiresAt);
  return connection?.enabled && connection.canConfigureConnection && connection.resourceUrl === pairing.resourceUrl
    && binding?.status === "pairing" && !binding.connected && binding.id === pairing.bindingId
    && binding.pairingOperatorId === pairing.operatorId
    && Date.parse(binding.pairingExpiresAt ?? "") === expires && expires > Date.now();
}

/** Pairing codes stay in component memory and expire; never save them in config. */
export function DotRunnerConnection({ companyId, agentId }: {
  companyId?: string; agentId?: string;
}) {
  const client = useQueryClient();
  const identity = useAccountIdentity();
  const [copyBlockedFor, setCopyBlockedFor] = useState<string>();
  const [pairing, setPairing] = useState<RuntimePairing | null>(null);
  const path = `/companies/${companyId}/agents/${agentId}/dot-binding`;
  const options = dotConnectionQuery(companyId, agentId, "runtime", identity.userId);
  const key = options.queryKey;
  const state = useQuery(options);
  const scope = hashKey(key);
  const connection = state.data;
  const resourceUrl = connection?.resourceUrl;
  // Read the connection state through the shared view: cached data stays
  // visible while a transient refetch fails,and a no-data failure shows
  // readable copy with Retry.
  const stateView = useQueryView(state);
  const pair = useMutation({
    mutationFn: async (replaceBindingId?: string) => {
      if (!resourceUrl || !identity.current || !identity.userId) return;
      const result = await dotInvitationsApi.pair(companyId!, agentId!, replaceBindingId);
      setPairing({ ...result, resourceUrl, scope, operatorId: identity.userId });
    },
    onSettled: () => client.invalidateQueries({ queryKey: key }),
    gcTime: 0,
  });
  const test = useMutation({ mutationFn: () => api.post(path + "/event-test", {}),
    onSuccess: () => { void client.invalidateQueries({ queryKey: key }); } });
  const revoke = useMutation({
    mutationFn: ({ path, expectedBindingId }: { path: string; expectedBindingId: string; queryKey: typeof key }) =>
      api.delete(`${path}?${new URLSearchParams({ expectedBindingId })}`),
    onError: (_error, { queryKey }) => client.invalidateQueries({ queryKey }),
    onSuccess: async (_result, { expectedBindingId, queryKey }) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData<typeof state.data>(queryKey, previous => previous?.binding?.id === expectedBindingId ? { ...previous, binding: null } : previous);
      setPairing(current => current?.bindingId === expectedBindingId ? null : current);
      await client.invalidateQueries({ queryKey });
    },
  });
  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => setPairing(null), Math.max(0, Date.parse(pairing.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);
  const mutationError = pair.error ?? test.error ?? revoke.error;
  const b = connection?.binding;
  const blockedLifecycle = connectionLifecycleBlock(connection);
  const revoked = b === null && identity.current && revoke.isSuccess && hashKey(revoke.variables.queryKey) === hashKey(key);
  const updatesPaused = stateView.kind === "stale" || stateView.kind === "error";
  const pending = b?.status === "pairing";
  const userId = identity.current && identity.userId;
  const pendingOwner = pending && userId && b.pairingOperatorId === userId;
  const cannotPair = !userId || !state.data?.enabled || !state.data.canConfigureConnection || !resourceUrl
    || updatesPaused || pair.isPending || revoke.isPending;
  const currentPairing = !cannotPair && pairing?.scope === scope && matchesPairing(pairing, state.data) ? pairing : null;
  const latestPairing = useRef(currentPairing);
  latestPairing.current = currentPairing;
  if (!agentId) return <p className="text-sm text-muted-foreground">Save the agent, then return here to pair your Dot.</p>;
  const validatePairing = async () => {
    if (!currentPairing || !companyId) return false;
    const { data: fresh, isSuccess } = await state.refetch({ cancelRefetch: true });
    if (!isSuccess || latestPairing.current !== currentPairing) return false;
    if (matchesPairing(currentPairing, fresh)) return true;
    setPairing(null);
    return false;
  };
  const verification = userId && state.isFetchedAfterMount && !updatesPaused && !revoke.isPending && !pair.isPending
    ? dotVerificationTarget(state.data, companyId, agentId, userId) : undefined;
  const renewal = userId && state.isFetchedAfterMount && state.isSuccess && !updatesPaused && !revoke.isPending && !pair.isPending
    ? dotSubscriptionRenewalTarget(state.data, companyId, agentId, userId) : undefined;
  const reconnect = verification === "reconnect";
  const chat = userId && !updatesPaused && !revoke.isPending && !pair.isPending && idleChatBinding(state.data, userId);
  return <div className="space-y-3">
    <p className="text-sm text-muted-foreground">Dot manages its model and external tools. Paperclip supplies task coordination, people, assigned skills, and connected app tools. Dot can start a task directly from its conversation. Enable Read task attachments below to send assigned task file contents to OpenAI. Enable workspace files and commands for work in the assigned workspace. Provider usage and cost are unavailable; stopping a Paperclip run revokes access without confirming an external stop.</p>
    {state.data && !state.data.enabled && <p className="text-sm text-muted-foreground">Enable OpenAI Dot in experimental settings.</p>}
    {blockedLifecycle && !updatesPaused && <p role="status" className="text-sm text-muted-foreground">{agentConnectionLifecycleGuidance(blockedLifecycle)}</p>}
    {resourceUrl && !pending && <p className="text-sm break-all">Private plugin MCP URL: <code>{resourceUrl}</code></p>}
    {b && updatesPaused && <p role="status" className="text-sm text-muted-foreground">Connection updates paused. Refresh to check the latest status.</p>}
    {reconnect ? <p role="alert" className="text-sm text-destructive">{dotReconnect}</p>
      : b && !updatesPaused && <p className="text-sm">Connection: {b.subscriptionExpired ? "paired" : b.status}. Event subscription: {b.subscriptionVerified ? "verified" : b.subscriptionExpired ? "expired" : "required"}.</p>}
    {b?.subscriptionExpired && !updatesPaused && !blockedLifecycle && <p role="status" className="text-sm text-muted-foreground">
      Dot cannot start new work. Event subscriptions last up to 24 hours. {renewal ? "Send the renewal prompt to your connected Dot." : dotExpiredSubscriptionHelp}
    </p>}
    {renewal && <DotConnectionPrompt purpose="renew" key={JSON.stringify(renewal)} target={renewal} />}
    {b?.assignment && <p className="text-sm">Assignment: {b.assignment.status === "offered" ? "waiting for Dot to accept" : "accepted by Dot"}.</p>}
    {b?.assignment?.attentionRequired && <p className="text-sm text-destructive" role="alert">Dot has not reported useful activity for 15 minutes. Inspect the Dot before assigning replacement work; Paperclip cannot confirm its external stop.</p>}
    {currentPairing && companyId && <div className="space-y-2">
      <AgentSetupPrompt
        prompt={buildDotSetupPrompt({ companyId, agentId, ...currentPairing })}
        validatePrompt={validatePairing}
        label="Set up with Dot"
        agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }}
        title="Connect your Dot"
        description="Paste into your Dot to connect this agent."
        side="bottom"
      />
      <p className="text-xs text-muted-foreground">Setup prompt expires {new Date(currentPairing.expiresAt).toLocaleTimeString()}.</p>
    </div>}
    {pending && !currentPairing && !cannotPair && <p className="text-sm text-muted-foreground">
      {!pendingOwner ? "Ask the person who started pairing to finish setup."
        : <>{Date.parse(b.pairingExpiresAt ?? "") > Date.now() ? "Use your saved code or choose " : "Choose "}
          <strong>Create a new prompt</strong> to replace the previous code. Keep the same ChatGPT plugin for this agent.</>}
    </p>}
    {dotTestExpired(b) && !updatesPaused && !reconnect && !blockedLifecycle && <p role="status" className="text-sm text-muted-foreground">
      {b?.subscriptionVerified ? "The test event expired. Choose Test event delivery before copying the verification prompt." : dotSubscriptionRenewal}
    </p>}
    {resourceUrl && !blockedLifecycle && b && b.status !== "ready" && !dotTestExpired(b) && !reconnect && (pending || b.connected) && <DotManualPairingGuide
      resourceUrl={resourceUrl} connected={b.connected} verification={verification}
      pairingCode={currentPairing ? { code: currentPairing.pairingCode, validate: validatePairing } : undefined}
    />}
    {chat && userId && companyId && <details key={chat.bindingId} className="text-sm">
      <summary className="cursor-pointer font-medium">Task lookups in chat</summary>
      <p className="my-3 text-muted-foreground">
        If you paired Dot for replies only, paste these instructions into your connected Dot in ChatGPT.
        They cover routine replies and checks you request for task status, assignees and comment counts.
        Dot uses its existing access and may still ask for approval.
      </p>
      <AgentSetupPrompt
        key={chat.generation}
        label="Copy chat instructions"
        title="Task lookups in chat"
        description="Review the instructions before sending them to your connected Dot in ChatGPT."
        prompt={dotChatPrompt({ companyId, agentId, userId, ...chat })}
        promptPending={state.isFetching}
        validatePrompt={async () => {
          // A connection poll may have started before the operator clicked.
          const current = await api.get<DotConnection>(path, { fresh: true, cache: "no-store" }).catch(() => undefined);
          const latest = idleChatBinding(current, userId);
          const same = !!latest && latest.bindingId === chat.bindingId && latest.generation === chat.generation;
          setCopyBlockedFor(same ? undefined : agentId);
          return same;
        }}
        agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }}
      />
    </details>}
    {copyBlockedFor === agentId && <p role="status" className="text-sm text-muted-foreground">
      Chat instructions weren’t copied. Refresh the connection and check that this Dot is still ready and idle.
    </p>}
    <div className="flex flex-wrap items-center gap-2">
      {!b && !blockedLifecycle && <Button type="button" variant="outline" disabled={cannotPair} onClick={() => pair.mutate()}>Pair Dot</Button>}
      {pendingOwner && !currentPairing && !blockedLifecycle && <Button type="button" variant="outline" disabled={cannotPair} onClick={() => pair.mutate(b.id)}>Create a new prompt</Button>}
      {b?.subscriptionVerified && !updatesPaused && !reconnect && !blockedLifecycle && <Button type="button" variant="outline" disabled={test.isPending || b.hasPendingChallenge} onClick={() => test.mutate()}>Test event delivery</Button>}
      <Button type="button" variant="outline" onClick={() => { setCopyBlockedFor(undefined); void state.refetch(); }}>Refresh connection</Button>
      {b && <Button type="button" variant="outline" disabled={revoke.isPending || pair.isPending} onClick={() => revoke.mutate({ path, expectedBindingId: b.id, queryKey: key })}>Revoke connection</Button>}
    </div>
    {revoked && <p role="status" className="text-sm text-muted-foreground">
      Paperclip revoked this connection. Use ChatGPT cleanup below to pause any scheduled tasks for it.
    </p>}
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">ChatGPT cleanup</summary>
      <div className="mt-3 space-y-2 text-muted-foreground">
        <p>Revoking a Dot connection in Paperclip removes its Paperclip access and event subscription. ChatGPT manages its own scheduled tasks, which can stay active even after you disconnect the private plugin.</p>
        <p>In the <a href="https://chatgpt.com/" target="_blank" rel="noreferrer" className="underline">ChatGPT</a> account used for the disconnected pairing, go to <strong>Settings → Notifications → Manage tasks</strong>. Pause its mailbox listener and renewal tasks if present. Check each task’s name and details to identify the disconnected pairing. Leave tasks for other pairings running.</p>
      </div>
    </details>
    {b?.hasPendingChallenge && !b.subscriptionExpired && !reconnect && !blockedLifecycle && <p className="text-sm text-muted-foreground">Waiting for Dot to read and confirm the harmless mailbox challenge.</p>}
    {stateView.kind === "error" && (
      <QueryErrorState
        size="inline"
        error={stateView.error}
        action="load the Dot connection"
        onRetry={stateView.retry}
        retrying={stateView.isFetching}
      />
    )}
    {mutationError && <p role="alert" className="text-sm text-destructive">{describeError(mutationError).body}</p>}
  </div>;
}

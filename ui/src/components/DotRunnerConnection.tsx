import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { describeError } from "../api/errors";
import { dotInvitationsApi, type DotConnection, type DotPairing } from "../api/dotInvitations";
import { Button } from "./ui/button";
import { buildDotSetupPrompt } from "../lib/dot-setup-prompt";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { DotManualPairingGuide } from "./DotManualPairingGuide";
import { QueryErrorState, useQueryView } from "./QueryView";

type Connection = Omit<DotConnection, "binding"> & {
  binding: (NonNullable<DotConnection["binding"]> & { subscriptionExpired?: boolean;
    assignment?: { status: string; attentionRequired: boolean } | null }) | null;
};

/** Pairing codes stay in component memory and expire; never save them in config. */
export function DotRunnerConnection({ companyId, agentId, bindingId, onBinding }: {
  companyId?: string; agentId?: string; bindingId?: string; onBinding: (id: string) => void;
}) {
  const client = useQueryClient();
  const [pairing, setPairing] = useState<DotPairing | null>(null);
  const path = `/companies/${companyId}/agents/${agentId}/dot-binding`;
  const key = ["dot-binding", companyId, agentId];
  const state = useQuery({ queryKey: key, enabled: !!companyId && !!agentId,
    queryFn: () => api.get<Connection>(path),
    refetchInterval: query => query.state.data?.binding?.status === "pairing" ||
      (query.state.data?.binding?.connected && !query.state.data.binding.subscriptionVerified) ||
      query.state.data?.binding?.hasPendingChallenge || query.state.data?.binding?.assignment ? 5000 : false });
  // Read the connection state through the shared view: cached data stays
  // visible while a transient refetch fails,and a no-data failure shows
  // readable copy with Retry.
  const stateView = useQueryView(state);
  const pair = useMutation({
    mutationFn: async (replaceBindingId?: string) => {
      const result = await dotInvitationsApi.pair(companyId!, agentId!, replaceBindingId);
      setPairing(result);
    },
    onSettled: () => client.invalidateQueries({ queryKey: key }),
    gcTime: 0,
  });
  const test = useMutation({ mutationFn: () => api.post(path + "/event-test", {}),
    onSuccess: () => { void client.invalidateQueries({ queryKey: key }); } });
  const revoke = useMutation({ mutationFn: () => api.delete(path),
    onSuccess: async () => {
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<Connection>(key, previous => previous ? { ...previous, binding: null } : previous);
      setPairing(null); onBinding("");
      await client.invalidateQueries({ queryKey: key });
    } });
  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => setPairing(null), Math.max(0, Date.parse(pairing.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);
  const existingBindingId = state.data?.binding?.id;
  useEffect(() => {
    if (existingBindingId && existingBindingId !== bindingId && !revoke.isPending) onBinding(existingBindingId);
  }, [existingBindingId, bindingId, onBinding, revoke.isPending]);
  if (!agentId) return <p className="text-sm text-muted-foreground">Save the agent, then return here to pair your Dot.</p>;
  const mutationError = pair.error ?? test.error ?? revoke.error;
  const b = state.data?.binding;
  const resourceUrl = state.data?.resourceUrl;
  const pending = b?.status === "pairing";
  const setupPrompt = pending && pairing?.bindingId === b.id && resourceUrl && companyId
    ? buildDotSetupPrompt({ companyId, agentId, resourceUrl, ...pairing })
    : "";
  const cannotPair = !state.data?.enabled || !resourceUrl || pair.isPending || revoke.isPending;
  return <div className="space-y-3">
    <p className="text-sm text-muted-foreground">Dot manages its model and external tools. Paperclip supplies task coordination, people, assigned skills, and connected app tools. Dot can start a task directly from its conversation. Enable Read task attachments below to send assigned task file contents to OpenAI. Enable workspace files and commands for work in the assigned workspace. Provider usage and cost are unavailable; stopping a Paperclip run revokes access without confirming an external stop.</p>
    {state.data && !state.data.enabled && <p className="text-sm text-muted-foreground">Enable OpenAI Dot in experimental settings.</p>}
    {resourceUrl && !pending && <p className="text-sm break-all">Private plugin MCP URL: <code>{resourceUrl}</code></p>}
    {b && <p className="text-sm">Connection: {b.status}. Event subscription: {b.subscriptionVerified ? "verified" : b.subscriptionExpired ? "expired" : "required"}.</p>}
    {b?.subscriptionExpired && <p className="text-sm text-muted-foreground">Event subscriptions last up to 24 hours. Ask the Dot to subscribe again to paperclip.dot.mailbox_updated. You do not need to pair it again.</p>}
    {b?.assignment && <p className="text-sm">Assignment: {b.assignment.status === "offered" ? "waiting for Dot to accept" : "accepted by Dot"}.</p>}
    {b?.assignment?.attentionRequired && <p className="text-sm text-destructive" role="alert">Dot has not reported useful activity for 15 minutes. Inspect the Dot before assigning replacement work; Paperclip cannot confirm its external stop.</p>}
    {pairing && resourceUrl && setupPrompt && <div className="space-y-2">
      <AgentSetupPrompt
        prompt={setupPrompt}
        label="Set up with Dot"
        agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }}
        title="Connect your Dot"
        description="Paste into your Dot to connect this agent."
        side="bottom"
      />
      <p className="text-xs text-muted-foreground">Setup prompt expires {new Date(pairing.expiresAt).toLocaleTimeString()}.</p>
    </div>}
    {pending && !setupPrompt && <p className="text-sm text-muted-foreground">Get a fresh code to continue setup. If you already added a plugin for this agent in ChatGPT, keep using it.</p>}
    {resourceUrl && b && b.status !== "ready" && (pending || b.connected) && <DotManualPairingGuide resourceUrl={resourceUrl} connected={b.connected} />}
    <div className="flex flex-wrap items-center gap-2">
      {!b && <Button type="button" variant="outline" disabled={cannotPair} onClick={() => pair.mutate()}>Pair Dot</Button>}
      {pending && !setupPrompt && <Button type="button" variant="outline" disabled={cannotPair} onClick={() => pair.mutate(b.id)}>Create a new prompt</Button>}
      {b?.subscriptionVerified && <Button type="button" variant="outline" disabled={test.isPending || b.hasPendingChallenge} onClick={() => test.mutate()}>Test event delivery</Button>}
      <Button type="button" variant="outline" onClick={() => { void state.refetch(); }}>Refresh connection</Button>
      {b && <Button type="button" variant="outline" disabled={revoke.isPending || pair.isPending} onClick={() => revoke.mutate()}>Revoke connection</Button>}
    </div>
    {b?.hasPendingChallenge && <p className="text-sm text-muted-foreground">Waiting for Dot to read and confirm the harmless mailbox challenge.</p>}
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

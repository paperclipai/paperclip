import { describeError } from "@/api/errors";
import { useEffect, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DotPairing, GrokRoutineState } from "@paperclipai/shared";
import { grokBotApi } from "@/api/grokBot";
import { useAccountIdentity } from "@/api/companies-query";
import { agentConnectionLifecycleGuidance, connectionLifecycleBlock } from "@/lib/agent-connection-lifecycle";
import { buildGrokAccessPrompt, buildGrokRoutinePrompt, GROK_BOT_REFRESH_TOOLS_PROMPT } from "@/lib/grok-bot-setup-prompt";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { CopyText } from "./CopyText";
import { Button, buttonVariants } from "./ui/button";
import { Input } from "./ui/input";
import { queryKeys } from "@/lib/queryKeys";
import { useGrokRoutineVerification } from "@/hooks/useGrokRoutineVerification";

function describeRoutineExchange(exchange: NonNullable<GrokRoutineState["lastExchange"]>) {
  const notice = {
    verify: "connection check",
    mailbox_updated: "mailbox update",
    authority_revoked: "revocation notice",
  }[exchange.kind];
  if (exchange.acknowledgedAt) return `Grok Bot acknowledged the ${notice}.`;
  if (exchange.status === "accepted") return `The routine received the ${notice}. Grok Bot hasn’t acknowledged it.`;
  return `Delivery of the ${notice} is unconfirmed.`;
}

/** Configuration writes update the authoritative binding, never an unsaved agent form. */
export function GrokBotConnection(props: { companyId?: string; agentId?: string }) {
  const account = useAccountIdentity();
  return <GrokRuntimeSettings key={`${props.companyId}:${props.agentId}:${account.userId}`} {...props} account={account} />;
}

function GrokRuntimeSettings({ companyId, agentId, account }: {
  companyId?: string; agentId?: string; account: ReturnType<typeof useAccountIdentity>;
}) {
  const pairingCodeId = useId();
  const cache = useQueryClient();
  const key = ["grok-binding", companyId, agentId, account.userId];
  const state = useQuery({ queryKey: key, enabled: account.current && !!companyId && !!agentId,
    queryFn: ({ signal }) => grokBotApi.connection(companyId!, agentId!, signal), refetchInterval: 5000 });
  const [pairing, setPairing] = useState<DotPairing | null>(null);
  const [replace, setReplace] = useState(false);
  const [botName, setBotName] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookKey, setWebhookKey] = useState("");
  const [inspected, setInspected] = useState(false);
  const connection = state.data;
  const binding = connection?.binding, routine = binding?.routine, exchange = routine?.lastExchange;
  const pairingPending = binding?.status === "pairing" && !binding.connected;
  const canPair = state.isFetchedAfterMount && state.isSuccess && state.data.enabled && state.data.canConfigureConnection && state.data.agentStatus !== "pending_approval";
  const blockedLifecycle = connectionLifecycleBlock(connection);
  const accessEnded = binding && !binding.connected && binding.status !== "pairing";
  const refresh = async () => {
    await cache.invalidateQueries({ queryKey: key });
    if (companyId && agentId) await cache.invalidateQueries({ queryKey: queryKeys.agents.detail(agentId) });
  };
  const verify = useGrokRoutineVerification(companyId, agentId, binding, refresh);
  const pair = useMutation({ mutationFn: async () => { setPairing(await grokBotApi.pair(companyId!, agentId!, binding?.status === "pairing" ? binding.id : undefined)); }, onSuccess: refresh, gcTime: 0 });
  const configure = useMutation({ mutationFn: async () => {
    await grokBotApi.configure(companyId!, agentId!, { bindingId: binding!.id, expectedRevision: routine?.revision ?? 0, botName, webhookUrl, webhookKey });
    setWebhookUrl(""); setWebhookKey(""); setReplace(false); verify.reset();
  }, onSuccess: refresh, gcTime: 0 });
  const retryDelivery = useMutation({ mutationFn: (correlationId: string) => grokBotApi.retry(companyId!, agentId!, correlationId), onSuccess: refresh });
  const disconnect = useMutation({ mutationFn: (bindingId: string) => grokBotApi.disconnect(companyId!, agentId!, bindingId),
    onSuccess: () => { setPairing(null); setReplace(false); setWebhookUrl(""); setWebhookKey(""); verify.reset(); }, onSettled: refresh });
  const recover = useMutation({ mutationFn: () => grokBotApi.recover(companyId!, agentId!), onSuccess: async () => { setInspected(false); verify.reset(); await refresh(); } });
  const stop = useMutation({ mutationFn: (runId: string) => grokBotApi.stop(companyId!, agentId!, runId), onSuccess: refresh });
  useEffect(() => { if (routine?.botName) setBotName(routine.botName); }, [routine?.botName]);
  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => setPairing(null), Math.max(0, Date.parse(pairing.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);
  if (!agentId) return <p className="text-sm text-muted-foreground">Save the Grok Bot agent before connecting it.</p>;
  if (account.failed) return <p role="alert">Refresh to confirm your Paperclip account.</p>;
  if (!account.current) return <p role="status">Checking your account…</p>;
  const busy = pair.isPending || configure.isPending || verify.busy || disconnect.isPending || recover.isPending || stop.isPending || retryDelivery.isPending;
  const error = state.error ?? pair.error ?? configure.error ?? verify.error ?? disconnect.error ?? recover.error ?? stop.error ?? retryDelivery.error;
  const recovering = state.data?.recoveryNeeded || routine?.recoveryNeeded;
  const pending = verify.awaitingVerification || exchange && ["prepared", "sending", "accepted"].includes(exchange.status) && Date.parse(exchange.expiresAt) > Date.now();
  return <section aria-label="Grok Bot connection" className="space-y-4 text-sm">
    <p className="text-muted-foreground">Runs in Grok Bot. The Bot retains its apps and persistent context. Paperclip supplies task coordination and first-party tools. Usage and spending are not reported.</p>
    {state.isPending && <p role="status">Loading connection…</p>}
    {error && <p role="alert" className="text-destructive">{describeError(error).body}</p>}
    {state.data && !state.data.enabled && <p className="text-muted-foreground">Enable Grok Bot on an authenticated public HTTPS instance.</p>}
    {blockedLifecycle && <p role="status" className="text-muted-foreground">{agentConnectionLifecycleGuidance(blockedLifecycle)}</p>}
    {binding?.connected ? <>
      <p>Agent access connected. {!blockedLifecycle && (verify.awaitingVerification ? "Waiting for an authenticated reply to the new check." : routine?.verified && !recovering ? "Routine round trip verified." : "Assignments require a verified routine round trip.")}</p>
      <dl className="space-y-2 text-muted-foreground"><div><dt>Bot</dt><dd>{routine?.botName ?? "Not configured"}</dd></div><div><dt>Last verified exchange</dt><dd>{routine?.verifiedAt ? new Date(routine.verifiedAt).toLocaleString() : "Not yet verified"}</dd></div><div><dt>Last authenticated contact</dt><dd>{routine?.lastContactAt ? new Date(routine.lastContactAt).toLocaleString() : "Not yet observed"}</dd></div></dl>
      {!verify.awaitingVerification && exchange && <p>{describeRoutineExchange(exchange)}</p>}
      {!verify.awaitingVerification && exchange?.status === "rejected" && <div className="space-y-2"><p>The routine rejected this delivery. Check the routine in Grok before retrying.</p><Button variant="outline" disabled={busy || recovering} onClick={() => retryDelivery.mutate(exchange.id)}>Retry rejected delivery</Button></div>}
      {!blockedLifecycle && <>
        {!routine?.configured || replace ? <div className="space-y-3">
          <label className="block space-y-2"><span>Bot name in Grok</span><Input value={botName} onChange={e => setBotName(e.target.value)} maxLength={100} /></label>
          <AgentSetupPrompt prompt={buildGrokRoutinePrompt(binding.id, botName || "your Bot")} label="Copy routine instructions" title="Enable assignments" description="Ask the Bot for a Webhook URL navigation link if clicking its routine does nothing." />
          <label className="block space-y-2"><span>Webhook URL</span><Input type="password" autoComplete="off" value={webhookUrl} onChange={e => setWebhookUrl(e.target.value)} /></label>
          <label className="block space-y-2"><span>Webhook key</span><Input type="password" autoComplete="off" value={webhookKey} onChange={e => setWebhookKey(e.target.value)} /></label>
          <Button disabled={busy || recovering || !botName.trim() || !webhookUrl || !webhookKey} onClick={() => configure.mutate()}>Save routine</Button>
        </div> : <div className="flex flex-wrap gap-2">
          <Button disabled={busy || !!pending || recovering || !!binding.assignment} onClick={verify.verify}>Verify connection</Button>
          <Button variant="outline" disabled={busy || !!pending || recovering || !!binding.assignment} onClick={() => setReplace(true)}>Replace routine credentials</Button>
        </div>}
        <div className="space-y-2">
          <p className="text-muted-foreground">If Grok still shows older Paperclip tools after an upgrade, paste this prompt into the Bot. Refreshing briefly reconnects all installed MCP servers.</p>
          <CopyText text={GROK_BOT_REFRESH_TOOLS_PROMPT} className={buttonVariants({ variant: "outline", size: "sm" })}>Copy tool refresh prompt</CopyText>
        </div>
      </>}
    </> : accessEnded ? <p role="status">Agent access ended. {!blockedLifecycle && "Disconnect the old connection here, then reconnect agent access and verify the routine."}</p> : !blockedLifecycle && <>
      {pairingPending && <p>Replacing the pairing code invalidates the code in any other tab.</p>}
      <Button disabled={busy || !canPair} onClick={() => pair.mutate()}>{pairingPending ? "Replace pairing code" : "Reconnect agent access"}</Button>
      {canPair && pairingPending && pairing && pairing.bindingId === binding.id && state.data?.resourceUrl && <>
        <AgentSetupPrompt prompt={buildGrokAccessPrompt(state.data.resourceUrl, botName || "your Bot")} label="Copy connection instructions" title="Reconnect Grok Bot" description="Complete OAuth in the browser. Keep this code out of Bot chat." />
        <div className="space-y-2">
          <label htmlFor={pairingCodeId}>One-use pairing code</label>
          <div className="flex items-center gap-2">
            <Input id={pairingCodeId} type="password" autoComplete="off" readOnly value={pairing.pairingCode} onFocus={e => e.target.select()} />
            <CopyText key={pairing.bindingId} text={pairing.pairingCode} ariaLabel="Copy pairing code" className={buttonVariants({ variant: "outline", size: "sm" })}>Copy code</CopyText>
          </div>
          <p className="text-xs text-muted-foreground">Copy this code into Paperclip’s authorization page. Keep it out of Bot chat.</p>
        </div>
      </>}
    </>}
    {binding?.assignment && <div className="space-y-2"><p>{accessEnded ? "A Paperclip work session is still open." : binding.assignment.status === "offered" ? "Waiting for Grok Bot to accept this assignment." : "Grok Bot accepted this assignment."}</p><Button variant="outline" disabled={busy} onClick={() => stop.mutate(binding.assignment!.runId)}>Stop Paperclip work</Button><p className="text-xs text-muted-foreground">Revokes this session’s Paperclip authority and stops future dispatch. Remote execution may continue. Open Grok Bot to inspect it.</p></div>}
    {recovering && <div className="space-y-3 rounded-md border border-border p-3">
      <p className="font-medium">Recovery needed</p><p className="text-muted-foreground">Paperclip cannot determine whether Grok is still working. Open Grok Bot, inspect this Bot and stop the old work before clearing the hold. The session must be stopped in Paperclip too.</p>
      <label className="flex items-start gap-2"><input type="checkbox" checked={inspected} onChange={e => setInspected(e.target.checked)} /><span>I inspected Grok and resolved the old work.</span></label>
      <Button variant="outline" disabled={busy || !inspected || !!binding?.assignment} onClick={() => recover.mutate()}>Clear recovery hold</Button>
      <p className="text-xs text-muted-foreground">This records your inspection. It does not confirm remote termination. Verify the routine again before new work.</p>
    </div>}
    {binding && (binding.connected || accessEnded) && <Button variant="outline" disabled={busy} onClick={() => disconnect.mutate(binding.id)}>Disconnect agent access</Button>}
  </section>;
}

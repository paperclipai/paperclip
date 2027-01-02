import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DotPairing, DuetConnection } from "@paperclipai/shared";
import { useAccountIdentity } from "@/api/companies-query";
import { duetInvitationsApi } from "@/api/duetInvitations";
import { describeError } from "@/api/errors";
import { agentConnectionLifecycleGuidance, connectionLifecycleBlock } from "@/lib/agent-connection-lifecycle";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { CLAUDE_CONNECTORS_URL, DUET_PICKUP_DESCRIPTION, DUET_PROMPT_AGENT, DUET_URL, duetPickupPrompt, duetVerificationPrompt } from "@/lib/duet-setup-prompt";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatDateTime } from "@/lib/utils";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { AdapterMark } from "./AdapterMark";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { CopyText } from "./CopyText";
import { Button, buttonVariants } from "./ui/button";
import { DialogDescription, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";

type Invite = { agentName: string; companyName: string; approvalId: string | null; prepareInitialCode: boolean; onClose: () => void };

const openDuet = <a href={DUET_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Claude Duet</a>;
const connectors = <a href={CLAUDE_CONNECTORS_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Claude Connectors</a>;

function isReady(data: DuetConnection) {
  return data.enabled && !!data.resourceUrl && data.canConfigureConnection && data.agentLifecycleState === "ready"
    && data.binding?.connected && data.binding.status === "ready";
}

function pairingView(data: DuetConnection | undefined, userId: string | null, pairing: DotPairing | null) {
  const binding = data?.binding;
  const pending = binding?.status === "pairing" && !binding.connected ? binding : null;
  const acceptsCode = !!userId && (!binding || pending?.pairingOperatorId === userId);
  const canPair = !!data?.enabled && data.canManageBinding && data.canConfigureConnection && !!data.resourceUrl
    && data.agentStatus !== "pending_approval" && acceptsCode;
  const expiresAt = Date.parse(pending?.pairingExpiresAt ?? "");
  const expired = !!pending && expiresAt <= Date.now();
  const localCode = canPair && pairing && pending?.id === pairing.bindingId
    && Date.parse(pairing.expiresAt) === expiresAt ? pairing : null;
  return { pending, acceptsCode, canPair, expiresAt, expired, localCode, currentCode: expired ? null : localCode };
}

export function DuetRunnerConnection({ companyId, agentId }: { companyId?: string; agentId?: string }) {
  if (!agentId || !companyId) return <p>Save this agent before connecting Claude Duet.</p>;
  return <DuetSettings companyId={companyId} agentId={agentId} />;
}

function DuetSettings({ companyId, agentId }: { companyId: string; agentId: string }) {
  const account = useAccountIdentity();
  const checking = account.failed ? <p role="alert">Refresh to confirm your Paperclip account.</p>
    : !account.current && <p role="status">Checking your account…</p>;
  return <DuetConnectionPanel key={`${companyId}:${agentId}:${account.userId}`} companyId={companyId} agentId={agentId}
    userId={account.userId} checking={checking} />;
}

/** The invite and Runtime settings share the same binding and lifecycle checks.
 * While `checking` the account, hide the connection and make no requests, but keep the local code. */
export function DuetConnectionPanel({ companyId, agentId, userId, checking, invite }: {
  companyId: string; agentId: string; userId: string | null; checking: ReactNode; invite?: Invite;
}) {
  const cache = useQueryClient();
  const [pairing, setPairing] = useState<DotPairing | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [codeRequest, setCodeRequest] = useState<{ replaceBindingId?: string } | null>(invite?.prepareInitialCode ? {} : null);
  const key = ["duet-binding", companyId, agentId, userId];
  const state = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => duetInvitationsApi.connection(companyId, agentId, signal),
    enabled: !checking,
    staleTime: 0,
    refetchIntervalInBackground: false,
    refetchInterval: query => {
      const data = query.state.data;
      if (query.state.error || !data?.enabled || isReady(data)) return false;
      if (data.agentStatus === "pending_approval") return invite ? 2500 : false;
      if (!data.canManageBinding || !data.canConfigureConnection || !data.resourceUrl || !data.binding) return false;
      return data.binding.connected || pairingView(data, userId, pairing).currentCode ? 2500 : false;
    },
  });
  const data = !checking && state.isFetchedAfterMount && state.isSuccess ? state.data : undefined;
  const binding = data?.binding;
  const blockedLifecycle = connectionLifecycleBlock(data);
  const ready = !!data && isReady(data);
  const { pending, acceptsCode, canPair, expiresAt, expired, localCode, currentCode } = pairingView(data, userId, pairing);
  const refresh = () => cache.invalidateQueries({ queryKey: key });
  const pair = useMutation({
    mutationFn: async (replaceBindingId?: string) => {
      // Never put the code in a query result, mutation result, persistent draft, or chat.
      const result = await duetInvitationsApi.pair(companyId, agentId, replaceBindingId);
      if (!(Date.parse(result.expiresAt) > Date.now())) {
        throw new Error("The pairing code already expired. Check your clock and create a new code.");
      }
      setPairing(result);
    },
    gcTime: 0,
    onSettled: refresh,
  });
  const revoke = useMutation({
    mutationFn: (bindingId: string) => duetInvitationsApi.revoke(companyId, agentId, bindingId),
    onSuccess: () => {
      setPairing(null);
      setConfirmRevoke(null);
      void cache.invalidateQueries({ queryKey: queryKeys.agents.detail(agentId) });
    },
    onSettled: refresh,
  });
  const busy = pair.isPending || revoke.isPending;
  useEffect(() => {
    if (!codeRequest || !data) return;
    if (!acceptsCode || codeRequest.replaceBindingId !== binding?.id) {
      setCodeRequest(null);
      return;
    }
    if (!canPair || state.fetchStatus !== "idle" || busy || confirmRevoke === binding?.id) return;
    setCodeRequest(null);
    pair.mutate(codeRequest.replaceBindingId);
  }, [codeRequest, data, binding?.id, acceptsCode, canPair, state.fetchStatus, busy, confirmRevoke, pair.mutate]);
  const { refetch } = state;
  useEffect(() => {
    if (!pending || !Number.isFinite(expiresAt) || (!localCode && expiresAt <= Date.now())) return;
    const timer = window.setTimeout(() => {
      if (!localCode) {
        void refetch();
        return;
      }
      setPairing(null);
      setCodeRequest({ replaceBindingId: pending.id });
    }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pending, expiresAt, localCode, refetch]);
  useEffect(() => {
    if (data && !state.isFetching && !busy && !localCode) setPairing(null);
  }, [data, state.isFetching, busy, localCode]);
  const wasWaiting = useRef(!!invite);
  useEffect(() => {
    if (ready && wasWaiting.current) {
      void cache.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
      void cache.invalidateQueries({ queryKey: queryKeys.agents.detail(agentId) });
    }
    if (data) wasWaiting.current = !ready;
  }, [ready, cache, companyId, agentId, data]);

  if (checking) return checking;
  const error = state.error ?? revoke.error ?? (!binding?.connected && pair.error);
  const pendingApproval = data?.agentStatus === "pending_approval";
  const approvalId = pendingApproval && invite?.approvalId;
  const checkStatus = <Button type="button" variant="outline" disabled={state.isFetching || busy} onClick={() => void refetch()}>Check status</Button>;
  const runtimeCheck = !invite && pending && !error && checkStatus;
  const recovery = invite
    ? <>Open this agent’s <Link className="underline underline-offset-2" to={agentDetailHref(agentId, "runtime")} onClick={invite.onClose}>Runtime settings</Link> to revoke access and reconnect.</>
    : <>Revoke access below, then reconnect.</>;
  const body = <section aria-label="Claude Duet connection" className="space-y-4 text-sm leading-relaxed">
    {error && <div role="alert" className="space-y-2 text-destructive">
      <p>{describeError(error, { action: "update this connection" }).body}</p>
      <Button type="button" variant="outline" disabled={busy} onClick={() => {
        pair.reset(); revoke.reset(); void state.refetch();
      }}>Refresh connection</Button>
    </div>}
    {!data ? !state.error && <p role="status">Checking connection…</p>
      : !data.enabled ? <p role="status">Claude Duet is disabled. Ask an administrator to enable Claude Duet in experimental settings.</p>
      : pendingApproval ? <p role="status">Waiting for an administrator to approve this hire. Setup will continue after approval.</p>
      : blockedLifecycle ? <>
        <p role="status">{agentConnectionLifecycleGuidance(blockedLifecycle)}</p>
        {!invite && checkStatus}
      </>
      : !data.resourceUrl ? <p role="alert">Ask your administrator to configure a public HTTPS address on port 443, then refresh this page.</p>
      : ready ? <>
        <p role="status" className="font-medium">Connector verified</p>
        <p>Ask questions and update tasks in {openDuet}. Messages and assignments wait until you ask Duet to check Paperclip. Automatic pickup is unavailable.</p>
        <AgentSetupPrompt agent={DUET_PROMPT_AGENT} prompt={duetPickupPrompt(agentId)} label="Copy pickup prompt"
          title="Collect Paperclip work" description={DUET_PICKUP_DESCRIPTION} />
      </> : !data.canManageBinding ? <p role="status">Ask someone with permission to configure this agent to finish connecting Claude Duet.</p>
      : binding?.connected && binding.status === "ready" ? <>
        <p role="status">Connector verified. Paperclip is finishing agent setup…</p>
        <AgentSetupPrompt agent={DUET_PROMPT_AGENT} prompt={duetVerificationPrompt(companyId, agentId)} label="Copy recheck prompt"
          title="Recheck the connection" description="If setup stalls after access is restored, send this prompt in Duet." />
      </>
      : binding?.connected ? <>
        <p role="status" className="font-medium">Access approved. Verify the connector in {openDuet}.</p>
        <p>Send this prompt in Duet. It checks the connection without starting a task.</p>
        <AgentSetupPrompt agent={DUET_PROMPT_AGENT} prompt={duetVerificationPrompt(companyId, agentId)} label="Copy verification prompt"
          title="Verify Claude Duet" description="Paste this into Claude Duet to check the connected agent." />
        <p className="text-xs text-muted-foreground">Missing tools? Check that this connector is enabled in {connectors}, then send the prompt again.</p>
        <p className="text-xs text-muted-foreground">If authorization failed or the account or agent is wrong, stop here. {recovery}</p>
      </> : pending && !acceptsCode ? <>
        <p role="status">{expired ? "This code expired. Ask the person who started setup to create a new code."
          : "Ask the person who started setup to finish connecting Claude Duet. Only they can create a new code."}</p>
        {runtimeCheck}
      </>
      : currentCode ? <DuetPairingFields pairing={currentCode} url={data.resourceUrl} />
      : canPair && (busy || codeRequest) ? <p role="status">Preparing a one-use code…</p>
      : canPair ? <>
        <p>{expired ? "This code expired. Create a new code to continue setup."
          : binding ? "If you started setup in another tab, continue there. Creating a new code invalidates any previous code." : "Claude Duet is disconnected."}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={busy || state.fetchStatus !== "idle"}
            onClick={() => pair.mutate(binding?.id)}>{binding ? "Create new code" : "Reconnect Claude Duet"}</Button>
          {runtimeCheck}
        </div>
      </> : <p role="status">Access ended. {recovery}</p>}
    {!invite && <>
      <p className="text-xs text-muted-foreground">Claude hosts Duet and doesn’t report usage or costs. Stopping a run or revoking access in Paperclip cannot confirm that work stopped in Claude. Check {openDuet} for active work and approvals.</p>
      {data?.canManageBinding && binding && (confirmRevoke === binding.id ? <div className="space-y-2">
        <p>{pending ? "Revoke this agent’s access and invalidate the pending code?" : "Revoke this agent’s access across your Claude account?"} {!blockedLifecycle && <>To reconnect, sign in again through {connectors}.</>}</p>
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirmRevoke(null)}>Cancel</Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => revoke.mutate(binding.id)}>Confirm revoke</Button>
        </div>
      </div> : <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmRevoke(binding.id)}>Revoke access</Button>)}
    </>}
  </section>;
  if (!invite) return body;
  return <>
    <div className="min-h-0 space-y-5 overflow-y-auto px-6 pb-6 pt-8 sm:px-8">
      <div className="space-y-3 pr-5">
        <AdapterMark type="claude_duet" className="size-10" />
        <DialogTitle className="text-xl font-semibold tracking-tight">{ready ? "Claude Duet is connected" : "Connect Claude Duet"}</DialogTitle>
        <DialogDescription>{invite.agentName} in {invite.companyName} · Shared across your Claude account</DialogDescription>
      </div>
      {body}
    </div>
    <div className="flex items-center justify-between gap-3 border-t px-6 py-4 sm:px-8">
      {!ready && <Button variant="ghost" onClick={invite.onClose}>Save &amp; exit</Button>}
      {ready ? <Button className="ml-auto" onClick={invite.onClose}>Done</Button>
        : approvalId ? <Button asChild><Link to={`/approvals/${approvalId}`} onClick={invite.onClose}>Review approval</Link></Button>
        : checkStatus}
    </div>
  </>;
}

function DuetPairingFields({ pairing, url }: { pairing: DotPairing; url: string }) {
  const id = useId();
  return <>
    <div className="space-y-2">
      <p>1. Open {connectors}. If another agent uses this URL, leave it connected and use a separate Claude account. Otherwise, add a custom connector or select your organization’s existing listing. Use OAuth with Claude’s OAuth client. Don’t add shared credentials.</p>
      <div className="flex items-center gap-2">
        <Input aria-label="Server URL" className="min-w-0 font-mono" value={url} readOnly onFocus={event => event.target.select()} />
        <CopyText text={url} ariaLabel="Copy server URL" className={buttonVariants({ variant: "outline", size: "sm" })}>Copy URL</CopyText>
      </div>
    </div>
    <div className="space-y-2">
      <p>2. Choose Connect in Claude. Paste the code only on the Paperclip consent page. Check the company, agent and permissions before approving. Keep it out of chat.</p>
      <label htmlFor={id} className="text-xs text-muted-foreground">One-use pairing code · Expires {formatDateTime(pairing.expiresAt, { includeYear: false })}</label>
      <div className={`flex items-center gap-2 ${ANALYTICS_NO_CAPTURE_CLASS}`}>
        <Input id={id} type="password" readOnly autoComplete="off" value={pairing.pairingCode} onFocus={event => event.target.select()} />
        <CopyText key={pairing.bindingId} text={pairing.pairingCode} ariaLabel="Copy pairing code" className={buttonVariants({ variant: "outline", size: "sm" })}>Copy code</CopyText>
      </div>
    </div>
    <p role="status" className="text-muted-foreground">Waiting for authorization. Next you’ll verify the connector in Duet.</p>
  </>;
}

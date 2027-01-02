import { connectionLifecycleBlock } from "@/lib/agent-connection-lifecycle";
import { describeError } from "@/api/errors";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreateGrokInvitation, DotPairing, GrokConnection, GrokInvitation } from "@paperclipai/shared";
import { useAccountIdentity } from "@/api/companies-query";
import { grokBotApi } from "@/api/grokBot";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "@/lib/queryKeys";
import { useGrokRoutineVerification } from "@/hooks/useGrokRoutineVerification";
import { Button } from "../ui/button";
import { DialogDescription, DialogTitle } from "../ui/dialog";
import { GrokBotSetupContent, type GrokSetupStep } from "./GrokBotSetupContent";

interface Props {
  companyId: string; companyName: string; onBack: () => void; onClose: () => void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export function GrokBotSetup(props: Props) {
  const account = useAccountIdentity();
  return <GrokInvitationForm key={`${props.companyId}:${account.userId}`} {...props} account={account} />;
}

function canPair(connection?: GrokConnection) {
  return connection?.enabled && connection.canConfigureConnection && connection.agentStatus !== "pending_approval"
    && (!connection.binding || connection.binding.status === "pairing" && !connection.binding.connected);
}

function GrokInvitationForm({ companyId, companyName, account, onBack, onClose }: Props & { account: ReturnType<typeof useAccountIdentity> }) {
  const cache = useQueryClient();
  const [invitation, setInvitation] = useState<GrokInvitation | null>(null);
  const [details, setDetails] = useState<CreateGrokInvitation>({ name: "", botName: "", role: "general", reportsTo: null });
  const [step, setStep] = useState<GrokSetupStep>(0);
  const [pairing, setPairing] = useState<DotPairing | null>(null);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookKey, setWebhookKey] = useState("");
  const [editingCredentials, setEditingCredentials] = useState(false);
  const attemptedPairing = useRef(false);
  const restored = useRef(false);
  const resume = useQuery({ queryKey: ["grok-invitation", companyId, account.userId],
    queryFn: ({ signal }) => grokBotApi.resume(companyId, signal), enabled: account.current && !invitation, staleTime: 0 });
  const managers = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId), enabled: account.current });
  useEffect(() => {
    if (!account.current || !resume.isFetchedAfterMount || !resume.isSuccess || restored.current) return;
    restored.current = true;
    if (resume.data) {
      setInvitation(resume.data);
      setDetails({ name: resume.data.agent.name, botName: resume.data.agent.botName, role: resume.data.agent.role, reportsTo: resume.data.agent.reportsTo });
      const binding = resume.data.binding;
      setStep(binding?.connected ? binding.routine?.configured ? 3 : 2 : 1);
    }
  }, [account.current, resume.isFetchedAfterMount, resume.isSuccess, resume.data]);
  const key = ["grok-binding", companyId, invitation?.agent.id, account.userId];
  const connection = useQuery({ queryKey: key,
    queryFn: ({ signal }) => grokBotApi.connection(companyId, invitation!.agent.id, signal),
    enabled: account.current && !!invitation, staleTime: 0, refetchInterval: 2500 });
  const create = useMutation({ mutationFn: async () => {
    const value = await grokBotApi.create(companyId, details); setInvitation(value);
    await cache.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) }); return value;
  }, onSuccess: () => setStep(1) });
  const pair = useMutation({ mutationFn: async (replaceBindingId?: string) => {
    const issued = await grokBotApi.pair(companyId, invitation!.agent.id, replaceBindingId);
    const remaining = Date.parse(issued.expiresAt) - Date.now();
    if (!(remaining > 0 && remaining <= MAX_TIMEOUT_MS)) return { invalidExpiryFor: issued.bindingId };
    setPairing(issued);
    return null;
  }, gcTime: 0, onSettled: () => cache.invalidateQueries({ queryKey: key }) });
  const confirmed = account.current && connection.isFetchedAfterMount ? connection.data : undefined;
  const binding = confirmed?.binding;
  const lifecycleBlocked = !!connectionLifecycleBlock(confirmed);
  const verify = useGrokRoutineVerification(companyId, invitation?.agent.id, binding, connection.refetch);
  const accessEnded = binding != null && !binding.connected && binding.status !== "pairing";
  const allowed = connection.isSuccess && canPair(confirmed);
  const pendingId = allowed ? binding?.id : undefined;
  const localCode = pairing && pairing.bindingId === pendingId ? pairing : null;
  useEffect(() => {
    if (!invitation || !allowed || connection.isFetching || binding || attemptedPairing.current || pair.isPending) return;
    attemptedPairing.current = true;
    pair.mutate(undefined);
  }, [invitation, allowed, connection.isFetching, binding, pair.isPending, pair.mutate]);
  useEffect(() => {
    if (pairing && !localCode && confirmed && connection.isSuccess && !connection.isFetching && !pair.isPending) setPairing(null);
  }, [pairing, localCode, confirmed, connection.isSuccess, connection.isFetching, pair.isPending]);
  useEffect(() => {
    if (!localCode || pair.isPending) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const current = await connection.refetch();
      if (cancelled) return;
      setPairing(null);
      if (current.isSuccess && canPair(current.data) && current.data.binding?.id === localCode.bindingId) {
        pair.mutate(localCode.bindingId);
      }
    }, Math.min(MAX_TIMEOUT_MS, Math.max(0, Date.parse(localCode.expiresAt) - Date.now())));
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [localCode, pair.isPending, connection.refetch, pair.mutate]);
  const configure = useMutation({ mutationFn: async () => {
    await grokBotApi.configure(companyId, invitation!.agent.id, { bindingId: binding!.id, expectedRevision: binding?.routine?.revision ?? 0, botName: details.botName, webhookUrl, webhookKey });
    setWebhookUrl(""); setWebhookKey(""); setEditingCredentials(false); verify.reset(); await connection.refetch(); setStep(3);
  }, gcTime: 0 });
  const routine = binding?.routine;
  const ready = binding?.connected && routine?.verified && !verify.awaitingVerification && !routine.recoveryNeeded && confirmed?.agentLifecycleState === "ready" && confirmed.canConfigureConnection;
  const busy = create.isPending || pair.isPending || configure.isPending || verify.busy;
  const pairError = allowed && pair.variables === binding?.id ? pair.error : null;
  const error = resume.error ?? connection.error ?? create.error ?? pairError ?? configure.error ?? verify.error;
  const next = () => {
    if (lifecycleBlocked) return;
    if (step === 0) { if (invitation) setStep(1); else create.mutate(); }
    else if (step === 1) setStep(2);
    else if (step === 2) { if (routine?.configured && !editingCredentials && !webhookUrl && !webhookKey) setStep(3); else configure.mutate(); }
    else if (ready) onClose();
    else verify.verify();
  };
  if (!account.current) return <div className="space-y-3 p-6">
    <DialogTitle>Connect your Grok Bot</DialogTitle>
    <DialogDescription>{account.failed ? "Couldn’t confirm your Paperclip account." : "Checking your account…"}</DialogDescription>
    {account.failed && <Button onClick={() => void cache.invalidateQueries({ queryKey: queryKeys.auth.session })}>Try again</Button>}
  </div>;
  return <GrokBotSetupContent step={step} companyName={companyName} details={details} created={!!invitation} accessEnded={accessEnded}
    awaitingVerification={verify.awaitingVerification}
    managers={(managers.data ?? []).filter(agent => agent.status !== "terminated" && agent.id !== invitation?.agent.id)}
    loading={!invitation && !resume.isFetchedAfterMount} busy={busy} error={error ? describeError(error).body : undefined} connection={confirmed}
    pairing={localCode && Date.parse(localCode.expiresAt) > Date.now() ? localCode : null}
    invalidPairingExpiry={!!pendingId && pair.data?.invalidExpiryFor === pendingId}
    onReplacePairing={pendingId && !pairing && !pair.isPending ? () => pair.mutate(pendingId) : undefined}
    approvalHref={invitation?.approvalId && (confirmed?.agentStatus ?? invitation.agent.status) === "pending_approval" ? `/approvals/${invitation.approvalId}` : undefined}
    webhookUrl={webhookUrl} webhookKey={webhookKey} editingCredentials={editingCredentials} onEditCredentials={() => setEditingCredentials(true)} onDetails={setDetails} onCredentials={(url, key) => { setWebhookUrl(url); setWebhookKey(key); }}
    onBack={() => step === 0 ? onBack() : setStep((step - 1) as GrokSetupStep)}
    onExit={() => { if (!invitation && details.name.trim() && details.botName.trim()) create.mutate(undefined, { onSuccess: onClose }); else if (confirmed?.canConfigureConnection && !accessEnded && step === 2 && webhookUrl && webhookKey) configure.mutate(undefined, { onSuccess: onClose }); else onClose(); }}
    onNext={next} onRetry={() => { if (lifecycleBlocked || connection.error) void connection.refetch(); else if (resume.error) void resume.refetch(); else if (pairError) pair.mutate(pair.variables); else next(); }} />;
}

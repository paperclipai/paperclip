import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { hidesExperimentalSetting, type MuseInvitation } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { museInvitationsApi } from "@/api/museInvitations";
import { experimentalSettingsQueryOptions, useAccountIdentity } from "@/api/companies-query";
import { useHarnessPolicy } from "@/hooks/useHarnessPolicy";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { museStopProblem, useMuseConnection, useMuseConnectionState } from "@/hooks/useMuseConnection";
import { clearMuseInvitationDraft, readMuseInvitationDraft, saveMuseInvitationDraft, type MuseInvitationDraft } from "@/lib/muse-invitation-draft";
import { accessApi } from "@/api/access";
import { dotInvitationsApi, type DotInvitation, type DotPairing } from "@/api/dotInvitations";
import { describeError } from "@/api/errors";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { buildAgentOnboardingPrompt } from "@/lib/agent-onboarding-prompt";
import { dotConnectionQuery } from "@/lib/dot-connection-query";
import { buildDotSetupPrompt, dotSubscriptionRenewalTarget, dotTestExpired, dotVerificationTarget } from "@/lib/dot-setup-prompt";
import { GrokBotSetup } from "./GrokBotSetup";
import { DuetSetup } from "./DuetSetup";
import { MuseFreshSetup } from "./MuseFreshSetup";
import { MuseRepairDialog } from "../MuseRepairDialog";
import { AnimatedDialogContent } from "../AnimatedDialogContent";
import { useQueryView } from "../QueryView";
import { Dialog } from "../ui/dialog";
import { ExternalAgentInviteContent, type DotConnectionState, type ExternalAgentPreset } from "./ExternalAgentInviteContent";

type DotInvitationReceipt = Pick<DotInvitation, "approvalId"> & {
  agent: Pick<DotInvitation["agent"], "id" | "status">;
};

function readDotInvitationAgent(key: string | null) {
  try { return key ? sessionStorage.getItem(key) : null; } catch { return null; }
}

function storeDotInvitationAgent(key: string | null, id: string | null) {
  if (!key) return;
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch { return; }
}

/** Pairing secrets live only in this mounted dialog. Reloads resume the agent, never duplicate it. */
export function ExternalAgentInviteDialog({ companyId, onClose, onBack, initialPreset = null, initialMuseName = "", initialDuetName = "" }: {
  companyId: string;
  initialPreset?: ExternalAgentPreset | null;
  initialMuseName?: string;
  initialDuetName?: string;
  onClose: () => void;
  onBack: () => void;
}) {
  const cache = useQueryClient();
  const { selectedCompany } = useCompany();
  const [preset, setPreset] = useState<ExternalAgentPreset | null>(initialPreset);
  const identity = useAccountIdentity();
  const [lastConfirmedDotUser, setLastConfirmedDotUser] = useState(identity.current ? identity.userId : null);
  const dotUserId = identity.current ? identity.userId : lastConfirmedDotUser;
  if (identity.current && lastConfirmedDotUser !== dotUserId) setLastConfirmedDotUser(dotUserId);
  const dotIdentityReady = identity.current && !!dotUserId;
  const dotScope = JSON.stringify([companyId, dotUserId]);
  const dotStorageKey = dotUserId ? `paperclip:dot-invitation:${dotScope}` : null;
  const manualSetupKey = dotStorageKey ? `${dotStorageKey}:manual-binding` : null;
  const [manualBindingId, setManualBindingId] = useState(() => readDotInvitationAgent(manualSetupKey));
  const currentDotScope = useRef(dotScope);
  const currentDotIdentityReady = useRef(dotIdentityReady);
  const dotAttempt = useRef(0);
  currentDotScope.current = dotScope;
  currentDotIdentityReady.current = dotIdentityReady;
  const [dotInvitation, setDotInvitation] = useState<{ scope: string; receipt: DotInvitationReceipt; restored: boolean } | null>(null);
  const invitation = dotInvitation?.scope === dotScope ? dotInvitation.receipt : null;
  const [pairing, setPairing] = useState<DotPairing | null>(null);
  const [expiredPairingBindingId, setExpiredPairingBindingId] = useState<string | null>(null);
  const [invalidExpiryBindingId, setInvalidExpiryBindingId] = useState<string | null>(null);
  const [genericPrompt, setGenericPrompt] = useState("");
  const attemptedAutomaticPairing = useRef(false);
  const [previousDotScope, setPreviousDotScope] = useState(dotScope);
  if (previousDotScope !== dotScope) {
    setPreviousDotScope(dotScope);
    if (preset === "dot") setPreset(null);
    setDotInvitation(null);
    setManualBindingId(readDotInvitationAgent(manualSetupKey));
    setPairing(null);
    setExpiredPairingBindingId(null);
    setInvalidExpiryBindingId(null);
    attemptedAutomaticPairing.current = false;
  }
  useEffect(() => () => { dotAttempt.current += 1; }, [dotScope]);
  const { hidden: hiddenSettings } = useHiddenSettings();
  const experimental = useQuery(experimentalSettingsQueryOptions);
  const harnessPolicy = useHarnessPolicy();
  const duetEnabled = experimental.isSuccess && experimental.data.enableClaudeDuet === true
    && experimental.data.enableNativeRunner === true && harnessPolicy.isCloudRunnerProviderAllowed("claude_duet");
  const [duetName, setDuetName] = useState(initialDuetName);
  const dotHidden = hidesExperimentalSetting(hiddenSettings, "enableOpenAiDot");
  const grokManaged = hidesExperimentalSetting(hiddenSettings, "enableGrokBot") || experimental.data?.managedKeys?.enableGrokBot?.managed;
  const museHidden = !experimental.data?.enableMuse && hidesExperimentalSetting(hiddenSettings, "enableMuse");
  const dotDisabledReason = experimental.isPending ? "Loading available agents…"
    : experimental.error ? "Unable to load experimental settings. Try again after refreshing."
    : !experimental.data?.enableOpenAiDot
      ? dotHidden
        ? "OpenAI Dot is managed by your hosting operator. Contact support to request access."
        : "Enable OpenAI Dot in experimental settings."
      : identity.failed ? "Refresh to confirm your Paperclip account."
      : !identity.current ? "Checking your Paperclip account…"
      : !identity.userId ? "Sign in as an operator to connect Dot."
      : undefined;
  const grokDisabledReason = experimental.isPending ? "Loading available agents…"
    : experimental.error ? "Unable to load Grok Bot settings. Try again after refreshing."
    : !experimental.data?.enableGrokBot
      ? grokManaged
        ? "Grok Bot is managed by your hosting operator. Contact support to request access."
        : "Enable Grok Bot in Settings → General."
      : undefined;
  const museDisabledReason = museHidden
    ? "Muse is managed by your hosting operator. Contact support to request access."
    : "Enable Muse in experimental settings to connect your personal Muse.";
  const options = dotConnectionQuery(companyId, preset === "dot" ? invitation?.agent.id : undefined, "invitation", dotUserId);
  const key = options.queryKey;
  const state = useQuery(options);
  const dotConnectionView = useQueryView(state);
  const generate = useMutation({
    mutationFn: async (kind: ExternalAgentPreset) => {
      if (kind === "dot") {
        if (!dotIdentityReady || !dotStorageKey) return;
        const attempt = dotAttempt.current;
        const isCurrentDotAttempt = () => currentDotScope.current === dotScope && dotAttempt.current === attempt;
        const storedAgentId = readDotInvitationAgent(dotStorageKey);
        if (storedAgentId) {
          const current = await dotInvitationsApi.connection(companyId, storedAgentId, undefined, true).catch(error => {
            if (error instanceof ApiError && error.status === 404) return null;
            throw error;
          });
          if (!isCurrentDotAttempt()) return;
          if (current && !["terminated", "rejected"].includes(current.agentLifecycleState ?? current.agentStatus)) {
            const pending = current.agentStatus === "pending_approval" ? await dotInvitationsApi.resume(companyId) : null;
            if (!isCurrentDotAttempt()) return;
            setDotInvitation({ scope: dotScope, restored: true, receipt: {
              agent: { id: storedAgentId, status: current.agentStatus },
              approvalId: pending?.agent.id === storedAgentId ? pending.approvalId : null,
            } });
            return;
          }
        }
        if (!currentDotIdentityReady.current) { setPreset(null); return; }
        const receipt = await dotInvitationsApi.create(companyId);
        if (!isCurrentDotAttempt()) return;
        storeDotInvitationAgent(dotStorageKey, receipt.agent.id);
        setDotInvitation({ scope: dotScope, restored: false, receipt });
        await cache.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
        return;
      }
      const invite = await accessApi.createCompanyInvite(companyId, { allowedJoinTypes: "agent", humanRole: null, agentMessage: null });
      void cache.invalidateQueries({ queryKey: queryKeys.access.invites(companyId, "all", 5) });
      const path = invite.onboardingTextUrl ?? invite.onboardingTextPath ?? `/api/invites/${invite.token}/onboarding.txt`;
      const manifest = await accessApi.getInviteOnboarding(invite.token).catch(() => null);
      setGenericPrompt(buildAgentOnboardingPrompt({ onboardingTextUrl: new URL(path, window.location.origin).href,
        connectionCandidates: manifest?.onboarding.connectivity?.connectionCandidates ?? null,
        testResolutionUrl: manifest?.onboarding.connectivity?.testResolutionEndpoint?.url ?? null }));
    },
    gcTime: 0,
  });
  const pair = useMutation({
    mutationFn: async (replaceBindingId?: string) => {
      const attempt = dotAttempt.current;
      const result = await dotInvitationsApi.pair(companyId, invitation!.agent.id, replaceBindingId);
      if (currentDotScope.current !== dotScope || dotAttempt.current !== attempt) return;
      const expiresAt = Date.parse(result.expiresAt);
      const usable = Number.isFinite(expiresAt) && expiresAt > Date.now();
      setPairing(usable ? result : null);
      setInvalidExpiryBindingId(usable ? null : result.bindingId);
      setExpiredPairingBindingId(null);
      // Do not retain a one-use code in React Query's mutation cache.
    },
    onSuccess: () => cache.invalidateQueries({ queryKey: key }),
    onError: () => { void state.refetch(); },
    gcTime: 0,
  });
  const test = useMutation({ mutationFn: () => dotInvitationsApi.retry(companyId, invitation!.agent.id, state.data!.binding!.id),
    onSuccess: () => { void cache.invalidateQueries({ queryKey: key }); } });
  const refreshApproval = useMutation({
    mutationFn: async () => {
      if (!invitation) return;
      const attempt = dotAttempt.current;
      const [pending] = await Promise.all([dotInvitationsApi.resume(companyId), state.refetch()]);
      if (currentDotScope.current !== dotScope || dotAttempt.current !== attempt || pending?.agent.id !== invitation.agent.id) return;
      setDotInvitation(current => current ? { ...current, receipt: pending } : null);
    },
    gcTime: 0,
  });
  const binding = state.data?.binding;
  const pendingBinding = binding?.status === "pairing" ? binding : null;
  const otherPairing = !!pendingBinding && dotIdentityReady && pendingBinding.pairingOperatorId !== dotUserId;
  const hasCurrentPrompt = !otherPairing && !!pairing && pairing.bindingId === pendingBinding?.id
    && Date.parse(pendingBinding.pairingExpiresAt ?? "") === Date.parse(pairing.expiresAt);
  const canPreparePairing = preset === "dot" && dotIdentityReady && state.data?.enabled && !!state.data.resourceUrl
    && state.data.canConfigureConnection
    && (binding === null || (!!pendingBinding && !otherPairing));
  const pairError = canPreparePairing && pair.variables === binding?.id ? pair.error : null;
  const preparePairing = canPreparePairing && !pairing && !invalidExpiryBindingId && !state.error && !pair.error
    && !attemptedAutomaticPairing.current
    && (expiredPairingBindingId ? pendingBinding?.id === expiredPairingBindingId : binding === null && !dotInvitation?.restored);
  useEffect(() => {
    // Revalidate cached connection state before rotating an unfinished capability.
    // Attempt once per opening/expiry, so failed requests and other tabs cannot cause a renewal loop.
    if (preparePairing && state.isFetchedAfterMount && !state.isFetching && !pair.isPending) {
      attemptedAutomaticPairing.current = true;
      pair.mutate(binding?.id);
    }
  }, [preparePairing, state.isFetchedAfterMount, state.isFetching, pair.isPending, pair.mutate, binding?.id]);
  useEffect(() => {
    if (pairing && !hasCurrentPrompt && !pair.isPending && state.isSuccess && state.isFetchedAfterMount) {
      setPairing(null);
    }
  }, [pairing, hasCurrentPrompt, pair.isPending, state.isSuccess, state.isFetchedAfterMount]);
  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => {
      attemptedAutomaticPairing.current = false;
      setExpiredPairingBindingId(pairing.bindingId);
      setPairing(null);
    }, Math.max(0, Date.parse(pairing.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);
  const canCopyConnectionPrompt = dotIdentityReady && state.isSuccess && state.isFetchedAfterMount
    && dotConnectionView.kind === "ready" && !pair.isPending;
  const verification = canCopyConnectionPrompt
    ? dotVerificationTarget(state.data, companyId, invitation?.agent.id, dotUserId ?? undefined) : undefined;
  const renewal = canCopyConnectionPrompt
    ? dotSubscriptionRenewalTarget(state.data, companyId, invitation?.agent.id, dotUserId ?? undefined) : undefined;
  const connectionUnavailable = state.data?.enabled === false || verification === "reconnect"
    || (binding?.connected === false && (binding.status === "ready" || binding.status === "connected"));
  const checksReady = binding?.connected && binding.status === "ready" && binding.subscriptionVerified;
  const agentReady = state.data?.agentLifecycleState === "ready" && state.data.canConfigureConnection;
  const finishingSetup = ["preparing", "verifying"].includes(state.data?.agentLifecycleState ?? "")
    && state.data?.canConfigureConnection;
  const promptUnavailable = canPreparePairing && state.isFetchedAfterMount
    && !preparePairing && !pair.isPending && !pairError && !hasCurrentPrompt;
  const invalidPromptExpiry = invalidExpiryBindingId !== null
    && (binding === null || pendingBinding?.id === invalidExpiryBindingId);
  const connection: DotConnectionState = {
    phase: checksReady ? agentReady ? "ready" : finishingSetup ? "finishing" : "ready"
      : binding?.subscriptionExpired ? "connected"
      : binding?.hasPendingChallenge ? "testing" : binding?.subscriptionVerified ? "subscribed" : binding?.connected ? "connected" : "waiting",
    problem: state.error ? "offline"
      : connectionUnavailable ? "connection_unavailable"
      : binding?.subscriptionExpired ? "subscription_expired"
      : checksReady && !agentReady && !finishingSetup ? "agent_unavailable"
      : promptUnavailable ? invalidPromptExpiry ? "prompt_expiry_invalid" : pendingBinding ? "prompt_unavailable" : "prompt_missing"
      : dotTestExpired(binding) ? "event_timeout" : undefined,
  };
  const pendingApproval = (state.data?.agentStatus ?? invitation?.agent.status) === "pending_approval";
  const blockedLifecycle = state.data?.canConfigureConnection === false ? state.data.agentLifecycleState : undefined;
  const prompt = preset === "dot" ? !blockedLifecycle && hasCurrentPrompt && state.data?.resourceUrl && invitation
    ? buildDotSetupPrompt({ companyId, agentId: invitation.agent.id, resourceUrl: state.data.resourceUrl, ...pairing }) : "" : genericPrompt;
  const error = (generate.variables === preset ? generate.error : null) ?? (preset === "dot" ? pairError ?? refreshApproval.error ?? test.error : null);
  const busy = generate.isPending || pair.isPending || refreshApproval.isPending || test.isPending || preparePairing
    || (preset === "dot" && !!invitation && (state.isPending || (!state.isFetchedAfterMount && state.isFetching)));
  const validateDotPrompt = async (manual = false) => {
    if (!dotIdentityReady || !pairing || !hasCurrentPrompt) return false;
    const attempt = dotAttempt.current;
    const expiresAt = Date.parse(pairing.expiresAt);
    const { data, isSuccess } = await state.refetch({ cancelRefetch: true });
    const current = currentDotIdentityReady.current && currentDotScope.current === dotScope && dotAttempt.current === attempt && isSuccess && data?.enabled === true
      && data.canConfigureConnection && data.resourceUrl === state.data?.resourceUrl
      && data.binding?.status === "pairing" && data.binding.id === pairing.bindingId
      && data.binding.pairingOperatorId === dotUserId
      && Date.parse(data.binding.pairingExpiresAt ?? "") === expiresAt && expiresAt > Date.now();
    if (current) {
      const manualId = manual ? pairing.bindingId : null;
      setManualBindingId(manualId);
      storeDotInvitationAgent(manualSetupKey, manualId);
    }
    return current;
  };
  const retry = () => {
    if (preset === "muse" || preset === "claude_duet") { void experimental.refetch(); return; }
    if (preset === "dot" && !dotIdentityReady) { void cache.invalidateQueries({ queryKey: queryKeys.auth.session }); return; }
    if (pendingApproval && !invitation?.approvalId) { refreshApproval.mutate(); return; }
    if (blockedLifecycle || connectionUnavailable || otherPairing || state.error) { void state.refetch(); return; }
    if (generate.error || !invitation) { if (preset) generate.mutate(preset); return; }
    if (pairError) { pair.mutate(pair.variables); return; }
    test.mutate();
  };
  const backFromInvite = () => {
    if (preset === "dot") {
      dotAttempt.current += 1;
      storeDotInvitationAgent(dotStorageKey, null);
      storeDotInvitationAgent(manualSetupKey, null);
      setDotInvitation(null);
      setManualBindingId(null);
      setPairing(null);
      setExpiredPairingBindingId(null);
      setInvalidExpiryBindingId(null);
      attemptedAutomaticPairing.current = false;
      generate.reset();
      pair.reset();
      test.reset();
      refreshApproval.reset();
    }
    setPreset(null);
  };
  const closeInvite = () => {
    dotAttempt.current += 1;
    onClose();
  };
  return <Dialog open onOpenChange={open => { if (!open) closeInvite(); }}>
    <AnimatedDialogContent className={preset === "grok_bot" ? "sm:max-w-(--sz-560px)" : "flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-(--sz-560px)"}>
      {preset === "claude_duet" && duetEnabled ? <DuetSetup companyId={companyId} companyName={selectedCompany?.name ?? "your organization"}
        name={duetName} setName={setDuetName} onClose={onClose} onBack={() => setPreset(null)} /> :
      preset === "muse" && experimental.data?.enableMuse ? <MuseInvitationController initialName={initialMuseName} companyId={companyId} companyName={selectedCompany?.name ?? "your organization"} onClose={onClose} onBack={() => setPreset(null)} /> :
      preset === "grok_bot" ? <GrokBotSetup companyId={companyId} companyName={selectedCompany?.name ?? "your organization"} onClose={onClose} onBack={() => setPreset(null)} /> :
      <ExternalAgentInviteContent preset={preset === "muse" || preset === "claude_duet" ? null : preset} prompt={prompt} companyName={selectedCompany?.name ?? "your organization"}
        duetEnabled={duetEnabled}
        connection={connection} blockedLifecycle={blockedLifecycle} museEnabled={experimental.data?.enableMuse === true} dotDisabledReason={dotDisabledReason} dotResourceUrl={state.data?.resourceUrl} grokDisabledReason={grokDisabledReason} busy={busy}
        error={preset === "claude_duet" ? experimental.isPending ? undefined : "Claude Duet is unavailable. Ask your administrator to check Claude Duet access."
          : preset === "dot" && otherPairing && !blockedLifecycle ? "Ask the person who started pairing to finish setup."
          : preset === "muse" ? experimental.isPending ? undefined : museDisabledReason : error ? describeError(error).body : undefined}
        approvalHref={pendingApproval && invitation?.approvalId ? `/approvals/${invitation.approvalId}` : undefined}
        dotApprovalPending={preset === "dot" && pendingApproval && !invitation?.approvalId}
        dotAccountPending={preset === "dot" && !dotIdentityReady}
        dotVerification={verification === "reconnect" ? undefined : verification}
        dotRenewal={renewal}
        dotManualSetup={!blockedLifecycle && binding?.connected && binding.id === manualBindingId ? { phase: "finish" }
          : canPreparePairing && hasCurrentPrompt && !state.error
            ? { phase: "pairing", pairingCode: { code: pairing.pairingCode, validate: () => validateDotPrompt(true) } }
            : undefined}
        dotReconnectAgentId={verification === "reconnect" ? invitation?.agent.id : undefined}
        onSelect={kind => { if (kind === "dot" && dotDisabledReason) return; setPreset(kind); if (kind !== "muse" && kind !== "grok_bot" && kind !== "claude_duet" && (kind === "dot" ? !invitation : !genericPrompt)) generate.mutate(kind); }}
        onBack={backFromInvite} onClose={preset ? () => {
          if (preset === "dot" && connection.phase === "ready" && !connection.problem) {
            storeDotInvitationAgent(dotStorageKey, null);
            storeDotInvitationAgent(manualSetupKey, null);
          }
          closeInvite();
        } : onBack} validateDotPrompt={validateDotPrompt}
        onRetry={retry} onNewPrompt={() => { if (canPreparePairing) pair.mutate(pendingBinding?.id); }} />}
    </AnimatedDialogContent>
  </Dialog>;
}


function MuseInvitationController({ companyId, companyName, onClose, onBack, initialName }: {
  companyId: string; companyName: string; initialName: string; onClose: () => void; onBack: () => void;
}) {
  const cache = useQueryClient();
  const identity = useAccountIdentity();
  const { selectedCompany } = useCompany();
  const scopeKey = `${companyId}:${identity.userId}`;
  const loadDraft = () => { const value = readMuseInvitationDraft(companyId, identity.userId); return { ...value, name: value.name || initialName }; };
  const [draftState, setDraftState] = useState(() => ({ scopeKey, value: loadDraft() }));
  if (draftState.scopeKey !== scopeKey) setDraftState({ scopeKey, value: loadDraft() });
  const draft = draftState.value;
  const [created, setCreated] = useState<{ scopeKey: string; invitation: MuseInvitation } | null>(null);
  const currentScope = useRef(scopeKey); currentScope.current = scopeKey;
  const invitationKey = ["muse-invitation", companyId, identity.userId];
  const resume = useQuery({ queryKey: invitationKey,
    queryFn: ({ signal }) => museInvitationsApi.resume(companyId, signal), enabled: identity.settled,
    staleTime: 0, refetchOnMount: "always",
    refetchInterval: query => query.state.data?.agent.status === "pending_approval" ? 2500 : false });
  const resumedInvitation = resume.isFetchedAfterMount ? resume.data : null;
  useEffect(() => {
    if (resumedInvitation) setCreated(current => current?.scopeKey === scopeKey
      ? current : { scopeKey, invitation: resumedInvitation });
  }, [scopeKey, resumedInvitation]);
  const createdInvitation = created?.scopeKey === scopeKey ? created.invitation : null;
  // Resume omits completed bindings; keep this mounted hire while accepting its fresh server status.
  const invitation = createdInvitation
    ? resumedInvitation?.agent.id === createdInvitation.agent.id ? resumedInvitation : createdInvitation
    : resumedInvitation;
  const [copyingFresh, setCopyingFresh] = useState(false);
  const [explicitChoice, setExplicitChoice] = useState<string | null>(null);
  const choiceKey = JSON.stringify([companyId, identity.userId, invitation?.agent.id]);
  const muse = useMuseConnection(companyId, invitation?.agent.id, !copyingFresh);
  const attemptedAutomaticPairing = useRef(false);
  const attemptedAutomaticVerification = useRef<string | null>(null);
  useEffect(() => { attemptedAutomaticPairing.current = false; attemptedAutomaticVerification.current = null; }, [scopeKey, invitation?.agent.id]);
  const create = useMutation({ mutationFn: async (input: MuseInvitationDraft) => {
    const requestScope = scopeKey;
    const result = await museInvitationsApi.create(companyId, { name: input.name.trim(), role: input.role });
    if (currentScope.current === requestScope) {
      setCreated({ scopeKey: requestScope, invitation: result });
      cache.setQueryData(invitationKey, result);
      void cache.invalidateQueries({ queryKey: invitationKey, exact: true });
    }
    void cache.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
    // The creation receipt contains no ticket; pairing happens in the mounted connection hook.
  }, gcTime: 0 });
  const b = muse.binding;
  const freshSetup = muse.state.data?.freshSetup;
  const stopProblem = museStopProblem(b);
  const pendingPrompt = b?.status === "pairing" && !b.paired && b.credentialState === "pending";
  const canPrepare = !stopProblem && !!invitation && muse.identity.current && !(muse.state.status === "error") && muse.state.data?.enabled && muse.state.data.canConfigureConnection
    && !!muse.state.data.publicOrigin && (!b || (b.status === "pairing" && !b.paired));
  useEffect(() => {
    if (freshSetup) {
      attemptedAutomaticPairing.current = true;
      setExplicitChoice(choiceKey);
    }
    if (canPrepare && !freshSetup && muse.state.isFetchedAfterMount && !muse.state.isFetching && !muse.pair.isPending
      && !muse.pairing && !attemptedAutomaticPairing.current) {
      attemptedAutomaticPairing.current = true;
      if (!b || b.credentialState === "expired") muse.repair();
    }
  }, [canPrepare, freshSetup, choiceKey, muse.state.isFetchedAfterMount, muse.state.isFetching, muse.pair.isPending, muse.pairing, b?.id, b?.revision, b?.credentialState]);
  useEffect(() => {
    if (!stopProblem && !(muse.state.status === "error") && b?.paired && b.credentialState === "active" && b.receiverDetected && !b.backgroundReplyVerified && !b.challengeExpiresAt
      && muse.state.data?.enabled && muse.state.data.canConfigureConnection
      && muse.state.isFetchedAfterMount && !muse.state.isFetching && !muse.verify.isPending && !muse.verify.isError) {
      const identity = `${b.id}:${b.generation}`;
      if (attemptedAutomaticVerification.current !== identity) {
        attemptedAutomaticVerification.current = identity;
        muse.verify.mutate(b);
      }
    }
  }, [b, stopProblem, muse.state.data, (muse.state.status === "error"), muse.state.isFetchedAfterMount, muse.state.isFetching, muse.verify.isPending, muse.verify.isError]);
  const pendingApproval = (muse.state.data?.agentStatus ?? invitation?.agent.status) === "pending_approval";
  const busy = create.isPending || muse.pair.isPending || muse.verify.isPending || (!invitation && (resume.isPending && !identity.failed || !identity.settled && !identity.failed))
    || (!!invitation && muse.state.isPending)
    || (!!freshSetup && (!muse.state.isFetchedAfterMount || !identity.current));
  const promptUnavailable = !freshSetup && canPrepare && pendingPrompt && muse.state.isFetchedAfterMount && !muse.pairing && !muse.pair.isPending;
  const connection = useMuseConnectionState(muse.state.data, { offline: (muse.state.status === "error"), promptUnavailable });
  const verifyError = muse.verify.error instanceof ApiError && muse.verify.error.status === 409 && b?.challengeExpiresAt
    && Date.parse(b.challengeExpiresAt) > Date.now() ? null : muse.verify.error;
  const error = create.error ?? resume.error ?? muse.state.error ?? muse.pair.error ?? verifyError;
  const operatorRequired = error instanceof ApiError && (error.status === 401 || error.status === 403)
    && !invitation;
  const blockedLifecycle = muse.state.data?.canConfigureConnection === false ? muse.state.data.agentLifecycleState : undefined;
  const missingPublicOrigin = !!invitation && muse.state.isSuccess && !blockedLifecycle && !muse.state.data.publicOrigin;
  const errorMessage = missingPublicOrigin ? "This instance has no public HTTPS URL for Muse. Ask your instance administrator to configure a stable public HTTPS address, then refresh setup. Muse cannot connect through a local-only address." : operatorRequired ? "Use an authenticated Paperclip instance with a public HTTPS URL and a company operator account. Local trusted access alone cannot connect Muse." : error?.message;
  const showChoice = freshSetup || (!b && explicitChoice === choiceKey);
  if (showChoice && canPrepare && !pendingApproval && invitation && muse.state.data && muse.state.isFetchedAfterMount
    && identity.current && identity.userId && selectedCompany?.id === companyId) {
    return <MuseFreshSetup key={choiceKey} onCopyingChange={setCopyingFresh}
      companyId={companyId} companyName={companyName} operatorId={identity.userId} agentId={invitation.agent.id}
      agentName={invitation.agent.name} connection={muse.state.data} busy={busy || muse.state.isFetching || resume.isFetching} error={errorMessage}
      onRefresh={() => { muse.pair.reset(); void resume.refetch(); void muse.state.refetch(); }} onBack={onBack} onClose={onClose}
      onStandard={() => { attemptedAutomaticPairing.current = true; muse.repair(); }} />;
  }
  return <><ExternalAgentInviteContent preset="muse" companyName={companyName} museAgentName={invitation?.agent.name} museAgentId={invitation?.agent.id} prompt={muse.pairing?.setupInstruction ?? ""}
    connection={{ phase: "waiting" }} blockedLifecycle={blockedLifecycle} museConnection={invitation && !missingPublicOrigin && (muse.state.data || (muse.state.status === "error")) ? connection : undefined} busy={busy} error={identity.failed ? "Unable to confirm your account. Refresh to resume Muse setup." : errorMessage}
    approvalHref={pendingApproval && invitation?.approvalId ? `/approvals/${invitation.approvalId}` : undefined}
    museDraft={!invitation && resume.isSuccess && identity.settled ? draft : undefined}
    onMuseDraftChange={value => { setDraftState({ scopeKey, value }); saveMuseInvitationDraft(companyId, identity.userId, value); }}
    onMuseContinue={() => create.mutate(draft)} onSelect={() => {}} onBack={onBack}
    onClose={() => { if (connection.ready) { clearMuseInvitationDraft(companyId, identity.userId); void cache.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) }); } onClose(); }}
    onCopied={() => { void muse.state.refetch(); }}
    onRetry={() => { if (identity.failed) { void cache.invalidateQueries({ queryKey: queryKeys.auth.session }); return; } if ((resume.status === "error")) { void resume.refetch(); return; } if (blockedLifecycle || missingPublicOrigin) { void muse.state.refetch(); return; } if (create.error && !invitation) { create.mutate(draft); return; }
      if (pendingPrompt) { muse.pair.reset(); void muse.state.refetch(); return; }
      if (stopProblem || muse.state.status === "error") { void muse.state.refetch(); return; } if (b?.paired) muse.verify.mutate(b); else muse.repair(); }}
    onNewPrompt={() => { if (!blockedLifecycle) muse.repair(); }} />
    {muse.repairReview && <MuseRepairDialog {...muse.repairReview} />}
  </>;
}

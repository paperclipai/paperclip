import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isMuseDetectorHookScript } from "@paperclipai/shared";
import type { MuseConnection, MuseBinding, MusePairing, MusePairingInput, MuseAttestStopInput, MuseDetectorCleanupAttestationInput, MuseReconcileReadsInput } from "@paperclipai/shared";
import { museInvitationsApi } from "@/api/museInvitations";
import { useAccountIdentity } from "@/api/companies-query";
import type { MuseConnectionState } from "@/components/new-agent/ExternalAgentInviteContent";

const RECEIVER_SILENCE_MS = 60_000;

export function museStopProblem(binding: MuseBinding | null | undefined) {
  const stop = binding?.stop;
  if (stop?.status === "cannot_confirm" || stop?.status === "worker_reported") return "worker_stop_pending" as const;
  return stop?.nativeEffectsUnknown ? "effects_unresolved" as const : undefined;
}

function receiverStaleAt(connection: MuseConnection | undefined) {
  const binding = connection?.binding;
  if (!connection?.enabled || !binding?.lastReceiverContactAt || !binding.paired
    || binding.credentialState !== "active" || binding.status === "revoked") return NaN;
  return Date.parse(binding.lastReceiverContactAt) + binding.contactPersistenceLagMs + RECEIVER_SILENCE_MS + 1;
}

export function museConnectionState(connection: MuseConnection | undefined,
  { offline = false, promptUnavailable = false }: { offline?: boolean; promptUnavailable?: boolean } = {},
  now = Date.now()): MuseConnectionState {
  const b = connection?.binding;
  const stopProblem = museStopProblem(b);
  const credentialProblem = b?.status === "revoked" || b?.credentialState === "revoked" ? "disconnected"
    : b?.credentialState === "expired" ? "connection_expired" : undefined;
  const passed = !!b?.paired && b.receiverDetected && b.backgroundReplyVerified;
  const finishing = connection?.canConfigureConnection && ["preparing", "verifying"].includes(connection.agentLifecycleState);
  const ready = !stopProblem && passed && b.credentialState === "active" && b.status === "ready" && connection?.agentLifecycleState === "ready"
    && connection.canConfigureConnection && connection.enabled && connection.agentStatus !== "pending_approval";
  const testing = !!b?.challengeExpiresAt && Date.parse(b.challengeExpiresAt) > now;
  const expiredTest = !!b?.challengeExpiresAt && Date.parse(b.challengeExpiresAt) <= now;
  return {
    paired: b?.paired ?? false, receiverDetected: b?.receiverDetected ?? false,
    backgroundReplyVerified: b?.backgroundReplyVerified ?? false, ready, finishing, testing,
    waitingFor: !b?.paired || b.receiverDetected ? undefined
      : b.credentialState === "pending" ? "authorization"
      : b.credentialState === "active" && !b.clientVersion ? "client" : undefined,
    receiverContactStale: !offline && now >= receiverStaleAt(connection),
    previousChecksReason: !offline && stopProblem ? credentialProblem : undefined,
    problem: offline ? "offline" : stopProblem ?? credentialProblem
      ?? (connection && !connection.enabled ? "disabled" : promptUnavailable && !b?.paired ? "prompt_unavailable"
      : passed && !ready && !finishing ? "agent_unavailable" : expiredTest ? "no_recent_response" : undefined),
  };
}

export function useMuseConnectionState(connection: MuseConnection | undefined,
  options: { offline?: boolean; promptUnavailable?: boolean } = {}) {
  const [, updateClock] = useState(0);
  const now = Date.now();
  const expiresAt = Date.parse(connection?.binding?.challengeExpiresAt ?? "");
  const staleAt = options.offline ? NaN : receiverStaleAt(connection);
  const pendingTest = expiresAt > now ? expiresAt : NaN;
  const pendingContact = staleAt > now ? staleAt : NaN;
  useEffect(() => {
    const now = Date.now();
    const timers = [pendingTest, pendingContact].filter(Number.isFinite)
      .map(deadline => window.setTimeout(() => updateClock(value => value + 1), Math.max(0, deadline - now)));
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, [pendingTest, pendingContact]);
  return museConnectionState(connection, options, now);
}

export function museBindingRevision(binding: MuseBinding) {
  return { bindingId: binding.id, generation: binding.generation, expectedRevision: binding.revision };
}

function repairTarget(scope: string, connection?: MuseConnection) {
  const b = connection?.binding;
  if (!b || b.status === "revoked" || !connection?.enabled || !connection.canConfigureConnection || !connection.publicOrigin) return null;
  return JSON.stringify([scope, connection.publicOrigin, connection.agentStatus, b.id, b.generation, b.revision, b.status,
    b.paired, b.credentialState, b.clientVersion, b.liveAssignments, b.pendingInputs, b.uncertainOperations,
    b.stop?.status, b.stop?.nativeEffectsUnknown, b.stop?.boundary?.stopNonce]);
}

/** Read queries contain only public evidence. Pairing results live in this mounted hook. */
export function useMuseConnection(companyId: string | undefined, agentId: string | undefined, enabled = true) {
  const cache = useQueryClient();
  const identity = useAccountIdentity();
  const key = ["muse-binding", companyId, identity.userId, agentId];
  const scope = `${companyId}:${agentId}:${identity.userId}`;
  const currentScope = useRef(scope); currentScope.current = scope;
  const [pairing, setPairing] = useState<MusePairing | null>(null);
  const state = useQuery({ queryKey: key, enabled: enabled && identity.settled && !!companyId && !!agentId,
    queryFn: ({ signal }) => museInvitationsApi.connection(companyId!, agentId!, signal), staleTime: 0,
    refetchInterval: query => query.state.error ? false
      : query.state.data?.binding || query.state.data?.agentStatus === "pending_approval" ? 5000 : false });
  const refresh = () => cache.invalidateQueries({ queryKey: key });
  const [review, setReview] = useState<string | null>(null);
  const target = enabled && identity.current && state.isSuccess ? repairTarget(scope, state.data) : null;
  const currentTarget = useRef(target);
  useEffect(() => {
    currentTarget.current = target;
    setReview(null);
    return () => { currentTarget.current = null; };
  }, [target]);
  const pair = useMutation({
    mutationKey: [...key, "pair"], networkMode: "always", gcTime: 0,
    mutationFn: async ({ reviewed, ...input }: MusePairingInput & { reviewed?: string }) => {
      const requestScope = scope;
      if (reviewed) {
        const current = await state.refetch({ throwOnError: true });
        if (currentTarget.current !== reviewed || repairTarget(requestScope, current.data) !== reviewed) {
          throw new Error("Muse status changed. Review the connection again before replacing it.");
        }
      }
      const result = await museInvitationsApi.pair(companyId!, agentId!, input);
      if (currentScope.current === requestScope) setPairing(result);
    },
    onSuccess: () => { void refresh(); },
    onError: () => { setPairing(null); void state.refetch(); },
  });
  const verify = useMutation({ mutationFn: async (binding: MuseBinding) => {
    await museInvitationsApi.verify(companyId!, agentId!, museBindingRevision(binding));
  }, onSuccess: () => { void refresh(); }, onError: () => { void state.refetch(); } });
  const revoke = useMutation({ mutationFn: async (binding: MuseBinding) => {
    await museInvitationsApi.revoke(companyId!, agentId!, museBindingRevision(binding));
  }, onSuccess: () => { setPairing(null); void refresh(); } });
  const attest = useMutation({ mutationFn: (input: MuseAttestStopInput) => museInvitationsApi.attestStop(companyId!, agentId!, input),
    onSuccess: () => { void refresh(); }, onError: () => { void state.refetch(); } });
  const reconcileReads = useMutation({ mutationKey: [...key, "reconcile-reads"],
    mutationFn: (input: MuseReconcileReadsInput) => museInvitationsApi.reconcileReads(companyId!, agentId!, input),
    networkMode: "always", onSettled: refresh });
  const attestDetector = useMutation({ mutationFn: async (input: MuseDetectorCleanupAttestationInput) => {
    const requestScope = scope;
    const current = await state.refetch({ throwOnError: true });
    const b = current.data?.binding;
    if (currentScope.current !== requestScope || !b || !b.cleanup.attestationEligible || b.id !== input.bindingId
      || b.generation !== input.generation || b.revision !== input.expectedRevision
      || (b.qualification?.id ?? null) !== input.qualificationId
      || !isMuseDetectorHookScript(b.id, b.cleanup.hookScript) || !isMuseDetectorHookScript(b.id, input.hookScript)) {
      throw new Error("Connection changed. Refresh before recording detector cleanup.");
    }
    await museInvitationsApi.attestDetectorCleanup(companyId!, agentId!, input);
    await state.refetch({ throwOnError: true });
  }, onError: () => { void state.refetch(); } });
  useEffect(() => { setPairing(null); }, [companyId, agentId, identity.userId]);
  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => setPairing(null), Math.max(0, Date.parse(pairing.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pairing]);
  const binding = state.data?.binding;
  const currentPairing = pairing && enabled && identity.settled && !identity.failed && state.isSuccess
    && state.data.enabled && state.data.canConfigureConnection && state.data.publicOrigin
    && binding?.status === "pairing" && binding.credentialState === "pending" && !binding.paired
    && pairing.bindingId === binding.id && pairing.generation === binding.generation
    && pairing.revision === binding.revision && Date.parse(pairing.expiresAt) > Date.now() ? pairing : null;
  const replacement = binding && binding.status !== "revoked"
    ? { replaceBindingId: binding.id, expectedRevision: binding.revision } : {};
  const repair = () => {
    if (binding && binding.status !== "revoked" && (binding.paired || binding.status !== "pairing")) {
      setReview(target);
    } else {
      pair.mutate(replacement);
    }
  };
  const repairReview = binding && review && review === target && !pair.isPending ? {
    binding,
    onCancel: () => setReview(null),
    onConfirm: () => {
      setReview(null);
      pair.mutate({ ...replacement, reviewed: review });
    },
  } : null;
  return { state, binding, pairing: currentPairing, pair, verify, revoke, attest, attestDetector, reconcileReads, repair, repairReview,
    key, identity, refresh };
}

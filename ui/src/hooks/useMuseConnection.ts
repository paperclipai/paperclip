import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isMuseDetectorHookScript, MUSE_ASLEEP_LIMIT_MS } from "@paperclipai/shared";
import type { MuseConnection, MuseBinding, MusePairing, MuseAttestStopInput, MuseDetectorCleanupAttestationInput, MuseReconcileReadsInput } from "@paperclipai/shared";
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

function receiverAsleepUntil(connection: MuseConnection | undefined) {
  return Date.parse(connection?.binding?.lastReceiverContactAt ?? "") + MUSE_ASLEEP_LIMIT_MS;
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
    receiverAsleep: !offline && now >= receiverStaleAt(connection) && now <= receiverAsleepUntil(connection),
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
  const asleepUntil = options.offline || !Number.isFinite(staleAt) ? NaN : receiverAsleepUntil(connection) + 1;
  const pendingContact = staleAt > now ? staleAt : asleepUntil > now ? asleepUntil : NaN;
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

function repairDecision(scope: string, connection?: MuseConnection) {
  if (!connection?.enabled || !connection.canConfigureConnection || !connection.publicOrigin) return null;
  const b = connection.binding;
  if (!b || b.status === "revoked") return { kind: "direct", input: {} } as const;
  const input = { replaceBindingId: b.id, expectedRevision: b.revision };
  if (b.status === "pairing" && !b.paired) return { kind: "direct", input } as const;
  return {
    kind: "confirm", input, scope, origin: connection.publicOrigin, agentStatus: connection.agentStatus,
    generation: b.generation, status: b.status, paired: b.paired, credentialState: b.credentialState,
    clientVersion: b.clientVersion, liveAssignments: b.liveAssignments, uncertainOperations: b.uncertainOperations,
    stopStatus: b.stop?.status, effectsUnknown: b.stop?.nativeEffectsUnknown, stopNonce: b.stop?.boundary?.stopNonce,
  } as const;
}

type RepairDecision = NonNullable<ReturnType<typeof repairDecision>>;
export type MuseRepairSnapshot = Extract<RepairDecision, { kind: "confirm" }>;

function sameRepair(review: MuseRepairSnapshot, current: RepairDecision | null) {
  return review === current || JSON.stringify(review) === JSON.stringify(current);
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
  const [review, setReview] = useState<{ scope: string; snapshot: MuseRepairSnapshot | null } | null>(null);
  const decision = useMemo(() => enabled && identity.current && state.isSuccess ? repairDecision(scope, state.data) : null,
    [enabled, identity.current, state.isSuccess, scope, state.data]);
  const currentDecision = useRef(decision);
  useEffect(() => {
    currentDecision.current = decision;
    setReview(open => {
      if (!open || open.scope !== scope) return null;
      return !open.snapshot || sameRepair(open.snapshot, decision) ? open : { scope, snapshot: null };
    });
    return () => { currentDecision.current = null; };
  }, [scope, decision]);
  const pair = useMutation({
    mutationKey: [...key, "pair"], networkMode: "always", gcTime: 0,
    mutationFn: async (request: RepairDecision) => {
      const requestScope = scope;
      if (request.kind === "confirm") {
        const current = await state.refetch({ throwOnError: true });
        if (!sameRepair(request, currentDecision.current) || !sameRepair(request, repairDecision(requestScope, current.data))) {
          throw new Error("Muse status changed. Review the connection again before replacing it.");
        }
      }
      const result = await museInvitationsApi.pair(companyId!, agentId!, request.input);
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
  const repair = () => {
    if (decision?.kind === "direct") pair.mutate(decision);
    else setReview({ scope, snapshot: decision });
  };
  const reviewed = review?.snapshot && sameRepair(review.snapshot, decision) ? review.snapshot : null;
  const repairReview = review?.scope === scope && !pair.isPending ? {
    snapshot: reviewed,
    onCancel: () => setReview(null),
    onConfirm: () => {
      if (!reviewed) return;
      setReview(null);
      pair.mutate(reviewed);
    },
  } : null;
  return { state, binding, pairing: currentPairing, pair, verify, revoke, attest, attestDetector, reconcileReads, repair, repairReview,
    key, identity, refresh };
}

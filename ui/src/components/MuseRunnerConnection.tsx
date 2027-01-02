import { describeError } from "@/api/errors";
import { Bot } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isMuseDetectorHookScript, MUSE_TASK_ACCESS_CLIENT_VERSION, museDetectorCleanupAttestationSchema } from "@paperclipai/shared";
import type { MuseConnection, MusePairing, MuseAttestStopInput, MuseDetectorCleanupAttestationInput, MuseReconcileReadsInput } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { useMuseConnection, useMuseConnectionState } from "@/hooks/useMuseConnection";
import { agentConnectionLifecycleGuidance, connectionLifecycleBlock } from "@/lib/agent-connection-lifecycle";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { agentChatUrl, formatDateTime } from "@/lib/utils";
import { MuseRepairDialog } from "./MuseRepairDialog";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { MuseConnectionChecks, MuseSetupScope } from "./new-agent/ExternalAgentInviteContent";
import { Input } from "./ui/input";
import { Button } from "./ui/button";

const museGuide = "https://github.com/paperclipai/paperclip/blob/master/doc/muse-personal-agent.md";

export interface MuseConnectionDetailsProps {
  connection: MuseConnection;
  agentId?: string;
  pairing?: MusePairing | null;
  busy?: boolean;
  error?: string;
  offline?: boolean;
  onTest: () => void;
  onRepair: () => void;
  onPause: () => void;
  onDisconnect: () => void;
  onRefresh: () => void;
  onAttest: (input: MuseAttestStopInput) => void;
  onAttestDetectorCleanup?: (input: MuseDetectorCleanupAttestationInput) => void;
  onReconcileReads?: (input: MuseReconcileReadsInput) => void;
}

/** The settings view uses the same connection evidence as the invitation. */
export function MuseConnectionDetails({ connection, agentId, pairing, busy, error, offline = false, onTest, onRepair, onPause, onDisconnect, onRefresh, onAttest, onAttestDetectorCleanup, onReconcileReads }: MuseConnectionDetailsProps) {
  const b = connection.binding;
  const [attestation, setAttestation] = useState<MuseAttestStopInput | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [detectorSnapshot, setDetectorSnapshot] = useState<Omit<MuseDetectorCleanupAttestationInput, "observation" | "detectorRemoved"> | null>(null);
  const [detectorScriptSuffix, setDetectorScriptSuffix] = useState("");
  const [detectorHookId, setDetectorHookId] = useState("");
  const [observationDigest, setObservationDigest] = useState("");
  const [detectorObservedAt, setDetectorObservedAt] = useState("");
  const detectorObservedAtValid = museDetectorCleanupAttestationSchema.shape.observation.shape.observedAt.safeParse(detectorObservedAt).success;
  const [detectorConfirmed, setDetectorConfirmed] = useState(false);
  const detectorSuffixHintId = useId();
  const detectorScriptCandidate = detectorSnapshot && (detectorScriptSuffix
    ? `~/hooks/scripts/paperclip-muse-${detectorSnapshot.bindingId}-${detectorScriptSuffix}.sh`
    : detectorSnapshot.hookScript);
  const detectorScript = detectorSnapshot && isMuseDetectorHookScript(detectorSnapshot.bindingId, detectorScriptCandidate)
    ? detectorScriptCandidate : null;
  const detectorIdentity = JSON.stringify([b?.id, b?.generation, b?.revision, b?.qualification?.id, b?.cleanup.hookScript, b?.cleanup.attestationEligible, offline]);
  useEffect(() => { setDetectorSnapshot(null); setDetectorScriptSuffix(""); setObservationDigest(""); setDetectorObservedAt(""); setDetectorHookId(""); setDetectorConfirmed(false); }, [detectorIdentity]);
  const boundaryIdentity = JSON.stringify(b?.stop.boundary);
  const stopBindingRevision = b?.stop.bindingRevision;
  useEffect(() => { setAttestation(null); setConfirmed(false); }, [boundaryIdentity, stopBindingRevision]);
  const [openedReadReview, setOpenedReadReview] = useState<string | null>(null);
  const readReview = !offline && onReconcileReads && b?.stop.status === "operator_attested" && b.stop.nativeEffectsUnknown
    && b.stop.boundary && stopBindingRevision != null ? connection.readReview : undefined;
  const readReviewIdentity = readReview ? JSON.stringify([b?.id, b?.generation, b?.revision, boundaryIdentity, stopBindingRevision,
    readReview.reviewId, readReview.documentReads, readReview.wakeCommentReads]) : null;
  const readReviewOpen = readReviewIdentity !== null && openedReadReview === readReviewIdentity;
  useEffect(() => { setOpenedReadReview(null); }, [readReviewIdentity]);
  const live = !!b && b.status !== "revoked";
  const taskAccessClient = b?.clientVersion === MUSE_TASK_ACCESS_CLIENT_VERSION;
  const state = useMuseConnectionState(connection, { offline });
  const testing = state.testing;
  const blockedLifecycle = connectionLifecycleBlock(connection);
  const configure = !offline && connection.enabled && connection.canConfigureConnection && !!connection.publicOrigin;
  const timestamp = (value: string | null) => value ? formatDateTime(value, { includeSeconds: true }) : "Not observed";
  return <div className="space-y-4">
    <p className="text-sm text-muted-foreground">Muse uses its own tools and permissions. Paperclip coordinates company tasks and questions. Provider usage and cost are unavailable.</p>
    {!connection.enabled && <p className="text-sm text-muted-foreground">Muse is disabled in experimental settings. Connection cleanup and stop evidence remain available.</p>}
    {!connection.publicOrigin && <p className="text-sm text-muted-foreground">An authenticated instance with a public HTTPS URL is required to connect Muse.</p>}
    {blockedLifecycle && !offline && <p role="status" className="text-sm text-muted-foreground">{agentConnectionLifecycleGuidance(blockedLifecycle)}</p>}
    {b && <>
      <MuseConnectionChecks state={state} setupBlocked={!!blockedLifecycle} />
      {state.ready && state.receiverContactStale && !state.receiverAsleep && connection.agentStatus === "idle" && !b.liveAssignments &&
        (taskAccessClient || b.clientVersion === "10") && (
        <div className="space-y-2 text-sm text-muted-foreground">
          {taskAccessClient
            ? <>
                <p>
                  On v{b.clientVersion}, only the company owner who connected Muse can choose <strong>Offer task in Muse</strong> on the queued Todo
                  they still own and assigned to this agent when they created it. Later assignments don’t qualify.
                </p>
                <p>
                  The same owner can choose <strong>Offer message in Muse</strong> for a single original text message they sent directly to this agent.
                  Edits, attachments, resets and combined requests don’t qualify. Muse still needs to review and accept the offer.
                </p>
              </>
            : <p>
                The default client v10 waits for detector checks to resume. Manual offers require verified v11.
                There’s no in-app upgrade. See the{" "}
                <a className="underline underline-offset-2" target="_blank" rel="noopener noreferrer"
                  href={`${museGuide}#testing-the-v11-candidate`}>v11 test guide</a> for prerequisites.
              </p>}
          <p>
            {taskAccessClient ? "If the option is missing, keep" : "Keep"} the original request queued
            while you restore detector checks. Don’t resend it.{" "}
            <a className="underline underline-offset-2" target="_blank" rel="noopener noreferrer"
              href={`${museGuide}#when-background-checks-stop`}>Recovery options</a>
          </p>
        </div>
      )}
      <dl className="space-y-2 text-xs">
        {[
          ["Last persisted public receiver contact", timestamp(b.lastReceiverContactAt)],
          ["Last authorization or worker activity", timestamp(b.lastWorkerActivityAt)],
          ["Last verified reply", timestamp(b.lastVerifiedReplyAt)],
          ["Credential status", b.credentialState],
          ["Refresh credential expires", timestamp(b.refreshExpiresAt)],
          ["Client version", b.clientVersion ?? "Not reported"],
          ["Live assignments", String(b.liveAssignments)],
          ["Uncertain native operations", String(b.uncertainOperations)],
          ["Pending answers", String(b.pendingInputs)],
          ["Usage and cost", "Unavailable"],
        ].map(([label, value]) => <div key={label} className="flex flex-wrap items-baseline justify-between gap-2"><dt className="text-muted-foreground">{label}</dt><dd className="font-mono">{value}</dd></div>)}
      </dl>
      <p className="text-xs text-muted-foreground">
        Public receiver checks are unverified and may appear up to {Math.ceil(b.contactPersistenceLagMs / 1000)} seconds late.
        {state.ready && !offline && b.liveAssignments > 0 && " If a task shows an open offer, the person who connected Muse can check its main chat for a request or safety notice."}
      </p>
      {b.status === "revoked" && <p role="status" className="text-sm text-muted-foreground">Disconnected. Paperclip credentials and execution authority were revoked. If this was the last Paperclip agent in this Muse, ask Muse to remove its <code>paperclip-wake</code> scheduled task. Otherwise it keeps using daily runs.</p>}
      {(b.cleanup.pending || b.status === "revoked") && <div className="space-y-2 text-sm text-muted-foreground">
        {"detectorRemovalRequested" in b.cleanup && b.cleanup.detectorRemovalRequested === true && !b.cleanup.detectorRemoved && <p>Detector removal requested; completion is not confirmed.</p>}
        <p>Detector removal: {b.cleanup.detectorEvidence?.source === "operator_runtime_attestation" ? "operator-attested" : b.cleanup.detectorRemoved ? "acknowledged" : "not confirmed"}. Worker quiescence: {b.cleanup.workerQuiescenceReported ? "reported" : "not confirmed"}.</p>
        {b.cleanup.authenticatedAfterRevocation === false && <p>After disconnect, the receiver disables itself when it next reaches Paperclip. Cleanup cannot be confirmed through the revoked connection.</p>}
        {b.cleanup.expiresAt && <p className="text-xs">Cleanup capability expires {formatDateTime(b.cleanup.expiresAt)}.</p>}
        {b.cleanup.detectorEvidence && <p>Recorded {timestamp(b.cleanup.detectorEvidence.recordedAt)}: {b.cleanup.detectorEvidence.source === "operator_runtime_attestation" ? "operator attestation from a supported runtime hook listing" : "authenticated worker report"}. This is not independent provider confirmation.</p>}
        {b.cleanup.attestationEligible && onAttestDetectorCleanup && !detectorSnapshot && <Button type="button" variant="outline" disabled={busy || offline} onClick={() => {
          if (!isMuseDetectorHookScript(b.id, b.cleanup.hookScript)) return;
          setDetectorSnapshot({ bindingId: b.id, generation: b.generation, expectedRevision: b.revision, qualificationId: b.qualification?.id ?? null, hookScript: b.cleanup.hookScript });
        }}>Record detector removal observation</Button>}
        <p>Detector removal, worker stopping, and sandbox cleanup are separate. Paperclip cannot verify every private Muse tool or stop all personal Muse conversations.</p>
      </div>}
      {b.stop.status !== "none" && <div className="space-y-3 text-sm">
        <p className="text-muted-foreground">{b.stop.status === "operator_attested" ? "An operator attested that this assignment’s Muse worker stopped."
          : b.stop.status === "worker_reported" ? "Muse reported that this assignment’s worker stopped."
          : "Paperclip fenced this assignment’s authority. Its external stop cannot be confirmed."}</p>
        {b.stop.boundary && <dl className="space-y-2 text-xs">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">Stopped assignment</dt>
            <dd className="break-all font-mono">{b.stop.boundary.assignmentId}</dd>
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">Original run</dt>
            <dd className="break-all font-mono">{agentId
              ? <Link className="underline underline-offset-4" to={`/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(b.stop.boundary.runId)}`}>{b.stop.boundary.runId}</Link>
              : b.stop.boundary.runId}</dd>
          </div>
        </dl>}
        {b.stop.status !== "operator_attested" && <p role="status" className="text-muted-foreground">New Muse assignments are blocked until an operator confirms the earlier worker stopped. Verify the assignment and run in Muse before confirming. A cancelled Paperclip run alone cannot confirm this.</p>}
        {b.stop.nativeEffectsUnknown && <p role="status" className="text-muted-foreground">Review the earlier run and saved task changes to see what was applied. New Muse assignments stay blocked after worker confirmation until the effects are resolved. Use Stop in chat to cancel a queued request.</p>}
        {b.stop.boundary && stopBindingRevision == null && b.stop.status !== "operator_attested" && <p role="status" className="text-muted-foreground">Stop binding revision is unavailable. Refresh to inspect this assignment before attesting.</p>}
        {b.stop.boundary && b.stop.status !== "operator_attested" && !attestation && <Button type="button" variant="outline" disabled={busy || offline || stopBindingRevision == null} onClick={() => {
          if (!b.stop.boundary || stopBindingRevision == null) return;
          setAttestation({ boundary: { ...b.stop.boundary }, expectedRevision: stopBindingRevision, workerStopped: true }); setConfirmed(false);
        }}>Attest this worker stopped</Button>}
        {readReview && <Button type="button" variant="outline" aria-expanded={readReviewOpen} disabled={busy}
          onClick={() => setOpenedReadReview(readReviewIdentity)}>Review interrupted reads</Button>}
        {readReviewOpen && readReview && <section aria-label="Review interrupted Muse reads" className="space-y-3 rounded-md border border-border p-3">
          <p className="text-sm font-medium">Close the review for this stopped assignment?</p>
          <dl className="space-y-2 text-sm">
            <div className="flex items-baseline justify-between gap-2"><dt>Document reads</dt><dd>{readReview.documentReads}</dd></div>
            <div className="flex items-baseline justify-between gap-2"><dt>Wake comment reads</dt><dd>{readReview.wakeCommentReads}</dd></div>
          </dl>
          <p className="text-sm text-muted-foreground">Paperclip will leave the read results unknown and close the review without resending these reads. Eligible queued work can start after confirmation. Check the queue and use Stop in chat to cancel any unwanted work first.</p>
          <div className="flex items-center justify-between gap-3">
            <Button type="button" variant="ghost" onClick={() => setOpenedReadReview(null)}>Cancel</Button>
            <Button type="button" disabled={busy} onClick={() => {
              if (!b.stop.boundary || stopBindingRevision == null || !onReconcileReads) return;
              setOpenedReadReview(null);
              onReconcileReads({ boundary: b.stop.boundary, expectedRevision: stopBindingRevision, reviewId: readReview.reviewId, confirm: true });
            }}>Close read review</Button>
          </div>
        </section>}
      </div>}
    </>}
    {detectorSnapshot && <section aria-label="Record exact Muse detector removal" className="space-y-3 rounded-md border border-border p-3">
      <p className="text-sm font-medium">Record an observation of this exact detector</p>
      <label className="block space-y-2 text-sm">Script filename suffix (optional)
        <Input aria-label="Detector script suffix" aria-describedby={detectorSuffixHintId} aria-invalid={!detectorScript}
          inputMode="numeric" value={detectorScriptSuffix} onChange={event => {
            setDetectorScriptSuffix(event.target.value); setDetectorConfirmed(false);
          }} autoComplete="off" />
      </label>
      <p id={detectorSuffixHintId} className="text-xs text-muted-foreground">Enter the number from the registered filename, such as 2 for a script ending in <code>-2.sh</code>. Leave blank for the standard filename.</p>
      {detectorScript
        ? <p aria-live="polite" className="break-all font-mono text-xs">{detectorScript}</p>
        : <p role="alert" className="text-sm text-destructive">Enter up to nine digits, starting with 1–9.</p>}
      <p className="text-sm text-muted-foreground">Use Muse’s supported <code>{"hooks.list({ include_disabled: true })"}</code> after revocation to verify this exact registered script is absent. Disabled checks, silence, or a removal request are insufficient. The retained hook ID and observation are your report. Paperclip does not verify installation, query Muse, or remove the hook.</p>
      <label className="block space-y-2 text-sm">Registered hook ID<Input aria-label="Registered Muse hook ID" value={detectorHookId} onChange={event => { setDetectorHookId(event.target.value); setDetectorConfirmed(false); }} autoComplete="off" /></label>
      <label className="block space-y-2 text-sm">Observation SHA-256<Input aria-label="Detector removal observation SHA-256" value={observationDigest} onChange={event => { setObservationDigest(event.target.value); setDetectorConfirmed(false); }} autoComplete="off" /></label>
      <p className="text-xs text-muted-foreground">Use the digest of the secret-free runtime observation. Do not paste the listing, a URL, credentials, or private tool output.</p>
      <label className="block space-y-2 text-sm">Observed at (UTC)<Input aria-label="Detector removal observed at (UTC)" value={detectorObservedAt} onChange={event => { setDetectorObservedAt(event.target.value); setDetectorConfirmed(false); }} placeholder="YYYY-MM-DDTHH:mm:ss.sssZ" autoComplete="off" /></label>
      <p className="text-xs text-muted-foreground">Enter the actual runtime listing time, not the time you submit this form. Paperclip checks it against revocation and the qualification deadline.</p>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={detectorConfirmed} disabled={!detectorScript} onChange={event => setDetectorConfirmed(event.target.checked)} className="mt-1 accent-primary" /><span>I observed this exact hook absent in the supported runtime listing after revocation. This attests detector removal only, not worker stopping or private effects.</span></label>
      <div className="flex items-center justify-between gap-3">
        <Button type="button" variant="ghost" onClick={() => {
          setDetectorSnapshot(null); setDetectorScriptSuffix(""); setDetectorConfirmed(false);
        }}>Cancel</Button>
        <Button type="button" disabled={!detectorScript || !detectorConfirmed || !detectorObservedAtValid || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(detectorHookId) || !/^[a-f0-9]{64}$/.test(observationDigest) || busy || offline} onClick={() => {
          if (detectorScript) onAttestDetectorCleanup?.({ ...detectorSnapshot, hookScript: detectorScript, detectorRemoved: true,
            observation: { method: "hooks.list", includeDisabled: true, hookId: detectorHookId, outcome: "exact_hook_absent", observedAt: detectorObservedAt, sha256: observationDigest } });
        }}>Confirm detector observation</Button>
      </div>
    </section>}
    {attestation && <section aria-label="Attest this Muse worker stopped" className="space-y-3 rounded-md border border-border p-3">
      <p className="text-sm font-medium">Confirm the worker for this exact assignment stopped</p>
      <dl className="space-y-2 text-xs">
        {Object.entries(attestation.boundary).map(([key, value]) => <div key={key} className="flex flex-wrap items-baseline justify-between gap-2"><dt className="text-muted-foreground">{key}</dt><dd className="break-all font-mono">{value === null ? "None" : String(value)}</dd></div>)}
      </dl>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} className="mt-1 accent-primary" /><span>I independently verified that this Muse worker stopped for the assignment and run shown above. This confirmation covers the worker only.</span></label>
      <div className="flex items-center justify-between gap-3">
        <Button type="button" variant="ghost" onClick={() => setAttestation(null)}>Cancel</Button>
        <Button type="button" disabled={!confirmed || busy || offline} onClick={() => onAttest(attestation)}>Confirm worker stopped</Button>
      </div>
    </section>}
    {pairing && !b?.paired && !blockedLifecycle && <div className="space-y-2">
      <p className="text-sm leading-relaxed text-muted-foreground"><MuseSetupScope /></p>
      <AgentSetupPrompt key={pairing.bindingId + pairing.revision} prompt={pairing.setupInstruction} label="Copy setup prompt" title="Connect your Muse" agent={{ name: "Muse", icon: <Bot className="size-5" /> }} description="Paste into your current Muse conversation. Choose Connect Paperclip if Muse asks." />
      <p className="text-xs text-muted-foreground">One-use setup expires {formatDateTime(pairing.expiresAt)}.</p>
    </div>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      {live && <Button type="button" variant="outline" disabled={!configure || b.credentialState !== "active" || !b.paired || !b.receiverDetected || busy || testing} onClick={onTest}>{testing ? "Testing background reply…" : "Test background reply"}</Button>}
      {!blockedLifecycle && <Button type="button" variant="outline" disabled={!configure || busy} onClick={onRepair}>{b?.credentialState === "expired" ? "Reconnect Muse" : live ? "Repair connection" : "Connect Muse"}</Button>}
      {connection.agentStatus !== "paused" && connection.agentStatus !== "terminated" && <Button type="button" variant="outline" disabled={busy} onClick={onPause}>Pause agent</Button>}
      {live && <Button type="button" variant="outline" disabled={busy} onClick={onDisconnect}>Disconnect</Button>}
      <Button type="button" variant="ghost" disabled={busy} onClick={onRefresh}>Refresh</Button>
      {agentId && live && b.paired && <Button type="button" asChild variant="ghost"><Link to={agentChatUrl({ id: agentId })}>Open chat</Link></Button>}
      <Button type="button" asChild variant="ghost"><a href="https://muse.ai" target="_blank" rel="noopener noreferrer">Open Muse</a></Button>
    </div>
  </div>;
}

export function MuseRunnerConnection({ companyId, agentId }: { companyId?: string; agentId?: string }) {
  const cache = useQueryClient();
  const muse = useMuseConnection(companyId, agentId);
  const pause = useMutation({ mutationFn: () => agentsApi.pause(agentId!, companyId), onSuccess: () => {
    void muse.refresh(); void cache.invalidateQueries({ queryKey: queryKeys.agents.detail(agentId!) });
    if (companyId) void cache.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
  } });
  if (!agentId) return <p className="text-sm text-muted-foreground">Save the agent, then connect your personal Muse here.</p>;
  const error = muse.state.error ?? muse.reconcileReads.error ?? muse.pair.error ?? muse.verify.error ?? muse.revoke.error ?? muse.attest.error ?? muse.attestDetector.error ?? pause.error;
  if (muse.identity.failed) return <div className="space-y-3"><p role="alert" className="text-sm text-destructive">Unable to confirm your account. Refresh to inspect this Muse connection.</p><Button type="button" variant="outline" onClick={() => { void cache.invalidateQueries({ queryKey: queryKeys.auth.session }); }}>Refresh</Button></div>;
  if (!muse.state.data) return <div className="space-y-3"><p role="status" className="text-sm text-muted-foreground">{muse.state.error ? "Unable to load the Muse connection." : "Loading Muse connection…"}</p>{error && <p role="alert" className="text-sm text-destructive">{describeError(error).body}</p>}<Button type="button" variant="outline" onClick={() => { void muse.state.refetch(); }}>Refresh</Button></div>;
  return <><MuseConnectionDetails key={JSON.stringify(muse.key)} agentId={agentId} connection={muse.state.data} pairing={muse.pairing} offline={muse.state.isError}
    busy={muse.pair.isPending || muse.verify.isPending || muse.revoke.isPending || muse.attest.isPending || muse.attestDetector.isPending || muse.reconcileReads.isPending || pause.isPending}
    error={error ? `${error === muse.reconcileReads.error ? "Couldn’t close the Muse read review. " : ""}${describeError(error).body}` : undefined} onTest={() => { if (muse.binding) muse.verify.mutate(muse.binding); }} onRepair={muse.repair}
    onPause={() => pause.mutate()} onDisconnect={() => { if (muse.binding) muse.revoke.mutate(muse.binding); }}
    onRefresh={() => { void muse.state.refetch(); }} onAttest={input => muse.attest.mutate(input)} onAttestDetectorCleanup={input => muse.attestDetector.mutate(input)}
    onReconcileReads={muse.identity.current ? input => muse.reconcileReads.mutate(input) : undefined} />
    {muse.repairReview && <MuseRepairDialog {...muse.repairReview} />}
  </>;
}

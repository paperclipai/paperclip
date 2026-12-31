import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { MUSE_TASK_ACCESS_ASSET_VERSION, type MuseConnection, type MusePairing } from "@paperclipai/shared";
import { museInvitationsApi } from "@/api/museInvitations";
import { museStopProblem } from "@/hooks/useMuseConnection";
import { copyPrivateTextToClipboard } from "@/lib/clipboard";
import { bindAccount } from "@/lib/account-scope";
import { verifyMuseRelease } from "@/lib/muse-release-check";
import { queryKeys } from "@/lib/queryKeys";
import { formatDateTime } from "@/lib/utils";
import { Button } from "../ui/button";
import { DialogDescription, DialogTitle } from "../ui/dialog";
import { MuseSetupScope } from "./ExternalAgentInviteContent";

interface Props {
  companyId: string;
  companyName: string;
  agentId: string;
  agentName: string;
  operatorId: string;
  connection: MuseConnection;
  busy: boolean;
  error?: string;
  onCopyingChange?: (active: boolean) => void;
  onStandard: () => void;
  onRefresh: () => void;
  onBack: () => void;
  onClose: () => void;
}

function currentReview(connection: MuseConnection, target: Props) {
  const { binding, freshSetup, publicOrigin } = connection;
  const review = freshSetup?.review;
  if (!freshSetup || !review || !connection.enabled || !connection.canConfigureConnection || connection.agentStatus === "pending_approval"
    || museStopProblem(binding) || !publicOrigin || review.origin !== publicOrigin
    || review.companyId !== target.companyId || review.companyName !== target.companyName
    || review.agentId !== target.agentId || review.agentName !== target.agentName || review.operatorId !== target.operatorId
    || freshSetup.pending !== !!binding || (binding && (binding.status !== "pairing" || binding.paired))
    || review.pendingBindingId !== (binding?.id ?? null) || review.pendingRevision !== (binding?.revision ?? null)
    || !(Date.parse(review.expiresAt) > Date.now())) return null;
  return review;
}

type Receipt = Pick<MusePairing, "bindingId" | "generation" | "revision" | "expiresAt"> & { reviewId: string };

export function MuseFreshSetup(props: Props) {
  const client = useQueryClient();
  const { companyId, companyName, agentId, agentName, connection, onRefresh } = props;
  const review = currentReview(connection, props);
  const reviewKey = JSON.stringify(review);
  const [reviewed, setReviewed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [copying, setCopying] = useState(false);
  const active = useRef<AbortController | null>(null);
  const { onCopyingChange } = props;
  useLayoutEffect(() => {
    if (!copying) return;
    onCopyingChange?.(true);
    return () => onCopyingChange?.(false);
  }, [copying, onCopyingChange]);
  const busy = props.busy || copying;
  const reviewing = !!review && reviewed === reviewKey;
  const { binding } = connection;
  const copied = receipt && receipt.reviewId === review?.id && Date.parse(receipt.expiresAt) > Date.now() && (!binding ||
    (receipt.bindingId === binding.id && receipt.generation === binding.generation && receipt.revision === binding.revision))
    ? receipt : null;
  const expiresAt = copied?.expiresAt ?? review?.expiresAt;
  const [, advanceClock] = useState(0);

  useLayoutEffect(() => {
    const clearReview = () => {
      active.current?.abort();
      active.current = null;
      setCopying(false);
      setReviewed(null);
    };
    clearReview();
    const timer = expiresAt && window.setTimeout(() => {
      clearReview();
      advanceClock(value => value + 1);
    }, Math.max(0, Date.parse(expiresAt) - Date.now()));
    document.addEventListener("visibilitychange", clearReview);
    window.addEventListener("pagehide", clearReview);
    return () => {
      if (timer) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", clearReview);
      window.removeEventListener("pagehide", clearReview);
      active.current?.abort();
    };
  }, [reviewKey, expiresAt]);

  async function copy() {
    if (!review || !reviewing || busy || active.current) return;
    const request = new AbortController();
    active.current = request;
    const { signal } = request;
    const account = bindAccount(client);
    const current = () => !signal.aborted && !document.hidden && account.isCurrentAccount()
      && !client.getQueryState(queryKeys.auth.session)?.isInvalidated && Date.parse(review.expiresAt) > Date.now();
    setCopying(true);
    setError(null);
    const copyFailure = "Copy couldn’t be confirmed. Check clipboard permissions and review setup again to replace any unused prompt.";
    let failure = copyFailure;
    let issued: Receipt | undefined;
    try {
      if (!current()) return;
      await copyPrivateTextToClipboard(async () => {
        try {
          await verifyMuseRelease(review.origin);
          if (!current()) throw new Error();
          const fresh = await museInvitationsApi.checkFreshSetup(companyId, agentId, signal);
          if (!current() || JSON.stringify(currentReview(fresh, props)) !== reviewKey) {
            failure = "The setup changed. Review the latest access before copying.";
            throw new Error();
          }
        } catch (error) {
          if (failure === copyFailure) failure = "Paperclip couldn’t verify this release and connection. Refresh before reviewing v11 again.";
          throw error;
        }
        const result = await museInvitationsApi.pairFresh(review, signal).catch(error => {
          failure = "Paperclip couldn’t confirm a new prompt. Refresh and review the current access before trying again.";
          throw error;
        });
        const { bindingId, generation, revision, expiresAt } = result;
        if (!current() || result.assetVersion !== MUSE_TASK_ACCESS_ASSET_VERSION || !(Date.parse(expiresAt) > Date.now())
          || Date.parse(expiresAt) > Date.parse(review.expiresAt) || generation !== 1
          || revision !== (review.pendingRevision ?? 0) + 1 || (review.pendingBindingId && review.pendingBindingId !== bindingId)
          || !result.setupInstruction.trim()) {
          failure = "The prompt is no longer current. Review setup again.";
          throw new Error();
        }
        issued = { bindingId, generation, revision, expiresAt, reviewId: review.id };
        return result.setupInstruction;
      });
      if (current() && issued) setReceipt(issued);
    } catch {
      if (!signal.aborted) setError(failure);
    } finally {
      if (!signal.aborted) {
        request.abort();
        active.current = null;
        setCopying(false);
        setReviewed(null);
        onRefresh();
      }
    }
  }

  return <>
    <div className="min-h-0 space-y-4 overflow-y-auto px-6 pb-6 pt-8 sm:px-8">
      <DialogTitle className="pr-5 text-xl font-semibold tracking-tight">
        {reviewing ? "Review Muse v11 access" : copied ? "v11 prompt copied" : "Choose a Muse client"}
      </DialogTitle>
      <DialogDescription className="wrap-anywhere">
        Set up <strong>{agentName}</strong> in <strong>{companyName}</strong> at {connection.publicOrigin}.
      </DialogDescription>
      {(error || props.error) && <p role="alert" className="text-sm text-destructive">{error || props.error}</p>}
      {reviewing ? <>
        <p className="text-sm">Muse can look up permitted people, agents and projects, assign tasks, and edit task details and status.
          Assigning a task can start work.</p>
        <div className="text-sm"><MuseSetupScope /></div>
        <p className="wrap-anywhere text-xs text-muted-foreground">Test release {review.commit}. Access review expires {formatDateTime(review.expiresAt, { includeSeconds: true })}.</p>
      </> : copied ? <>
        <p role="status" className="text-sm">Paste the prompt in Muse’s main chat and choose Connect Paperclip if asked.
          It expires {formatDateTime(copied.expiresAt, { includeSeconds: true })}.</p>
        <a className="inline-flex text-sm underline underline-offset-4" href="https://muse.ai" target="_blank" rel="noopener noreferrer">Open Muse</a>
        {binding && <div><Button type="button" variant="outline" disabled={busy} onClick={() => setReceipt(null)}>Review replacement options</Button></div>}
      </> : <>
        <p className="text-sm">{connection.freshSetup
          ? "v10 is the default. This agent can also use v11 for additional task controls."
          : "The v11 option is no longer available. You can still set up this agent with v10."}</p>
        {review ? <Button type="button" variant="outline" disabled={busy} onClick={() => {
          setReviewed(reviewKey);
          setError(null);
        }}>Review v11 access</Button> : !connection.freshSetup ? null : connection.freshSetup.unavailable ? (
          <>
            <p role="status" className="text-sm">Check the approved release, owner and idle v10 source.
              The approved destination must have no previous work or connection.
              After correcting the setup, ask the source to run <code>identify</code> without a client version. Then refresh.</p>
            <Button type="button" variant="outline" disabled={busy} onClick={onRefresh}>Refresh setup</Button>
          </>
        ) : <>
          {connection.freshSetup.review
            ? <p role="status" className="text-sm">The setup details changed or expired. Refresh setup and check the agent and company before continuing.</p>
            : <p className="text-sm">To verify this release, ask the designated v10 test worker to run <code>identify</code> without a client version, then refresh.</p>}
          <Button type="button" variant="outline" disabled={busy} onClick={onRefresh}>Refresh setup</Button>
        </>}
      </>}
      {!copied && connection.freshSetup?.pending && <p className="text-sm text-warning">Generating a new prompt invalidates the previous unused prompt.</p>}
    </div>
    <div className="flex items-center justify-between gap-2 border-t px-4 py-4 sm:px-8">
      <Button type="button" variant="ghost" disabled={copying} onClick={reviewing ? () => setReviewed(null) : props.onBack}>Back</Button>
      {reviewing ? <Button key="copy" type="button" disabled={busy} onClick={copy}>{copying ? "Checking…" : "Copy v11 prompt"}</Button>
        : copied ? <Button key="saved" type="button" onClick={props.onClose}>Save &amp; exit</Button>
        : <Button key="standard" type="button" disabled={busy} onClick={props.onStandard}>Use v10</Button>}
    </div>
  </>;
}

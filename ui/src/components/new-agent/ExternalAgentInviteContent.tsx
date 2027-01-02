import { useId } from "react";
import { AGENT_ROLES, AGENT_ROLE_LABELS, MUSE_ASLEEP_GUIDANCE, type AgentLifecycleState } from "@paperclipai/shared";
import { agentConnectionLifecycleGuidance } from "@/lib/agent-connection-lifecycle";
import type { MuseInvitationDraft } from "@/lib/muse-invitation-draft";
import { Input } from "../ui/input";
import { Link } from "@/lib/router";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { ArrowLeft, Bot, Check, Circle, CircleAlert, Loader2 } from "lucide-react";
import { AdapterMark } from "../AdapterMark";
import { AgentSetupPrompt } from "../AgentSetupPrompt";
import { DotManualPairingGuide, DotPluginSteps, type DotManualPairingCode } from "../DotManualPairingGuide";
import { DotConnectionPrompt } from "../DotConnectionPrompt";
import { Button } from "../ui/button";
import { DialogDescription, DialogTitle } from "../ui/dialog";
import { dotExpiredSubscriptionHelp, dotReconnect, dotSubscriptionRenewal, type DotVerification, type DotVerificationTarget } from "@/lib/dot-setup-prompt";
import { cn } from "@/lib/utils";

export type ExternalAgentPreset = "dot" | "grok_bot" | "muse" | "claude_duet" | "hermes" | "other";
export type DotConnectionState = {
  phase: "waiting" | "connected" | "subscribed" | "testing" | "finishing" | "ready";
  problem?: "event_timeout" | "subscription_expired" | "prompt_unavailable" | "prompt_missing" | "prompt_expiry_invalid" | "offline" | "agent_unavailable" | "connection_unavailable";
};

const presets = [
  { id: "dot", name: "Dot", adapter: "openai_dot", description: "Your Dot in ChatGPT" },
  { id: "grok_bot", name: "Grok Bot", adapter: "grok_bot", description: "An existing Bot in Grok" },
  { id: "claude_duet", name: "Claude Duet", adapter: "claude_duet", description: "Your personal agent in Claude" },
  { id: "muse", name: "Muse — Personal agent", adapter: "muse", description: "Your personal Muse at muse.ai" },
  { id: "hermes", name: "Hermes", adapter: "hermes_gateway", description: "An existing Hermes agent" },
  { id: "other", name: "Other", adapter: "http", description: "Any agent that can connect to Paperclip" },
] as const;

export function ExternalAgentPresetPicker({ onSelect, dotDisabledReason, grokDisabledReason, museEnabled = false, duetEnabled = false }: { onSelect: (preset: ExternalAgentPreset) => void; dotDisabledReason?: string; grokDisabledReason?: string; museEnabled?: boolean; duetEnabled?: boolean }) {
  const available = presets.filter(preset => (preset.id !== "muse" || museEnabled) && (preset.id !== "claude_duet" || duetEnabled));
  return <div className={cn("grid grid-cols-2 gap-3", available.length > 4 ? "sm:grid-cols-3" : "sm:grid-cols-4")}>
    {available.map(preset => <button
      key={preset.id}
      type="button"
      onClick={() => onSelect(preset.id)}
      disabled={preset.id === "dot" && !!dotDisabledReason || preset.id === "grok_bot" && !!grokDisabledReason}
      title={preset.id === "dot" ? dotDisabledReason : preset.id === "grok_bot" ? grokDisabledReason : undefined}
      className="flex aspect-square flex-col items-center justify-center gap-3 rounded-lg border border-border bg-card px-3 py-4 text-center transition-colors disabled:opacity-50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <AdapterMark type={preset.adapter} className="size-8" />
      <span className="text-sm font-medium">{preset.name}</span>
      <span className="sr-only">{preset.description}</span>
    </button>)}
  </div>;
}

const checks = [
  { title: "Connected to Paperclip", description: "Your Dot has connected to this agent." },
  { title: "Task updates enabled", description: "Your Dot is subscribed to new assignments and messages." },
  { title: "Test event confirmed", description: "Your Dot received our test and replied to Paperclip." },
];

/** Controlled by server evidence in the invite controller, never by copying a prompt. */
export function DotConnectionChecks({ state, canRenew }: { state: DotConnectionState; canRenew?: boolean }) {
  const completed = state.problem === "offline" || state.problem === "connection_unavailable" ? 0 : { waiting: 0, connected: 1, subscribed: 2, testing: 2, finishing: 3, ready: 3 }[state.phase];
  const message = state.problem === "agent_unavailable" ? "Connection checks passed, but this agent cannot receive tasks. Resolve the agent’s setup blocker in Paperclip."
    : state.problem === "offline" ? "Connection updates paused. Reconnect to check the latest status."
    : state.problem === "connection_unavailable" ? "Check that OpenAI Dot is enabled and the plugin is connected in ChatGPT, then refresh."
    : state.problem === "prompt_missing" ? "Create a prompt to continue this invitation."
    : state.problem === "prompt_unavailable" ? "Use your existing setup prompt if it’s still valid. Creating a new prompt replaces any previous code."
    : state.problem === "prompt_expiry_invalid" ? "The new setup code is expired or has an invalid expiry. Check your device’s date and time, then create a new prompt."
    : state.problem === "subscription_expired" ? canRenew ? "Send the renewal prompt to your connected Dot." : dotExpiredSubscriptionHelp
    : state.problem === "event_timeout" ? state.phase === "connected" ? dotSubscriptionRenewal
      : "The test event expired. Retry the test before copying the verification prompt."
    : state.phase === "finishing" ? "Your Dot confirmed the test event. Paperclip is finishing agent setup."
    : state.phase === "ready" ? "Your Dot is ready for tasks. Messages can travel both ways."
    : state.phase === "waiting" ? "Watching for your Dot. Updates will appear here automatically."
    : state.phase === "connected" ? "Your Dot connected. Waiting for it to enable task updates."
    : "Waiting for your Dot to confirm a test event. No task will be created.";
  return <section aria-label="Dot connection checks" className="space-y-4">
    <ol className="space-y-4">
      {checks.map((check, index) => {
        const done = index < completed;
        const failed = index === completed && (state.problem === "event_timeout" || state.problem === "subscription_expired");
        const active = index === completed && !state.problem;
        const Icon = done ? Check : failed ? CircleAlert : active ? Loader2 : Circle;
        return <li key={check.title} className="flex items-start gap-3" aria-current={active ? "step" : undefined}>
          <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full", done ? "bg-accent text-foreground" : failed ? "text-destructive" : "text-muted-foreground")}>
            <Icon className={cn("size-4", active && "animate-spin motion-reduce:animate-none")} />
          </span>
          <div className="min-w-0 pt-0.5">
            <p className={cn("text-sm", done || active || failed ? "font-medium" : "text-muted-foreground")}>
              {check.title}<span className="sr-only">{done ? ": complete" : failed ? ": needs attention" : active ? ": in progress" : ": waiting"}</span>
            </p>
            {done && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{check.description}</p>}
          </div>
        </li>;
      })}
    </ol>
    <p role={state.problem && state.problem !== "prompt_unavailable" ? "alert" : "status"} aria-live="polite" className={cn("text-sm leading-relaxed", state.problem && state.problem !== "prompt_unavailable" ? "text-destructive" : "text-muted-foreground")}>{message}</p>
  </section>;
}

export type MuseConnectionState = {
  paired: boolean;
  previousChecksReason?: "disconnected" | "connection_expired";
  waitingFor?: "authorization" | "client";
  receiverDetected: boolean;
  backgroundReplyVerified: boolean;
  ready: boolean;
  receiverContactStale?: boolean;
  /** Overdue, but still within the time Muse normally sleeps between wake runs. */
  receiverAsleep?: boolean;
  finishing?: boolean;
  testing?: boolean;
  problem?: "no_recent_response" | "prompt_unavailable" | "offline" | "agent_unavailable" | "disconnected" | "disabled" | "connection_expired"
    | "worker_stop_pending" | "effects_unresolved";
};

export function MuseSetupScope() {
  return <span className="block space-y-2">
    <span className="block">After setup, Muse can accept tasks assigned to this agent in this company without asking again. Muse tool permissions and Paperclip approvals still apply.</span>
    <span className="block">Review any site access request in Muse. <strong className="font-medium text-foreground">Always allow</strong> may cover a parent domain and all its subdomains.</span>
    <span className="block">Paste the prompt into Muse and choose Connect Paperclip if asked. Muse stores the credential in its secure vault.</span>
  </span>;
}

/** Receiver contact is separate from an authenticated, independent worker reply. */
export function MuseConnectionChecks({ state, setupBlocked = false }: { state: MuseConnectionState; setupBlocked?: boolean }) {
  const milestones = [
    { title: "Paired with Paperclip", done: state.paired, description: "Paperclip authorized the scoped Muse agent connection." },
    { title: "Receiver detected", done: state.receiverDetected, description: "Paperclip received a public check from the detector. The background test verifies the connection." },
    { title: "Background reply verified", done: state.backgroundReplyVerified, description: "Muse replied to an independent background test." },
  ];
  const checksPassed = milestones.every(item => item.done);
  const reviewRequired = state.problem === "worker_stop_pending" || state.problem === "effects_unresolved";
  const message = state.problem === "offline" ? "Connection updates paused. Refresh to check the latest evidence."
    : state.problem === "worker_stop_pending" ? "New assignments are blocked. Verify that the earlier Muse worker stopped before confirming it in Runtime settings. A worker report alone is insufficient."
    : state.problem === "effects_unresolved" ? "New assignments are blocked. Review the previous run and check which changes were saved before continuing."
    : state.problem === "disconnected" ? "Disconnected. These are the last observed connection checks. Detector cleanup and worker stop evidence remain separate."
    : state.problem === "disabled" ? "Muse is disabled. These are the last observed connection checks; new work cannot start."
    : state.problem === "connection_expired" ? setupBlocked ? "This Muse connection expired."
      : "This Muse connection expired. Reconnect Muse with a fresh setup prompt. Previous checks do not restore access."
    : setupBlocked ? null
    : state.problem === "prompt_unavailable" ? "If you started setup in another tab, continue there. Creating a new prompt invalidates the previous one."
    : state.problem === "agent_unavailable" ? "Connection checks passed. Resolve this agent’s setup or approval blocker before assigning tasks."
    : state.problem === "no_recent_response" ? "No recent response. Open Muse to check the current conversation and site permissions, then test again. Silence does not identify a permission problem."
    : state.testing ? "Waiting for Muse to reply to the current background test."
    : state.receiverContactStale ? null
    : checksPassed && state.ready ? "Muse is connected. Check each task to see whether Muse has accepted it."
    : checksPassed ? "All connection checks passed. Paperclip is finishing agent setup."
    : !state.paired ? "Watching for Muse to pair. Copy the setup prompt into your current Muse conversation."
    : state.waitingFor === "authorization" ? "Waiting for Muse to finish authorization. Leave the Connect window open. If it fails, wait for the code to expire, then choose Reconnect Muse for a new v10 prompt."
    : state.waitingFor === "client" ? "Waiting for the Muse client to check in. If Muse reports a Secure Vault error, check Settings → Connectors → Connected in Muse. If this connection is missing, use Repair connection in the agent’s runtime settings for a fresh setup prompt."
    : !state.receiverDetected ? "Waiting for the first detector check. If setup has stopped, check the detector in Muse."
    : "Receiver detected. Waiting for Muse to reply to the background test.";
  return <section aria-label="Muse connection checks" className="space-y-4">
    {state.previousChecksReason && <p className="text-sm font-medium">
      {state.previousChecksReason === "disconnected" ? "Muse is disconnected." : "This Muse connection expired."} These checks show the last recorded setup results.
    </p>}
    <ol className="space-y-4">
      {milestones.map(item => <li key={item.title} className="flex items-start gap-3">
        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full", item.done ? "bg-accent text-foreground" : "text-muted-foreground")}>
          {item.done ? <Check className="size-4" /> : <Circle className="size-4" />}
        </span>
        <div className="min-w-0 pt-0.5">
          <p className={cn("text-sm", item.done ? "font-medium" : "text-muted-foreground")}>
            {item.title}<span className="sr-only">{item.done ? ": complete" : ": waiting"}</span>
          </p>
          {item.done && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{item.description}</p>}
        </div>
      </li>)}
    </ol>
    <div role="status" aria-live="polite" className="space-y-2 text-sm leading-relaxed">
      {state.receiverContactStale && state.receiverAsleep && <p className="text-muted-foreground">
        {MUSE_ASLEEP_GUIDANCE}
      </p>}
      {state.receiverContactStale && !state.receiverAsleep && <p className="text-warning">
        Muse’s background detector hasn’t checked in recently.
        {!reviewRequired && !setupBlocked && " In Muse, check that the Paperclip detector is enabled and review its last run for errors. Queued requests stay in Paperclip while automatic pickup is paused."}
      </p>}
      {message && <p className="text-muted-foreground">{message}</p>}
    </div>
  </section>;
}

/** Shared presentation for the invitation flow. The caller owns invitations and watching. */
export function ExternalAgentInviteContent({
  preset, prompt, companyName, museAgentName, museAgentId, connection, onSelect, onBack, onClose, onCopied, validateDotPrompt, onRetry, onNewPrompt,
  dotDisabledReason, dotResourceUrl, dotVerification, dotRenewal, dotReconnectAgentId, dotApprovalPending, dotAccountPending, dotPairingCode, dotAgentId, grokDisabledReason, busy = false, error, approvalHref, blockedLifecycle, museEnabled = false, duetEnabled = false, museConnection, museDraft, onMuseDraftChange, onMuseContinue,
}: {
  museEnabled?: boolean;
  duetEnabled?: boolean;
  museAgentName?: string;
  museAgentId?: string;
  museConnection?: MuseConnectionState;
  museDraft?: MuseInvitationDraft;
  onMuseDraftChange?: (draft: MuseInvitationDraft) => void;
  onMuseContinue?: () => void;
  dotDisabledReason?: string;
  dotResourceUrl?: string | null;
  dotVerification?: DotVerification;
  dotRenewal?: DotVerificationTarget;
  dotReconnectAgentId?: string;
  grokDisabledReason?: string;
  busy?: boolean;
  error?: string;
  approvalHref?: string;
  blockedLifecycle?: AgentLifecycleState;
  preset: ExternalAgentPreset | null;
  prompt: string;
  companyName: string;
  connection: DotConnectionState;
  onSelect: (preset: ExternalAgentPreset) => void;
  onBack: () => void;
  onClose: () => void;
  onCopied?: () => void;
  validateDotPrompt?: () => Promise<boolean>;
  dotPairingCode?: DotManualPairingCode;
  dotAgentId?: string;
  dotApprovalPending?: boolean;
  dotAccountPending?: boolean;
  onRetry: () => void;
  onNewPrompt: () => void;
}) {
  const detailsId = useId();
  const muse = preset === "muse";
  const museDetails = muse && !!museDraft;
  const museAwaitingInvitation = muse && !museDetails && !museConnection && !approvalHref;
  const museReceiverStale = muse && museConnection?.receiverContactStale;
  const museStopPending = muse && (museConnection?.problem === "worker_stop_pending" || museConnection?.problem === "effects_unresolved");
  const showLifecycle = blockedLifecycle !== undefined && !approvalHref && !dotApprovalPending && !museStopPending;
  const lifecycleOffline = connection.problem === "offline" || museConnection?.problem === "offline";
  const museReady = muse && !!museConnection?.ready && museConnection.paired && museConnection.receiverDetected && museConnection.backgroundReplyVerified && !museConnection.problem && !museConnection.testing && !museReceiverStale;
  const provider = presets.find(item => item.id === preset);
  const dot = preset === "dot";
  const ready = !blockedLifecycle && (museReady || (dot && connection.phase === "ready" && !connection.problem));
  const expired = dot && connection.problem === "subscription_expired";
  const dotUnavailable = dot && connection.problem === "connection_unavailable";
  const connecting = dot && connection.phase !== "waiting";
  const verificationTarget = connecting && dotResourceUrl && !connection.problem
    && connection.phase !== "ready" && connection.phase !== "finishing"
    && dotVerification !== "operator_required" ? dotVerification : undefined;
  const dotNeedsPrompt = dot && (connection.problem === "prompt_unavailable" || connection.problem === "prompt_missing" || connection.problem === "prompt_expiry_invalid");
  const dotSetupPrompt = dot && connection.phase === "waiting" && !dotNeedsPrompt && connection.problem !== "offline" && prompt && !busy
    ? <AgentSetupPrompt prompt={prompt} label="Copy setup prompt" title="Connect your Dot" description="Send this whole prompt to your Dot in ChatGPT."
      agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }} onCopied={onCopied} validatePrompt={validateDotPrompt} promptPending={dotAccountPending} /> : null;
  const progressLabel = connection.problem === "agent_unavailable" ? "Agent unavailable"
    : connection.problem === "offline" ? "Updates paused"
    : connection.problem === "event_timeout" || expired ? "Needs attention"
    : connection.phase === "finishing" ? "Finishing setup…"
    : connection.phase === "connected" ? "Connecting…" : "Confirming connection…";
  return <>
    <div className="min-h-0 space-y-6 overflow-y-auto px-6 pb-6 pt-8 sm:px-8">
      <div className="space-y-3 pr-5">
        {muse && <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="size-4" />Back</Button>}
        {provider && <AdapterMark type={provider.adapter} className="size-10" />}
        <div className="space-y-2">
          <DialogTitle className="text-xl font-semibold tracking-tight">
            {!provider ? "Invite an external agent" : showLifecycle ? "Agent setup unavailable" : muse ? ready ? "Muse is connected" : museDetails || museAwaitingInvitation ? "Invite your Muse" : museStopPending ? "Review previous Muse work" : museReceiverStale && !museConnection?.receiverAsleep ? "Check your Muse connection" : museReceiverStale && museConnection?.backgroundReplyVerified ? "Muse is paired and probably asleep" : "Connect your Muse" : dot ? expired ? "Task updates expired" : ready ? "Your Dot is connected" : "Connect your Dot" : preset === "hermes" ? "Invite your Hermes agent" : "Invite your agent"}
          </DialogTitle>
          <DialogDescription className="text-sm leading-relaxed" role={showLifecycle ? "status" : undefined}>
            {showLifecycle ? lifecycleOffline ? "Connection updates paused. Use Check status to refresh." : agentConnectionLifecycleGuidance(blockedLifecycle) : !provider ? `Bring an agent you already use into ${companyName}.`
              : muse ? museDetails ? `Give your personal Muse a name and role in ${companyName}.`
              : museAwaitingInvitation ? "Muse requires an authenticated Paperclip instance with a public HTTPS URL and a company operator account."
              : ready ? `Muse can receive assignments and work with ${companyName}.`
              : museStopPending ? `Reconnecting ${museAgentName ?? "this agent"} in ${companyName} won’t clear the earlier Stop. Check the original run first.`
              : museReceiverStale ? museConnection?.receiverAsleep ? `Muse is paired with ${companyName} and will check in when it wakes.` : `Muse is paired with ${companyName}. Paperclip is waiting for the background detector to check in again.`
              : museConnection?.problem === "prompt_unavailable" ? `Setup for ${museAgentName ?? "your Muse"} in ${companyName} is already in progress.`
              : museConnection?.paired ? `Check the connection between Muse and ${companyName}.`
              : !prompt ? "We’re checking whether this instance can prepare Muse setup."
              : <MuseSetupScope />
              : expired ? "Your Dot is still paired. It cannot start new work until it renews its event subscription."
              : dotReconnectAgentId ? dotReconnect
              : dotUnavailable ? "Paperclip can’t verify this Dot connection."
              : ready ? `Your Dot can now receive assignments from ${companyName}. Dot may ask for approval in ChatGPT before reading a task or document.`
              : connection.problem === "agent_unavailable" ? "Your Dot is connected. This agent must be available in Paperclip before it can receive assignments."
              : connection.phase === "finishing" ? "Your Dot has connected and confirmed task updates. Paperclip is preparing it for assignments."
              : connection.problem === "event_timeout" ? "Your Dot is connected. The last test event expired."
              : verificationTarget ? "Paperclip access is authorized. Send this setup message in your Dot conversation, with the new plugin attached, to finish."
              : connecting ? "Your Dot has connected. We’re checking that task updates can travel both ways."
              : dotNeedsPrompt ? "Finish connecting your Dot in ChatGPT."
              : dot ? "Add Paperclip to ChatGPT as a private plugin, then send Dot one setup message."
              : `Copy the invitation prompt and send it to your ${preset === "hermes" ? "Hermes " : ""}agent. Approve its join request in Paperclip when it’s ready.`}
          </DialogDescription>
        </div>
      </div>
      {error && <div role="alert" className="space-y-3 text-sm text-destructive"><p>{error}</p>{!museAwaitingInvitation && <Button variant="outline" disabled={busy} onClick={onRetry}>Try again</Button>}</div>}
      {!provider ? <><ExternalAgentPresetPicker onSelect={onSelect} dotDisabledReason={dotDisabledReason} grokDisabledReason={grokDisabledReason} museEnabled={museEnabled} duetEnabled={duetEnabled} />
        {dotDisabledReason && <p className="text-sm text-muted-foreground">{dotDisabledReason}</p>}{grokDisabledReason && grokDisabledReason !== dotDisabledReason && <p className="text-sm text-muted-foreground">{grokDisabledReason}</p>}</>
        : approvalHref ? <p className="text-sm text-muted-foreground">An organization admin needs to approve this agent before {muse ? "Muse" : "Dot"} can connect. This page will update after approval.</p>
        : dotApprovalPending ? <p className="text-sm text-muted-foreground">An organization admin needs to approve this agent. Refresh to check for the approval link.</p>
        : showLifecycle ? museConnection?.paired && <MuseConnectionChecks state={museConnection} setupBlocked />
        : museAwaitingInvitation ? busy ? <p role="status" className="text-sm text-muted-foreground">Loading Muse invitation…</p> : null
        : muse && busy && !museDetails && !prompt && !museConnection?.paired ? <p role="status" className="text-sm text-muted-foreground">Loading Muse setup…</p>
        : museDetails ? <form id={detailsId} className="space-y-4" onSubmit={event => { event.preventDefault(); if (museDraft.name.trim() && !busy) onMuseContinue?.(); }}>
          <div className="space-y-2">
            <label htmlFor={`${detailsId}-name`} className="text-sm font-medium">Agent name</label>
            <Input id={`${detailsId}-name`} disabled={busy} autoFocus maxLength={100} value={museDraft.name} placeholder="Muse" onChange={event => onMuseDraftChange?.({ ...museDraft, name: event.target.value })} />
          </div>
          <div className="space-y-2">
            <label htmlFor={`${detailsId}-role`} className="text-sm font-medium">Role</label>
            <select id={`${detailsId}-role`} disabled={busy} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" value={museDraft.role} onChange={event => {
              const role = AGENT_ROLES.find(value => value === event.target.value);
              if (role) onMuseDraftChange?.({ ...museDraft, role });
            }}>{AGENT_ROLES.map(role => <option key={role} value={role}>{AGENT_ROLE_LABELS[role]}</option>)}</select>
          </div>
          <p className="text-xs text-muted-foreground">Muse uses its own approved tools. Provider usage and cost are unavailable to Paperclip.</p>
        </form>
        : muse && museConnection ? <>
          {(museConnection.problem === "disconnected" || museConnection.problem === "connection_expired") && museAgentName && <p className="text-sm text-muted-foreground">
            Reconnect {museAgentName} in {companyName} to your personal Muse. This keeps the same Paperclip agent. Reconnecting creates a new v10 prompt.
          </p>}
          <MuseConnectionChecks state={museConnection} setupBlocked={!!blockedLifecycle} />
          {museAgentId && !museConnection.problem && museConnection.waitingFor === "client" &&
            <Link className="text-sm underline underline-offset-2" to={agentDetailHref(museAgentId, "runtime")} onClick={onClose}>Runtime settings</Link>}
          {museConnection.problem === "no_recent_response" && <Button variant="outline" disabled={busy} onClick={onRetry}>Test background reply</Button>}
          {museConnection.problem === "offline" && <Button variant="outline" disabled={busy} onClick={onRetry}>Refresh connection</Button>}
          {!museConnection.paired && <a href="https://muse.ai" target="_blank" rel="noopener noreferrer" className="inline-flex text-sm text-foreground underline underline-offset-4">Open Muse</a>}
          <p className="text-xs text-muted-foreground">Receiver contact is persisted in batches and may lag. Setup never creates a task. Provider usage and cost are unavailable.</p>
        </>
        : dotReconnectAgentId ? null
        : busy && !prompt && connection.phase === "waiting" && !(dot && dotResourceUrl) ? <p role="status" className="text-sm text-muted-foreground">Preparing your invitation…</p> : dot ? <>
        {!verificationTarget && !expired && !dotUnavailable && connection.problem !== "event_timeout" && connection.phase !== "ready" && connection.phase !== "finishing" && dotResourceUrl &&
          (connecting ? <DotManualPairingGuide resourceUrl={dotResourceUrl} connected verification={dotVerification} />
            : <section aria-label="Add the plugin in ChatGPT" className="space-y-3">
              <DotPluginSteps resourceUrl={dotResourceUrl} pairingCode={dotPairingCode} />
              <p className="text-sm text-muted-foreground">After you allow access, return here for the setup message.</p>
            </section>)}
        {dotSetupPrompt && <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Ask Dot to add the plugin instead</summary>
          <p className="my-3 text-muted-foreground">Dot usually can’t add private plugins. If yours can, send it this prompt, which includes your one-use code.</p>
          {dotSetupPrompt}
        </details>}
        <div className="border-t pt-6"><DotConnectionChecks state={connection} canRenew={expired && !!dotRenewal} />
          {connection.phase === "waiting" && <p className="mt-4 text-xs text-muted-foreground">Dot uses your OpenAI account. Provider usage and cost aren’t reported to Paperclip.</p>}</div>
        {connection.problem === "event_timeout" && connection.phase === "subscribed" && <Button variant="outline" disabled={busy} onClick={onRetry}>Retry test event</Button>}
        {connection.problem === "offline" && <Button variant="outline" disabled={busy} onClick={onRetry}>Reconnect updates</Button>}
      </> : <p className="text-sm leading-relaxed text-muted-foreground">The invitation includes everything your agent needs to join {companyName}. You can review its request before granting access.</p>}
    </div>
    <footer className="flex items-center justify-between gap-3 border-t px-6 py-4 sm:px-8">
      <div className="flex items-center gap-2">
        {dot && ready ? <Button variant="ghost" disabled={dotAccountPending} onClick={onClose}>Done</Button>
        : <Button variant="ghost" onClick={muse ? onClose : provider ? onBack : onClose}>
          {provider && !muse && <ArrowLeft className="size-4" />}{muse ? ready ? "Close" : "Save & exit" : provider ? "Back" : "Cancel"}
        </Button>}
      </div>
      {provider && (approvalHref ? <Button asChild><Link to={approvalHref} onClick={onClose}>Review approval</Link></Button>
        : dotApprovalPending ? <Button disabled={busy} onClick={onRetry}>Refresh approval</Button>
        : museDetails ? <Button type="submit" form={detailsId} disabled={busy || !museDraft.name.trim()}>{busy ? "Preparing…" : "Continue"}</Button>
        : showLifecycle ? <Button disabled={busy || dotAccountPending} onClick={onRetry}>Check status</Button>
        : dot && ready ? dotAgentId && !dotAccountPending && <Button asChild><Link to={`/chats/${dotAgentId}`} onClick={onClose}>Message Dot</Link></Button>
        : ready ? <Button disabled={dotAccountPending} onClick={onClose}>Done</Button>
        : museAwaitingInvitation ? <Button disabled={busy} onClick={onRetry}>{busy ? "Loading setup…" : "Refresh setup"}</Button>
        : museStopPending && museAgentId ? <Button asChild><Link to={agentDetailHref(museAgentId, "runtime")} onClick={onClose}>Review in Runtime settings</Link></Button>
        : muse ? museConnection?.problem === "disconnected" || museConnection?.problem === "connection_expired" ? <Button disabled={busy} onClick={onNewPrompt}>Reconnect Muse</Button>
          : museConnection?.problem === "prompt_unavailable" ? <Button disabled={busy} onClick={onNewPrompt}>Create a new prompt</Button>
          : !museConnection?.paired && prompt ? <AgentSetupPrompt key={prompt} prompt={prompt} label="Copy setup prompt" title="Connect your Muse" agent={{ name: "Muse", icon: <Bot className="size-5" /> }} description="Send this whole prompt to your current Muse conversation." align="end" className="min-w-0 shrink" onCopied={onCopied} />
          : busy ? <Button disabled>Preparing…</Button>
          : <Button asChild><a href="https://muse.ai" target="_blank" rel="noopener noreferrer">Open Muse</a></Button>
        : dotReconnectAgentId ? <Button asChild><Link to={agentDetailHref(dotReconnectAgentId, "runtime")} onClick={onClose}>Open Runtime settings</Link></Button>
        : dotUnavailable ? <Button disabled={busy} onClick={onRetry}>Refresh connection</Button>
        : expired && dotRenewal ? <DotConnectionPrompt purpose="renew" key={JSON.stringify(dotRenewal)} target={dotRenewal} align="end" />
        : verificationTarget ? <DotConnectionPrompt purpose="manual-setup" key={`${verificationTarget.bindingId}:${verificationTarget.generation}`} target={verificationTarget} align="end" />
        : connecting ? <Button disabled aria-live="polite">
          {!connection.problem && <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          {progressLabel}
        </Button>
        : dotNeedsPrompt ? <Button disabled={busy || dotAccountPending} onClick={onNewPrompt}>Create a new prompt</Button>
        : !prompt || busy ? <Button disabled>{busy ? "Preparing…" : "Waiting for Dot…"}</Button>
        : dot ? <Button asChild><a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer">Open ChatGPT plugins</a></Button>
        : <AgentSetupPrompt
          key={preset}
          prompt={prompt}
          label="Copy invitation prompt"
          title="Invite your agent"
          description="Send this whole prompt to your agent."
          align="end"
          className="min-w-0 shrink"
          onCopied={onCopied}
        />)}
    </footer>
  </>;
}

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BoundlessSignInStart, BoundlessSignInStartRequest, BoundlessSignInStatus } from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "waiting"; start: BoundlessSignInStart }
  /** Cancelled while a poll was in flight; that poll may still save. */
  | { kind: "cancelling" }
  | { kind: "failed"; message: string; recoveryUrl?: string };

/**
 * Sign in with Boundless. Paperclip runs Boundless's device flow on the
 * server; the person approves in a Boundless tab and the new inference key
 * goes straight to the vault. This component only shows the code and waits.
 */
export function BoundlessSignIn({
  companyId,
  intent,
  disabled = false,
  reconnect = false,
  secondaryAction,
  onConnected,
}: {
  companyId: string;
  intent: BoundlessSignInStartRequest;
  disabled?: boolean;
  reconnect?: boolean;
  /** Subdued footer action on the left, such as Back or Cancel. */
  secondaryAction?: ReactNode;
  /** Receives the access settings the server saved, which are the ones sent when sign-in started. */
  onConnected: (
    result: { connectionId: string; grantId: string; method: "api_key" },
    savedIntent: BoundlessSignInStartRequest,
  ) => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const generation = useRef(0);
  /** The run whose poll request is in flight, if any. */
  const polling = useRef<number | null>(null);
  const intentRef = useRef(intent);
  intentRef.current = intent;
  const connectedRef = useRef(onConnected);
  connectedRef.current = onConnected;

  // Stop polling when the panel closes.
  useEffect(() => () => { generation.current += 1; }, []);

  /** A poll that was in flight when the person cancelled has ended without saving. */
  function settleCancel(run: number) {
    if (generation.current === run + 1) setPhase((current) => (current.kind === "cancelling" ? { kind: "idle" } : current));
  }

  // Every poll sends the settings captured when sign-in started, so the saved
  // connection matches what is reported even if the form changes meanwhile.
  async function poll(run: number, runIntent: BoundlessSignInStartRequest, sessionToken: string, interval: number) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000));
    if (run !== generation.current) return;
    let result: BoundlessSignInStatus;
    polling.current = run;
    try {
      result = await aiConnectionsApi.pollBoundlessSignIn(companyId, { ...runIntent, sessionToken });
    } catch (error) {
      if (run === generation.current) setPhase({ kind: "failed", message: describeError(error).body });
      else settleCancel(run);
      return;
    } finally {
      if (polling.current === run) polling.current = null;
    }
    // The server saved the connection, so report it even if the person
    // cancelled or closed the panel while this poll was in flight.
    if (result.status === "connected") { connectedRef.current(result, runIntent); return; }
    if (run !== generation.current) { settleCancel(run); return; }
    if (result.status === "pending") void poll(run, runIntent, result.sessionToken, result.interval);
    else setPhase({ kind: "failed", message: result.message, recoveryUrl: result.recoveryUrl });
  }

  async function signIn() {
    const run = ++generation.current;
    const runIntent = intentRef.current;
    // Open the tab during the click so the browser does not block it.
    const tab = window.open("about:blank", "_blank");
    setPhase({ kind: "starting" });
    let start: BoundlessSignInStart;
    try {
      start = await aiConnectionsApi.startBoundlessSignIn(companyId, runIntent);
    } catch (error) {
      tab?.close();
      if (run === generation.current) setPhase({ kind: "failed", message: describeError(error).body });
      return;
    }
    if (run !== generation.current) { tab?.close(); return; }
    if (tab) {
      tab.opener = null;
      tab.location.href = start.authorizeUrl;
    }
    setPhase({ kind: "waiting", start });
    void poll(run, runIntent, start.sessionToken, start.interval);
  }

  function cancel() {
    const inFlight = polling.current === generation.current;
    generation.current += 1;
    // A poll already sent can still finish the save; wait for its answer.
    setPhase(inFlight ? { kind: "cancelling" } : { kind: "idle" });
  }

  const waiting = phase.kind === "waiting" ? phase.start : null;
  return (
    <div className="space-y-4">
      {phase.kind === "idle" || phase.kind === "starting" ? (
        <p className="text-sm text-muted-foreground">
          Sign in to Boundless in a new tab and approve access. Paperclip creates an inference key on your
          Boundless account and keeps it in the vault. You never copy the key.
        </p>
      ) : null}
      {waiting && (
        <div className="space-y-3" role="status" aria-live="polite">
          <p className="text-sm">
            In the Boundless tab, sign in, check that the page shows this code, then approve{" "}
            <span className="font-medium">Boundless local setup</span>.
          </p>
          <p aria-label="Boundless sign-in code" className="font-mono text-2xl font-semibold tracking-widest">
            {waiting.userCode}
          </p>
          <p className="text-xs text-muted-foreground">
            Tab did not open?{" "}
            <a href={waiting.authorizeUrl} target="_blank" rel="noopener noreferrer" className="underline">
              Open Boundless
            </a>{" "}
            or go to{" "}
            <a href={waiting.verificationUri} target="_blank" rel="noopener noreferrer" className="underline">
              {waiting.verificationUri}
            </a>{" "}
            on any device and enter the code.
          </p>
        </div>
      )}
      {phase.kind === "failed" && (
        <div role="alert" className="space-y-1 text-sm text-destructive">
          <p>{phase.message}</p>
          {phase.recoveryUrl && (
            <a href={phase.recoveryUrl} target="_blank" rel="noopener noreferrer" className="underline">
              Open Boundless API keys
            </a>
          )}
        </div>
      )}
      <div className={cn("flex items-center gap-3", secondaryAction ? "justify-between" : "justify-end")}>
        {waiting ? (
          <Button type="button" variant="ghost" onClick={cancel}>Cancel sign-in</Button>
        ) : phase.kind === "cancelling" ? null : secondaryAction}
        <Button
          type="button"
          onClick={() => void signIn()}
          disabled={disabled || phase.kind === "starting" || phase.kind === "cancelling" || Boolean(waiting)}
        >
          {phase.kind === "cancelling"
            ? "Cancelling…"
            : phase.kind === "starting"
            ? "Opening Boundless…"
            : waiting
              ? "Waiting for approval…"
              : phase.kind === "failed"
                ? "Retry sign-in"
                : reconnect ? "Reconnect with Boundless" : "Sign in with Boundless"}
        </Button>
      </div>
    </div>
  );
}

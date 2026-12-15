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
  onConnected: (result: { connectionId: string; grantId: string; method: "api_key" }) => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const generation = useRef(0);
  const intentRef = useRef(intent);
  intentRef.current = intent;
  const connectedRef = useRef(onConnected);
  connectedRef.current = onConnected;

  // Stop polling when the panel closes.
  useEffect(() => () => { generation.current += 1; }, []);

  async function poll(run: number, sessionToken: string, interval: number) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000));
    if (run !== generation.current) return;
    let result: BoundlessSignInStatus;
    try {
      result = await aiConnectionsApi.pollBoundlessSignIn(companyId, { ...intentRef.current, sessionToken });
    } catch (error) {
      if (run === generation.current) setPhase({ kind: "failed", message: describeError(error).body });
      return;
    }
    if (run !== generation.current) return;
    if (result.status === "pending") void poll(run, result.sessionToken, result.interval);
    else if (result.status === "connected") connectedRef.current(result);
    else setPhase({ kind: "failed", message: result.message, recoveryUrl: result.recoveryUrl });
  }

  async function signIn() {
    const run = ++generation.current;
    // Open the tab during the click so the browser does not block it.
    const tab = window.open("about:blank", "_blank");
    setPhase({ kind: "starting" });
    let start: BoundlessSignInStart;
    try {
      start = await aiConnectionsApi.startBoundlessSignIn(companyId, intentRef.current);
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
    void poll(run, start.sessionToken, start.interval);
  }

  function cancel() {
    generation.current += 1;
    setPhase({ kind: "idle" });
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
        ) : secondaryAction}
        <Button
          type="button"
          onClick={() => void signIn()}
          disabled={disabled || phase.kind === "starting" || Boolean(waiting)}
        >
          {phase.kind === "starting"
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

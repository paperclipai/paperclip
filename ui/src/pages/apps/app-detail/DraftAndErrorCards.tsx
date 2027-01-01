import { useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import type { ToolConnection } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { AgentSelect, type AgentMultiSelectOption } from "@/components/AgentMultiSelect";
import { Button } from "@/components/ui/button";
import { describeError } from "@/api/errors";

export function FinishSetupCard({
  appName,
  connection,
  oauthHost,
  permissionsLoading = false,
  canSignIn,
  canRemove,
  signInUnavailableMessage,
  signInPending,
  awaitingCompletion,
  fallbackAction,
  errorMessage,
  continueHref,
  changeAuthHref,
  dedicatedAgentSelect = null,
  removing,
  onSignIn,
  onCancelWaiting,
  onRemove,
}: {
  appName: string;
  connection: ToolConnection;
  oauthHost: string | null;
  permissionsLoading?: boolean;
  canSignIn: boolean;
  canRemove: boolean;
  signInUnavailableMessage: string;
  signInPending: boolean;
  awaitingCompletion: boolean;
  fallbackAction: ReactNode;
  errorMessage: string | null;
  continueHref: string | null;
  changeAuthHref: string | null;
  dedicatedAgentSelect?: {
    agents: AgentMultiSelectOption[];
    value: string;
    onChange: (agentId: string) => void;
  } | null;
  removing: boolean;
  onSignIn: () => void;
  onCancelWaiting: () => void;
  onRemove: () => void;
}) {
  const [confirmRemove, setConfirmRemove] = useState(false);
  const isOAuth = connection.authKind === "oauth";
  const missingDedicatedAgent = Boolean(dedicatedAgentSelect && !dedicatedAgentSelect.value.trim());

  return (
    <section className="flex flex-col gap-5 rounded-2xl border border-border bg-muted/40 p-6">
      <div className="space-y-1.5">
        <h2 className="text-base font-semibold text-foreground">
          Finish connecting {appName}
        </h2>
        <p className="text-sm text-muted-foreground">
          {isOAuth
            ? oauthHost
              ? `Sign in at ${oauthHost} to connect ${appName} and load its tools for your agents.`
              : `Sign in to connect ${appName} and load its tools for your agents.`
            : `Complete setup for ${appName} to verify the server and load its tools.`}
        </p>
      </div>

      {isOAuth && dedicatedAgentSelect ? (
        <div className="space-y-1.5">
          <label htmlFor="draft-dedicated-agent" className="text-sm font-medium text-foreground">
            Agent for this connection
          </label>
          <AgentSelect
            id="draft-dedicated-agent"
            agents={dedicatedAgentSelect.agents}
            value={dedicatedAgentSelect.value}
            onChange={dedicatedAgentSelect.onChange}
            placeholder="Choose an agent…"
            emptyMessage="Create an agent before connecting a dedicated agent account."
            disabled={signInPending}
          />
          <p className="text-xs text-muted-foreground">
            This connection uses a dedicated agent identity. Choose which agent owns it before signing in.
          </p>
        </div>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          className="rounded-lg border border-(--status-task-todo)/30 bg-(--status-task-todo)/10 px-3.5 py-2.5 text-sm text-foreground"
        >
          {errorMessage}
        </div>
      ) : null}

      {awaitingCompletion ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm"
        >
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            <span>Waiting for sign-in to finish in the new tab…</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {fallbackAction}
            <Button type="button" size="sm" variant="ghost" onClick={onCancelWaiting}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {isOAuth ? (
            permissionsLoading ? (
              <Button type="button" size="sm" disabled>
                <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
                Sign in to {appName}
              </Button>
            ) : canSignIn ? (
              <Button
                type="button"
                size="sm"
                disabled={signInPending || missingDedicatedAgent}
                onClick={onSignIn}
              >
                {signInPending ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
                {signInPending ? "Opening sign-in…" : `Sign in to ${appName}`}
              </Button>
            ) : (
              <p className="text-sm text-muted-foreground">{signInUnavailableMessage}</p>
            )
          ) : continueHref ? (
            <Button size="sm" asChild>
              <Link to={continueHref}>Continue setup</Link>
            </Button>
          ) : null}

          {changeAuthHref ? (
            <Button size="sm" variant="outline" asChild>
              <Link to={changeAuthHref}>Change sign-in method</Link>
            </Button>
          ) : null}
        </div>

        {canRemove ? (
          confirmRemove ? (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={removing}
                onClick={() => setConfirmRemove(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={removing}
                onClick={onRemove}
              >
                {removing ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
                Yes, remove it
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive"
              onClick={() => setConfirmRemove(true)}
            >
              Remove
            </Button>
          )
        ) : null}
      </div>
    </section>
  );
}

export function CatalogErrorActions({
  error,
  authFailure,
  canReconnect,
  reconnectPending,
  retrying,
  changeAuthHref,
  onReconnect,
  onRetry,
}: {
  error: unknown;
  authFailure: boolean;
  canReconnect: boolean;
  reconnectPending: boolean;
  retrying: boolean;
  changeAuthHref: string | null;
  onReconnect?: () => void;
  onRetry: () => void;
}) {
  const summary = describeError(error).body;
  return (
    <section
      role="alert"
      className="flex flex-col gap-3 rounded-2xl border border-border bg-muted/40 p-5"
    >
      <div className="space-y-1">
        <h3 className="text-sm font-medium text-foreground">
          {authFailure ? "Actions are unavailable until you reconnect" : "Couldn’t load actions"}
        </h3>
        <p className="text-sm text-muted-foreground">{summary}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {authFailure && canReconnect && onReconnect ? (
          <Button type="button" size="sm" disabled={reconnectPending} onClick={onReconnect}>
            {reconnectPending ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
            {reconnectPending ? "Opening sign-in…" : "Reconnect"}
          </Button>
        ) : (
          <Button type="button" size="sm" variant="outline" disabled={retrying} onClick={onRetry}>
            {retrying ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
            Retry
          </Button>
        )}
        {changeAuthHref ? (
          <Button size="sm" variant="outline" asChild>
            <Link to={changeAuthHref}>Change sign-in method</Link>
          </Button>
        ) : null}
      </div>
    </section>
  );
}

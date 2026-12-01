import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, RefreshCw } from "lucide-react";
import type { ExternalInboxSourceStatus } from "@paperclipai/shared";
import { externalInboxApi } from "../api/externalInbox";
import { ApiError } from "../api/client";
import { useOptionalToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Input } from "./ui/input";
import { ToggleSwitch } from "./ui/toggle-switch";
import { ConnectedTextsSource } from "./ConnectedTextsSource";

/** The sources the server can sync (SYNCABLE_SOURCES in server/src/services/external-inbox/service.ts). */
export type ConnectableSource = "gmail" | "calendar" | "linear";

const SOURCES: ReadonlyArray<{ key: ConnectableSource; label: string; accountLabel: string; placeholder: string }> = [
  { key: "gmail", label: "Gmail", accountLabel: "Google account", placeholder: "you@example.com" },
  { key: "calendar", label: "Google Calendar", accountLabel: "Google account", placeholder: "you@example.com" },
  { key: "linear", label: "Linear", accountLabel: "Keychain account", placeholder: "you@example.com" },
];

/** The one command that fixes a missing sign-in or key, from the fetcher code comments. */
export function setupCommand(source: ConnectableSource, account: string) {
  const who = account.trim() || "<account>";
  return source === "linear"
    ? `security add-generic-password -s paperclip-linear -a ${who} -w`
    : `gog auth add ${who}`;
}

/** What is missing, when the last sync error says so. Null when the error is something else. */
export function missingSetup(source: ConnectableSource, lastError: string | null): string | null {
  if (!lastError) return null;
  if (source === "linear") {
    return /no linear api key/i.test(lastError) ? "No Linear API key in the Keychain for this account." : null;
  }
  if (/ENOENT|not found: gog|command not found/i.test(lastError)) return "gog isn't installed on this Mac.";
  if (/^gog .* failed/i.test(lastError) && /auth|token|credential|keyring|account|login|unauthori[sz]ed|invalid_grant/i.test(lastError)) {
    return "gog isn't signed in to this Google account.";
  }
  return null;
}

function statusLine(row: ExternalInboxSourceStatus) {
  if (!row.enabled) return "Off";
  if (row.lastError) return "Last sync failed";
  const open = `${row.openCount} open`;
  return row.lastSyncedAt ? `Connected · synced ${timeAgo(row.lastSyncedAt)} · ${open}` : "Connected · not synced yet";
}

function Command({ text }: { text: string }) {
  return (
    <code className="block overflow-x-auto whitespace-pre rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs text-foreground">
      {text}
    </code>
  );
}

export interface ConnectedSourcesPanelProps {
  sources: ExternalInboxSourceStatus[];
  loading?: boolean;
  /** Shown above the list, e.g. when only the machine's owner may connect accounts. */
  notice?: string | null;
  /** "source:account" of the toggle being saved. */
  pendingKey?: string | null;
  syncing?: boolean;
  onSetSource: (input: { source: ConnectableSource; account: string; enabled: boolean }) => void;
  onSync: () => void;
  /** Extra rows at the end of the card (Texts). */
  children?: ReactNode;
}

export function ConnectedSourcesPanel({
  sources,
  loading,
  notice,
  pendingKey,
  syncing,
  onSetSource,
  onSync,
  children,
}: ConnectedSourcesPanelProps) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const anyOn = sources.some((s) => s.enabled);

  return (
    <section className="space-y-2" aria-labelledby="connected-sources-heading">
      <div className="flex items-end gap-3 px-1">
        <div className="min-w-0 flex-1 space-y-0.5">
          <h2 id="connected-sources-heading" className="text-sm font-medium text-foreground">Connected sources</h2>
          <p className="text-xs text-muted-foreground">
            Mail, invites and Linear issues that need you show up in your Inbox. Turning one off clears its items.
          </p>
        </div>
        <Button variant="outline" size="sm" disabled={!anyOn || syncing} onClick={onSync}>
          {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          Sync now
        </Button>
      </div>

      {notice ? <p className="px-1 text-xs text-muted-foreground">{notice}</p> : null}

      <Card className="block overflow-hidden rounded-xl border-border/70 p-0">
        {SOURCES.map((def) => {
          const rows = sources.filter((s) => s.source === def.key);
          const draft = drafts[def.key] ?? "";
          return (
            <div key={def.key} className="space-y-3 border-b border-border px-5 py-4 last:border-b-0">
              <p className="text-sm font-medium text-foreground">{def.label}</p>

              {rows.map((row) => {
                const key = `${row.source}:${row.account}`;
                const missing = row.enabled ? missingSetup(def.key, row.lastError) : null;
                return (
                  <div key={key} className="space-y-2">
                    <div className="flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-foreground">{row.account}</p>
                        <p className={row.enabled && row.lastError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                          {statusLine(row)}
                        </p>
                      </div>
                      {pendingKey === key ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : null}
                      <ToggleSwitch
                        aria-label={`${def.label} ${row.account}`}
                        checked={row.enabled}
                        disabled={pendingKey === key || Boolean(notice)}
                        onCheckedChange={(enabled) => onSetSource({ source: def.key, account: row.account, enabled })}
                      />
                    </div>
                    {row.enabled && row.lastError ? (
                      <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2">
                        <p className="text-xs text-foreground">{missing ?? row.lastError}</p>
                        {missing ? (
                          <>
                            <p className="text-xs text-muted-foreground">Run this in Terminal, then Sync now:</p>
                            <Command text={setupCommand(def.key, row.account)} />
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}

              {rows.length === 0 ? (
                <form
                  className="space-y-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!draft.trim()) return;
                    onSetSource({ source: def.key, account: draft.trim(), enabled: true });
                  }}
                >
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={`${def.label} ${def.accountLabel}`}
                      placeholder={def.placeholder}
                      value={draft}
                      disabled={loading || Boolean(notice)}
                      onChange={(event) => setDrafts((d) => ({ ...d, [def.key]: event.target.value }))}
                      className="h-8 flex-1 text-sm"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      disabled={!draft.trim() || pendingKey === `${def.key}:${draft.trim()}` || Boolean(notice)}
                    >
                      Connect
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {def.key === "linear"
                      ? "Needs your Linear API key in the Keychain under this account name:"
                      : "Needs gog signed in as this Google account:"}
                  </p>
                  <Command text={setupCommand(def.key, draft)} />
                </form>
              ) : null}
            </div>
          );
        })}
        {children}
      </Card>
    </section>
  );
}

/** Live wiring for the Connected sources panel. */
export function ConnectedSources({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const key = queryKeys.externalInboxSources(companyId);
  const sources = useQuery({ queryKey: key, queryFn: () => externalInboxApi.sources(companyId) });

  const [forbidden, setForbidden] = useState(false);
  const setSource = useMutation({
    mutationFn: (input: { source: ConnectableSource; account: string; enabled: boolean }) =>
      externalInboxApi.setSource(companyId, input),
    onSuccess: (_row, input) => {
      toasts?.pushToast({ title: `${input.enabled ? "Connected" : "Disconnected"} ${input.account}`, tone: "success" });
      void queryClient.invalidateQueries({ queryKey: key });
      void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 403) setForbidden(true);
      toasts?.pushToast({ title: "Couldn't change that source", body: error instanceof Error ? error.message : undefined, tone: "error" });
    },
  });
  const sync = useMutation({
    mutationFn: () => externalInboxApi.sync(companyId),
    onSuccess: (result) => {
      queryClient.setQueryData(key, result.sources);
      void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
      const failed = result.sources.filter((s) => s.enabled && s.lastError).length;
      toasts?.pushToast(failed
        ? { title: `Synced, ${failed} with errors`, tone: "error" }
        : { title: "Synced", tone: "success" });
    },
    onError: (error) => {
      toasts?.pushToast({ title: "Sync failed", body: error instanceof Error ? error.message : undefined, tone: "error" });
    },
  });

  const pending = setSource.isPending && setSource.variables
    ? `${setSource.variables.source}:${setSource.variables.account}`
    : null;

  return (
    <ConnectedSourcesPanel
      sources={sources.data ?? []}
      loading={sources.isLoading}
      notice={forbidden ? "Only this computer's owner can connect or turn off accounts." : null}
      pendingKey={pending}
      syncing={sync.isPending}
      onSetSource={(input) => setSource.mutate(input)}
      onSync={() => sync.mutate()}
    >
      <ConnectedTextsSource companyId={companyId} />
    </ConnectedSourcesPanel>
  );
}

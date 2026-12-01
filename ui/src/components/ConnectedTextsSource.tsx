import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Loader2, RefreshCw } from "lucide-react";
import type { ExternalInboxSourceStatus } from "@paperclipai/shared";
import { externalInboxApi } from "../api/externalInbox";
import { ApiError } from "../api/client";
import { useOptionalToastActions } from "../context/ToastContext";
import { copyTextToClipboard } from "../lib/clipboard";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { ToggleSwitch } from "./ui/toggle-switch";

/**
 * Phone setup for the Android "Message487" app (F-Droid, free). It forwards
 * message notifications, so RCS and chat apps come through as well as SMS. It
 * has no way to send, and Paperclip has none either.
 */
export const TEXTS_SETUP_STEPS = [
  "On your Android phone, install \"Message487\" from F-Droid or the developer's official releases (it isn't on Google Play) and give it notification access.",
  "Add a delivery: paste the webhook URL. If it asks for a token, paste the part of the URL after /sms/.",
  "Pick the apps to forward: Messages (texts and RCS), WhatsApp, and any other chat apps. Leave the SMS source off, or each text arrives twice.",
  "Send the test message, then have someone text you. Only incoming messages arrive; sent messages and older history don't.",
] as const;

export function textsStatusLine(row: ExternalInboxSourceStatus): string {
  if (!row.enabled) return "Off";
  if (!row.webhookSet) return "On · no webhook URL yet";
  const open = `${row.openCount} open`;
  return row.lastSyncedAt ? `On · last text ${timeAgo(row.lastSyncedAt)} · ${open}` : "On · waiting for the first text";
}

function SetupSteps() {
  return (
    <ol className="list-decimal space-y-1 pl-5 text-xs text-muted-foreground">
      {TEXTS_SETUP_STEPS.map(step => <li key={step}>{step}</li>)}
    </ol>
  );
}

/** The one-time webhook URL, with Copy. */
export function TextsWebhookUrl({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2">
      <p className="text-xs font-medium text-foreground">Your webhook URL. It's shown only now, so copy it.</p>
      <div className="flex items-center gap-2">
        <code className="block min-w-0 flex-1 overflow-x-auto whitespace-pre rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs text-foreground">
          {url}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={async () => {
            try {
              await copyTextToClipboard(url);
              setCopied(true);
            } catch {
              setCopied(false);
            }
          }}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <SetupSteps />
    </div>
  );
}

export interface ConnectedTextsPanelProps {
  rows: ExternalInboxSourceStatus[];
  /** Set right after creating or regenerating; never fetched again. */
  webhookUrl: string | null;
  pending?: boolean;
  disabled?: boolean;
  onSet: (input: { account: string; enabled: boolean; regenerate?: boolean }) => void;
}

/** Texts (SMS from a phone) row inside the Connected sources card. */
export function ConnectedTextsPanel({ rows, webhookUrl, pending, disabled, onSet }: ConnectedTextsPanelProps) {
  const [draft, setDraft] = useState("Pixel");
  return (
    <div className="space-y-3 border-b border-border px-5 py-4 last:border-b-0" data-source="sms">
      <div className="space-y-0.5">
        <p className="text-sm font-medium text-foreground">Texts</p>
        <p className="text-xs text-muted-foreground">
          Messages from your phone (texts, RCS and chat apps), forwarded by an app on the phone. Read-only: you and
          your agents can read them, and nothing here can send or reply from your number.
        </p>
      </div>

      {rows.map(row => (
        <div key={row.account} className="space-y-2">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm text-foreground">{row.account}</p>
              <p className="text-xs text-muted-foreground">{textsStatusLine(row)}</p>
            </div>
            {pending ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : null}
            <ToggleSwitch
              aria-label={`Texts ${row.account}`}
              checked={row.enabled}
              disabled={pending || disabled}
              onCheckedChange={enabled => onSet({ account: row.account, enabled })}
            />
          </div>
          {row.enabled && webhookUrl ? <TextsWebhookUrl url={webhookUrl} /> : null}
          {row.enabled && !webhookUrl ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="flex-1 text-xs text-muted-foreground">
                {row.webhookSet ? "Webhook URL is set." : "No webhook URL yet."} Regenerating stops the old URL working.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || disabled}
                onClick={() => onSet({ account: row.account, enabled: true, regenerate: true })}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Regenerate
              </Button>
            </div>
          ) : null}
        </div>
      ))}

      {rows.length === 0 ? (
        <form
          className="space-y-2"
          onSubmit={event => {
            event.preventDefault();
            if (!draft.trim()) return;
            onSet({ account: draft.trim(), enabled: true });
          }}
        >
          <div className="flex items-center gap-2">
            <Input
              aria-label="Texts phone name"
              placeholder="Pixel"
              value={draft}
              disabled={disabled}
              onChange={event => setDraft(event.target.value)}
              className="h-8 flex-1 text-sm"
            />
            <Button type="submit" size="sm" disabled={!draft.trim() || pending || disabled}>
              Turn on
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Turning on makes a private webhook URL for the phone. Then:</p>
          <SetupSteps />
        </form>
      ) : null}
    </div>
  );
}

/** Live wiring for the Texts row. */
export function ConnectedTextsSource({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const key = [...queryKeys.externalInboxSources(companyId), "sms"] as const;
  const rows = useQuery({ queryKey: key, queryFn: () => externalInboxApi.smsSources(companyId) });
  const [webhookUrl, setWebhookUrl] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const set = useMutation({
    mutationFn: (input: { account: string; enabled: boolean; regenerate?: boolean }) =>
      externalInboxApi.setSms(companyId, input),
    onSuccess: (result, input) => {
      setWebhookUrl(result.webhookUrl);
      toasts?.pushToast({
        title: input.regenerate ? "New webhook URL made" : input.enabled ? "Texts on" : "Texts off",
        tone: "success",
      });
      void queryClient.invalidateQueries({ queryKey: key });
      void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
    },
    onError: error => {
      if (error instanceof ApiError && error.status === 403) setForbidden(true);
      toasts?.pushToast({ title: "Couldn't change Texts", body: error instanceof Error ? error.message : undefined, tone: "error" });
    },
  });
  return (
    <ConnectedTextsPanel
      rows={rows.data ?? []}
      webhookUrl={webhookUrl}
      pending={set.isPending}
      disabled={forbidden}
      onSet={input => set.mutate(input)}
    />
  );
}

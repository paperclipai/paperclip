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
 * Two phone apps can feed the same webhook, and running both is fine.
 * MacroDroid covers calls and sent texts; Message487 (free, F-Droid) forwards
 * message notifications, so RCS, WhatsApp and other chat apps come through.
 * Neither can send, and Paperclip has no way to either.
 */
export const TEXTS_SETUP_INTRO =
  "Use MacroDroid for calls and texts you send, and Message487 for RCS, WhatsApp and other chat apps. You can run both on one URL.";

/** Phone setup with MacroDroid on Android: one macro, five triggers. */
export const TEXTS_SETUP_STEPS = [
  "On your Android phone, install MacroDroid and let it read SMS and call logs.",
  "Make one macro with five triggers: SMS Received, SMS Sent, Call Incoming, Call Outgoing, Call Missed.",
  "Action: HTTP Request, method POST, URL: paste the webhook URL, content type application/json, body below.",
  "Save, then text or call yourself to test. Incoming texts and missed calls land in the inbox; sent texts and answered or outgoing calls are kept only as context for agents.",
] as const;

/** The single macro's body. MacroDroid fills the tags; unfilled ones are ignored. */
export const TEXTS_SINGLE_MACRO_BODY =
  '{"event":"[trigger_that_fired]","number":"[sms_number][call_number]","text":"[sms_message]","duration":"[call_duration]"}';

/** Alternative: five macros, one per trigger, each with its own body. */
export const TEXTS_FIVE_MACROS = [
  { trigger: "SMS Received", body: '{"type":"sms_in","from":"[sms_number]","text":"[sms_message]"}' },
  { trigger: "SMS Sent", body: '{"type":"sms_out","to":"[sms_number]","text":"[sms_message]"}' },
  { trigger: "Call Incoming (ended)", body: '{"type":"call_in","from":"[call_number]","duration":"[call_duration]"}' },
  { trigger: "Call Outgoing (ended)", body: '{"type":"call_out","to":"[call_number]","duration":"[call_duration]"}' },
  { trigger: "Call Missed", body: '{"type":"call_missed","from":"[call_number]"}' },
] as const;

/** Phone setup for the Android "Message487" app (F-Droid, free): incoming messages from any chat app. */
export const TEXTS_MESSAGE487_STEPS = [
  "Install \"Message487\" from F-Droid or the developer's official releases (it isn't on Google Play) and give it notification access.",
  "Add a delivery: paste the same webhook URL. If it asks for a token, paste the part of the URL after /sms/.",
  "Pick the apps to forward: Messages (for RCS), WhatsApp, and any other chat apps.",
  "Send the test message, then have someone message you. Only incoming messages arrive; sent messages and older history don't.",
] as const;

/** Shown with the Message487 steps: the one case where a message lands twice. */
export const TEXTS_DUPLICATE_NOTE =
  "An RCS text could arrive twice only if both apps are set to catch it. If MacroDroid already sends your SMS, leave Message487's SMS source off.";

export function textsStatusLine(row: ExternalInboxSourceStatus): string {
  if (!row.enabled) return "Off";
  if (!row.webhookSet) return "On · no webhook URL yet";
  const open = `${row.openCount} open`;
  return row.lastSyncedAt ? `On · last text ${timeAgo(row.lastSyncedAt)} · ${open}` : "On · waiting for the first text";
}

function MacroBody({ body }: { body: string }) {
  return (
    <code className="block overflow-x-auto whitespace-pre rounded-md bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
      {body}
    </code>
  );
}

function SetupSteps() {
  return (
    <div className="space-y-2 text-xs text-muted-foreground">
      <p>{TEXTS_SETUP_INTRO}</p>
      <p className="font-medium text-foreground">MacroDroid: calls and texts you send</p>
      <ol className="list-decimal space-y-1 pl-5">
        {TEXTS_SETUP_STEPS.map(step => <li key={step}>{step}</li>)}
      </ol>
      <MacroBody body={TEXTS_SINGLE_MACRO_BODY} />
      <details>
        <summary className="cursor-pointer">Or use five macros, one per trigger</summary>
        <ul className="mt-1 space-y-1.5">
          {TEXTS_FIVE_MACROS.map(macro => (
            <li key={macro.trigger} className="space-y-0.5">
              <p>{macro.trigger}</p>
              <MacroBody body={macro.body} />
            </li>
          ))}
        </ul>
      </details>
      <p className="font-medium text-foreground">Message487: RCS, WhatsApp and other chat apps</p>
      <ol className="list-decimal space-y-1 pl-5">
        {TEXTS_MESSAGE487_STEPS.map(step => <li key={step}>{step}</li>)}
      </ol>
      <p>{TEXTS_DUPLICATE_NOTE}</p>
    </div>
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

/** Texts (messages and calls from a phone) row inside the Connected sources card. */
export function ConnectedTextsPanel({ rows, webhookUrl, pending, disabled, onSet }: ConnectedTextsPanelProps) {
  const [draft, setDraft] = useState("Pixel");
  return (
    <div className="space-y-3 border-b border-border px-5 py-4 last:border-b-0" data-source="sms">
      <div className="space-y-0.5">
        <p className="text-sm font-medium text-foreground">Texts</p>
        <p className="text-xs text-muted-foreground">
          Texts, chat messages and calls from your phone. Incoming messages and missed calls show here; the rest is
          context for agents. Read-only: you and your agents can read them, and nothing here can send or reply from
          your number.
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

import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2 } from "lucide-react";
import type { AttentionItem, ExternalInboxActionKind } from "@paperclipai/shared";
import { externalInboxApi } from "../api/externalInbox";
import { useOptionalToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { Button } from "./ui/button";

const LABELS: Record<ExternalInboxActionKind, string> = {
  reply: "Reply",
  archive: "Archive",
  mark_read: "Mark read",
  accept: "Accept",
  decline: "Decline",
  tentative: "Maybe",
  comment: "Comment",
};

const SOURCE_LABELS: Record<string, string> = {
  gmail: "Open in Gmail",
  calendar: "Open in Calendar",
  linear: "Open in Linear",
  slack: "Open in Slack",
  agentmail: "Open in AgentMail",
};

/**
 * Buttons for an outside item (Gmail, Calendar, Linear). Every action runs only
 * when the signed-in user clicks it; a reply or comment is sent exactly as typed.
 */
export function ExternalItemActions({
  item,
  companyId,
  leading,
  onResolved,
}: {
  item: AttentionItem;
  companyId: string;
  leading?: ReactNode;
  onResolved?: () => void;
}) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const detail = item.detail?.kind === "external" ? item.detail : null;
  const [composer, setComposer] = useState<"reply" | "comment" | null>(null);
  const [body, setBody] = useState("");
  const act = useMutation({
    mutationFn: (input: { action: ExternalInboxActionKind; body?: string }) =>
      externalInboxApi.act(companyId, item.subject.id, input),
    onSuccess: (_result, input) => {
      toasts?.pushToast({ title: `${LABELS[input.action]} done`, body: item.subject.title ?? undefined, tone: "success" });
      setComposer(null);
      setBody("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
      onResolved?.();
    },
    onError: (error, input) => {
      toasts?.pushToast({
        title: `Could not ${LABELS[input.action].toLowerCase()}`,
        body: error instanceof Error ? error.message : undefined,
        tone: "error",
      });
    },
  });
  if (!detail) return null;
  const busy = act.isPending;
  const instant = detail.actions.filter(action => action !== "reply" && action !== "comment");
  const composerAction = detail.actions.find(action => action === "reply" || action === "comment") ?? null;

  return (
    <div className="flex flex-col gap-2" data-attention-actions="true">
      {detail.from || detail.snippet ? (
        <p className="text-sm text-muted-foreground">
          {[detail.from, detail.snippet].filter(Boolean).join(" · ")}
        </p>
      ) : null}
      {composer ? (
        <div className="flex flex-col gap-2">
          <textarea
            className="min-h-24 w-full rounded-md border bg-background p-2 text-sm"
            placeholder={composer === "reply" ? `Reply as ${detail.account}` : "Comment"}
            value={body}
            onChange={event => setBody(event.target.value)}
            autoFocus
          />
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { setComposer(null); setBody(""); }}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || !body.trim()}
              onClick={() => act.mutate({ action: composer, body })}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {composer === "reply" ? "Send reply" : "Post comment"}
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {leading ?? <span />}
        <div className="flex flex-wrap items-center gap-2">
          {detail.url ? (
            <Button asChild variant="outline" size="sm">
              <a href={detail.url} target="_blank" rel="noreferrer noopener">
                {SOURCE_LABELS[detail.source] ?? "Open"}
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </Button>
          ) : null}
          {instant.map(action => (
            <Button
              key={action}
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => act.mutate({ action })}
            >
              {busy && act.variables?.action === action && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {LABELS[action]}
            </Button>
          ))}
          {composerAction && !composer ? (
            <Button type="button" size="sm" disabled={busy} onClick={() => setComposer(composerAction)}>
              {LABELS[composerAction]}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

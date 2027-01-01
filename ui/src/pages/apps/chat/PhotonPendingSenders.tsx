import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, Copy, ExternalLink, MessageSquarePlus } from "lucide-react";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { useToast } from "@/context/ToastContext";
import { ANALYTICS_MASK_CLASS, ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { copyTextToClipboard } from "@/lib/clipboard";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

export const MAX_VISIBLE_PENDING_SENDERS = 10;

export function PhotonPendingSenders({
  endpointId,
  agentName,
}: {
  endpointId: string;
  agentName: string;
}) {
  const { pushToast } = useToast();
  const [confirmation, setConfirmation] = useState<{
    principalId: string;
    label: string;
    url: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setConfirmation(null);
    setCopied(false);
  }, [endpointId]);

  const principalsQuery = useQuery({
    queryKey: queryKeys.chatEndpoints.principals(endpointId),
    queryFn: () => chatEndpointsApi.listPrincipals(endpointId),
    refetchInterval: 5000,
  });
  const principalsView = useQueryView(principalsQuery);

  const createIntent = useMutation({
    mutationFn: ({ principalId }: { principalId: string; label: string }) =>
      chatEndpointsApi.createLinkIntent(endpointId, principalId),
    onSuccess: ({ confirmationUrl }, { principalId, label }) => {
      setCopied(false);
      setConfirmation({
        principalId,
        label,
        url: new URL(confirmationUrl, window.location.origin).toString(),
      });
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't create confirmation link",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const { pendingCount, visibleSenders } = useMemo(() => {
    const principals = principalsQuery.data ?? [];
    let count = 0;
    const visible: typeof principals = [];
    for (const link of principals) {
      if (link.status !== "pending") continue;
      count += 1;
      if (visible.length < MAX_VISIBLE_PENDING_SENDERS) {
        visible.push(link);
      }
    }
    return { pendingCount: count, visibleSenders: visible };
  }, [principalsQuery.data]);

  if (principalsView.kind === "error") {
    return (
      <section className="max-w-3xl" aria-label="Senders waiting to link">
        <QueryErrorState
          size="inline"
          error={principalsQuery.error}
          action="load pending Messages senders"
          onRetry={principalsView.retry}
          retrying={principalsView.isFetching}
        />
      </section>
    );
  }

  if (pendingCount === 0) return null;

  const hiddenCount = pendingCount - visibleSenders.length;

  return (
    <section
      className="max-w-3xl space-y-3 rounded-md border border-primary/40 bg-primary/5 p-4 shadow-sm"
      aria-label="Senders waiting to link"
    >
      <div className="space-y-1">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <MessageSquarePlus className="size-4 text-primary" aria-hidden="true" />
          {pendingCount === 1
            ? "1 sender waiting to link"
            : `${pendingCount} senders waiting to link`}
        </h2>
        <p className="text-sm text-muted-foreground">
          These Messages senders texted {agentName}. Create a personal confirmation link so they can sign in and start work.
        </p>
      </div>
      <div role="list" aria-label="Unlinked Messages senders" className="divide-y divide-border border-y border-border">
        {visibleSenders.map((sender) => (
          <div
            key={sender.id}
            role="listitem"
            className="flex flex-wrap items-center justify-between gap-3 py-2.5"
          >
            <div className={cn("min-w-0", ANALYTICS_MASK_CLASS)}>
              <p className="truncate text-sm font-medium">{sender.externalLabel}</p>
              <p className="text-xs text-muted-foreground">Waiting for account confirmation</p>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={createIntent.isPending}
              onClick={() =>
                createIntent.mutate({
                  principalId: sender.principalId,
                  label: sender.externalLabel,
                })
              }
            >
              {createIntent.isPending && createIntent.variables?.principalId === sender.principalId
                ? "Creating link…"
                : "Create confirmation link"}
            </Button>
          </div>
        ))}
      </div>
      {hiddenCount > 0 && (
        <p className="text-xs text-muted-foreground">
          Showing first {visibleSenders.length} of {pendingCount} pending senders. Open the Access tab to manage all senders.
        </p>
      )}
      {confirmation && (
        <div className="space-y-2 rounded-md border border-border bg-background p-3">
          <p className={cn("text-sm font-medium", ANALYTICS_MASK_CLASS)}>
            Confirm {confirmation.label}
          </p>
          <p className="text-xs text-muted-foreground">
            Open this link if this is your own number, or send it only to that person. They must sign in to Paperclip to confirm.
          </p>
          <p className={cn("break-all text-xs text-muted-foreground", ANALYTICS_NO_CAPTURE_CLASS)}>
            {confirmation.url}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void copyTextToClipboard(confirmation.url).then(
                  () => {
                    setCopied(true);
                    pushToast({ title: "Confirmation link copied", tone: "success" });
                  },
                  () =>
                    pushToast({
                      title: "Couldn't copy the link",
                      body: "Select and copy it manually.",
                      tone: "error",
                    }),
                );
              }}
            >
              {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
              {copied ? "Copied" : "Copy link"}
            </Button>
            <Button asChild size="sm">
              <a href={confirmation.url} target="_blank" rel="noreferrer">
                Open confirmation
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Copy, ExternalLink, Loader2 } from "lucide-react";
import { authApi } from "@/api/auth";
import { healthApi } from "@/api/health";
import { chatEndpointsApi, type ChatEndpoint } from "@/api/chatEndpoints";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { chatEndpointSetupPrincipalsQuery } from "@/lib/chat-endpoint-setup-query";
import { copyTextToClipboard } from "@/lib/clipboard";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { discordServerLink } from "./setup-state";

export function DiscordIdentityStep({
  endpoint,
  agentName,
  allowSkipForReconnect,
  onEndpointSaved,
  onLinkedChange,
  onConnected,
  onSaveExit,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  allowSkipForReconnect?: boolean;
  onEndpointSaved?: (next: ChatEndpoint) => void;
  onLinkedChange?: (linked: boolean) => void;
  onConnected: () => void;
  onSaveExit: () => void;
}) {
  const endpointId = endpoint.id;
  const testStartedAt = endpoint.setup?.testStartedAt;
  const client = useQueryClient();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);

  const session = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: authApi.getSession,
  });
  const sessionView = useQueryView(session);
  const health = useQuery({
    queryKey: queryKeys.health,
    queryFn: healthApi.get,
  });
  const healthView = useQueryView(health);
  const local = health.data?.deploymentMode === "local_trusted";
  const userId = local ? "local-board" : session.data?.user.id;
  const userLabel = local
    ? "Local Board"
    : session.data?.user.name || session.data?.user.email;

  const identities = useQuery(
    chatEndpointSetupPrincipalsQuery(endpointId, {
      currentUserId: userId,
      pollWhileUnlinked: true,
    }),
  );
  const identitiesView = useQueryView(identities);

  const allIdentities = identities.data ?? [];
  const linkedToMe = allIdentities.some(
    (identity) =>
      identity.status === "linked" && identity.paperclipUserId === userId,
  );
  const candidates = allIdentities.filter(
    (identity) =>
      (identity.status === "linked" && identity.paperclipUserId === userId) ||
      (identity.lastConnectAt &&
        (!testStartedAt ||
          Date.parse(identity.lastConnectAt) >= Date.parse(testStartedAt))),
  );

  useEffect(() => {
    onLinkedChange?.(linkedToMe);
  }, [linkedToMe, onLinkedChange]);

  const connectCommand = "/paperclip connect";

  const link = useMutation({
    mutationFn: async (principalId: string) => {
      const { confirmationUrl } = await chatEndpointsApi.createLinkIntent(
        endpointId,
        principalId,
      );
      const token = new URL(
        confirmationUrl,
        window.location.origin,
      ).searchParams.get("token");
      if (!token) {
        throw new Error(
          "Could not create the account confirmation. Try again.",
        );
      }
      await chatEndpointsApi.confirmIdentityLink(token);
      const refreshed = await chatEndpointsApi.get(endpointId);
      onEndpointSaved?.(refreshed);
    },
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: queryKeys.chatEndpoints.principals(endpointId),
      }),
  });

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold">Connect your Discord account</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Run <code className="font-mono">{connectCommand}</code> in any channel
          in{" "}
          <strong>{endpoint.providerAccountLabel ?? "your Discord server"}</strong>{" "}
          or in a direct message with <strong>{agentName}</strong>. This
          identifies your account without starting agent work.
        </p>
      </div>

      <div>
        <Button asChild variant="outline">
          <a
            href={discordServerLink(endpoint.providerAccountId)}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open Discord
            <ExternalLink className="size-4" />
          </a>
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
        <code className="font-mono text-sm">{connectCommand}</code>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            void copyTextToClipboard(connectCommand).then(
              () => {
                setCopied(true);
                setCopyError(false);
              },
              () => setCopyError(true),
            );
          }}
        >
          <Copy className="size-4" />
          {copied ? "Copied" : "Copy command"}
        </Button>
      </div>
      {copyError && (
        <p role="alert" className="text-sm text-destructive">
          Couldn&apos;t copy the command. Select and copy it above.
        </p>
      )}

      {identitiesView.kind === "error" ? (
        <p role="alert" className="text-sm text-destructive">
          Couldn&apos;t check for your Discord account. We&apos;ll keep trying.
        </p>
      ) : candidates.length === 0 ? (
        <p
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Loader2 className="size-4 animate-spin" />
          Waiting for <code className="font-mono">{connectCommand}</code> in
          Discord…
        </p>
      ) : (
        <div
          className={cn(
            "space-y-3 rounded-lg border p-4",
            linkedToMe
              ? "border-(--status-task-done)/30 bg-(--status-task-done)/10"
              : "border-(--status-task-todo)/30 bg-(--status-task-todo)/10",
          )}
        >
          {candidates.map((identity) => {
            const isMine =
              identity.status === "linked" &&
              identity.paperclipUserId === userId;
            return (
              <div
                key={identity.principalId}
                className="flex flex-wrap items-center justify-between gap-3"
              >
                <div className={cn("min-w-0", ANALYTICS_MASK_CLASS)}>
                  <p className="flex items-center gap-2 text-sm font-medium">
                    {isMine && (
                      <CheckCircle2 className="size-4 shrink-0 text-(--status-task-done)" />
                    )}
                    <span>{identity.externalLabel}</span>
                    {identity.externalDetail && (
                      <span className="text-muted-foreground">
                        {identity.externalDetail}
                      </span>
                    )}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {isMine
                      ? `Connected to ${userLabel ?? "your Paperclip account"}. Future Discord messages use your current Paperclip permissions.`
                      : `Detected from /paperclip connect. Confirm to link with ${userLabel ?? "your Paperclip account"}.`}
                  </p>
                </div>
                {!isMine && (
                  <Button
                    size="sm"
                    disabled={
                      link.isPending ||
                      sessionView.kind === "error" ||
                      healthView.kind === "error"
                    }
                    onClick={() => link.mutate(identity.principalId)}
                  >
                    {link.isPending && (
                      <Loader2 className="size-4 animate-spin" />
                    )}
                    This is my Discord account
                  </Button>
                )}
              </div>
            );
          })}
          {link.error && (
            <p role="alert" className="text-sm text-destructive">
              Couldn&apos;t confirm that Discord account. Try again or use the
              private link from Discord&apos;s reply.
            </p>
          )}
        </div>
      )}

      <SetupWizardFooter onSaveExit={onSaveExit}>
        {allowSkipForReconnect && !linkedToMe && (
          <Button variant="outline" onClick={onConnected}>
            Skip for now
          </Button>
        )}
        <Button
          disabled={!linkedToMe && !allowSkipForReconnect}
          onClick={onConnected}
        >
          Continue
        </Button>
      </SetupWizardFooter>
    </div>
  );
}

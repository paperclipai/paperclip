import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { chatEndpointsApi, type ChatEndpoint } from "@/api/chatEndpoints";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useToast } from "@/context/ToastContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { discordServerLink } from "./setup-state";

export function DiscordSettingsSection({
  endpoint,
  agentName,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
}) {
  const { pushToast } = useToast();
  const [mentionCopied, setMentionCopied] = useState(false);
  const [connectCopied, setConnectCopied] = useState(false);

  const cleanBotHandle =
    endpoint.botUsername?.replace(/^@/, "").trim() || agentName;
  const channelMention = `@${cleanBotHandle} <request>`;
  const connectCommand = "/paperclip connect";

  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">Start a conversation in Discord</h2>
      <div className="space-y-3 rounded-lg border border-border p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">
              Channel starter
            </p>
            <code className="font-mono text-sm">{channelMention}</code>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyTextToClipboard(channelMention).then(
                () => setMentionCopied(true),
                () =>
                  pushToast({ title: "Couldn't copy mention", tone: "error" }),
              );
            }}
          >
            {mentionCopied ? (
              <Check className="size-4" />
            ) : (
              <Copy className="size-4" />
            )}
            {mentionCopied ? "Copied" : "Copy mention"}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">
              Account linking command
            </p>
            <code className="font-mono text-sm">{connectCommand}</code>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyTextToClipboard(connectCommand).then(
                () => setConnectCopied(true),
                () =>
                  pushToast({ title: "Couldn't copy command", tone: "error" }),
              );
            }}
          >
            {connectCopied ? (
              <Check className="size-4" />
            ) : (
              <Copy className="size-4" />
            )}
            {connectCopied ? "Copied" : "Copy command"}
          </Button>
        </div>

        <p className="text-xs text-muted-foreground">
          Pick <strong>@{cleanBotHandle}</strong> from Discord&apos;s{" "}
          <code className="font-mono">@mention</code> suggestions in an enabled
          channel. Paperclip creates a thread for each task; replies inside that
          thread continue the same Paperclip task automatically.
        </p>
      </div>
    </div>
  );
}

export function DiscordAvatarSettings({
  endpoint,
  avatarUrl,
  onEndpointSaved,
}: {
  endpoint: ChatEndpoint;
  avatarUrl?: string | null;
  onEndpointSaved: (next: ChatEndpoint) => void;
}) {
  const [open, setOpen] = useState(false);
  const { pushToast } = useToast();

  const syncAvatar = useMutation({
    mutationFn: () => chatEndpointsApi.syncDiscordAvatar(endpoint.id),
    onSuccess: (next) => {
      onEndpointSaved(next);
      pushToast({
        title: "Discord bot avatar synced",
        body: `Updated ${endpoint.assignedAgentName}'s avatar in Discord.`,
      });
    },
    onError: (error) => {
      pushToast({
        title: "Couldn't sync Discord avatar",
        body: describeError(error).body,
        tone: "error",
      });
    },
  });

  const syncedAt = endpoint.setup?.avatarSyncedAt;
  const syncedLabel = syncedAt
    ? `Last synced ${new Date(syncedAt).toLocaleString()}`
    : "Paperclip automatically syncs this avatar when you connect the bot.";

  return (
    <div className="rounded-lg border border-border p-4 space-y-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex w-full items-center justify-between gap-3 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div>
          <p className="text-sm font-semibold">Agent avatar</p>
          <p className="text-xs text-muted-foreground">
            Re-sync {endpoint.assignedAgentName}&apos;s avatar to Discord or
            download the 512×512 PNG.
          </p>
        </div>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open && (
        <div className="flex flex-wrap items-center gap-4 pt-1">
          {avatarUrl && (
            <img
              src={avatarUrl}
              alt={`${endpoint.assignedAgentName} avatar`}
              className="size-16 rounded-full border border-border bg-muted object-cover"
            />
          )}
          <div className="min-w-0 flex-1 space-y-2">
            <p className="text-xs text-muted-foreground">{syncedLabel}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={syncAvatar.isPending}
                onClick={() => syncAvatar.mutate()}
              >
                {syncAvatar.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
                Sync avatar to Discord
              </Button>
              <Button asChild size="sm" variant="ghost">
                <a
                  href={chatEndpointsApi.discordAvatarDownloadUrl(endpoint.id)}
                  download
                >
                  <Download className="size-3.5" />
                  Download 512×512 PNG
                </a>
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function DiscordInviteDialog({
  assignedAgentName,
  providerAccountId,
  providerAccountLabel,
}: {
  assignedAgentName: string;
  providerAccountId?: string | null;
  providerAccountLabel?: string | null;
}) {
  const { pushToast } = useToast();
  const [commandCopied, setCommandCopied] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);

  const connectCommand = "/paperclip connect";
  const serverUrl = discordServerLink(providerAccountId);
  const serverLabel = providerAccountLabel ?? "our Discord server";
  const inviteText = `Talk to ${assignedAgentName} in Discord: run /paperclip connect in ${serverLabel} (${serverUrl}) or in a DM with the bot, then open the private link and sign in to Paperclip to confirm your account. If you're new to the organization, request access for an admin to approve.`;

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button>Invite people</Button>
      </DialogTrigger>
      <DialogContent className={ANALYTICS_MASK_CLASS}>
        <DialogHeader>
          <DialogTitle>
            Invite people to talk to {assignedAgentName}
          </DialogTitle>
          <DialogDescription>
            Share these instructions with someone in your Discord server.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <ol className="list-decimal space-y-3 pl-5">
            <li>
              In{" "}
              <a
                href={serverUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                {serverLabel} <ExternalLink className="inline size-3" />
              </a>{" "}
              (or a DM with <strong>{assignedAgentName}</strong>), run{" "}
              <code className="font-mono">{connectCommand}</code>.
            </li>
            <li>
              Open the bot&apos;s private ephemeral link and sign in to
              Paperclip to confirm your Discord account.
            </li>
            <li>
              If you&apos;re new to this organization, request access and wait
              for an admin to approve.
            </li>
          </ol>
          <p className="text-muted-foreground">
            The confirmation link is personal and expires after 15 minutes.
          </p>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button
              variant="ghost"
              onClick={() => {
                void copyTextToClipboard(connectCommand).then(
                  () => setCommandCopied(true),
                  () =>
                    pushToast({
                      title: "Couldn't copy command",
                      tone: "error",
                    }),
                );
              }}
            >
              {commandCopied ? (
                <Check className="size-4" />
              ) : (
                <Copy className="size-4" />
              )}
              {commandCopied ? "Copied" : "Copy command"}
            </Button>
            <Button
              onClick={() => {
                void copyTextToClipboard(inviteText).then(
                  () => setInviteCopied(true),
                  () =>
                    pushToast({
                      title: "Couldn't copy invitation",
                      tone: "error",
                    }),
                );
              }}
            >
              {inviteCopied ? (
                <Check className="size-4" />
              ) : (
                <Copy className="size-4" />
              )}
              {inviteCopied ? "Invitation copied" : "Copy invitation"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

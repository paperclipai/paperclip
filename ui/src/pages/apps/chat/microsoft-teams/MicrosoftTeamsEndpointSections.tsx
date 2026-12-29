import { useState } from "react";
import { Check, ChevronDown, Copy, ExternalLink } from "lucide-react";
import type { ChatEndpoint } from "@/api/chatEndpoints";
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
import { MicrosoftTeamsPackageCard } from "./MicrosoftTeamsPackageStep";

export function MicrosoftTeamsSettingsSection({
  agentName,
}: {
  agentName: string;
}) {
  const { pushToast } = useToast();
  const [mentionCopied, setMentionCopied] = useState(false);

  const channelMention = `@${agentName} <request>`;

  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">
        Start a conversation in Microsoft Teams
      </h2>
      <div className="space-y-3 rounded-lg border border-border p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">
              Personal chat
            </p>
            <a
              href="https://teams.microsoft.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium underline underline-offset-4"
            >
              Open {agentName} in Microsoft Teams
              <ExternalLink className="size-3.5" />
            </a>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">
              Channel or group chat starter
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
        <p className="text-xs text-muted-foreground">
          Select <strong>@{agentName}</strong> from Teams&apos;{" "}
          <code className="font-mono">@mention</code> suggestions when starting
          a new post in an enabled channel; replies in that thread continue the
          same Paperclip task automatically.
        </p>
      </div>
    </div>
  );
}

export function MicrosoftTeamsPackageSettings({
  endpoint,
  avatarUrl,
  onEndpointSaved,
}: {
  endpoint: ChatEndpoint;
  avatarUrl?: string | null;
  onEndpointSaved: (next: ChatEndpoint) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="rounded-lg border border-border p-4 space-y-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex w-full items-center justify-between gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
      >
        <div>
          <p className="text-sm font-semibold">Teams app package (.zip)</p>
          <p className="text-xs text-muted-foreground">
            Re-download the custom Teams app bundle after updating{" "}
            {endpoint.assignedAgentName}&apos;s avatar, name, or descriptions.
          </p>
        </div>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open ? (
        <div className="pt-1">
          <MicrosoftTeamsPackageCard
            endpoint={endpoint}
            agentName={endpoint.assignedAgentName}
            avatarUrl={avatarUrl}
            onEndpointSaved={onEndpointSaved}
          />
        </div>
      ) : null}
    </div>
  );
}

export function MicrosoftTeamsInviteDialog({
  assignedAgentName,
}: {
  assignedAgentName: string;
}) {
  const { pushToast } = useToast();
  const [commandCopied, setCommandCopied] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);

  const connectCommand = "/connect";
  const inviteText = `Talk to ${assignedAgentName} in Microsoft Teams: open ${assignedAgentName} in Microsoft Teams (https://teams.microsoft.com/) and send /connect in a direct message, then open the bot's private link and sign in to Paperclip to confirm your account. If you're new to the organization, request access for an admin to approve.`;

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
            Share these instructions with someone in your Microsoft Teams
            organization.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <ol className="list-decimal space-y-3 pl-5">
            <li>
              Open <strong>{assignedAgentName}</strong> in{" "}
              <a
                href="https://teams.microsoft.com/"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                Microsoft Teams
              </a>{" "}
              and send <code className="font-mono">/connect</code> in a direct
              message.
            </li>
            <li>
              Open the bot&apos;s private link and sign in to Paperclip to
              confirm your Microsoft Teams account.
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

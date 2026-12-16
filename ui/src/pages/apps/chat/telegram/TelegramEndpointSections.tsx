import { useState } from "react";
import { Check, Copy } from "lucide-react";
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
import { telegramBotLink } from "./setup-state";

export function TelegramSettingsSection({
  botUsername,
  telegramTransport,
}: {
  botUsername: string | null | undefined;
  telegramTransport?: string | null;
}) {
  const { pushToast } = useToast();
  const [linkCopied, setLinkCopied] = useState(false);
  const [commandCopied, setCommandCopied] = useState(false);

  const cleanUsername = botUsername?.replace(/^@/, "") ?? "bot_username";
  const dmUrl = telegramBotLink(botUsername);
  const groupCommand = `/task@${cleanUsername} <request>`;

  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">Start a conversation in Telegram</h2>
      <div className="space-y-3 rounded-lg border border-border p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">
              Direct message link
            </p>
            <a
              href={dmUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="break-all font-mono text-sm underline underline-offset-4"
            >
              {dmUrl}
            </a>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyTextToClipboard(dmUrl).then(
                () => setLinkCopied(true),
                () => pushToast({ title: "Couldn't copy link", tone: "error" }),
              );
            }}
          >
            {linkCopied ? <Check className="size-4" /> : <Copy className="size-4" />}
            {linkCopied ? "Copied" : "Copy link"}
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">
              Group or forum trigger
            </p>
            <code className="font-mono text-sm">{groupCommand}</code>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyTextToClipboard(groupCommand).then(
                () => setCommandCopied(true),
                () =>
                  pushToast({ title: "Couldn't copy command", tone: "error" }),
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
        </div>
        <p className="text-xs text-muted-foreground">
          Telegram&apos;s default privacy mode does not deliver ordinary
          mentions in groups. Start or continue group work with{" "}
          <code className="font-mono">/task@{cleanUsername}</code> or reply
          directly to a bot message.
          {telegramTransport === "long_polling"
            ? " Connected via local long-polling."
            : ""}
        </p>
      </div>
    </div>
  );
}

export function TelegramInviteDialog({
  assignedAgentName,
  botUsername,
}: {
  assignedAgentName: string;
  botUsername: string | null | undefined;
}) {
  const { pushToast } = useToast();
  const [linkCopied, setLinkCopied] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);

  const cleanUsername = botUsername?.replace(/^@/, "") ?? "your_bot";
  const connectDeepLink = telegramBotLink(botUsername, "connect");
  const inviteText = `Talk to ${assignedAgentName} in Telegram: ${connectDeepLink}\nTap Start (or send /connect in a direct message with @${cleanUsername}), then open the bot's private link and sign in to Paperclip to confirm your account. If you're new to the organization, request access for an admin to approve.`;

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button>Invite people</Button>
      </DialogTrigger>
      <DialogContent className={ANALYTICS_MASK_CLASS}>
        <DialogHeader>
          <DialogTitle>Invite people to talk to {assignedAgentName}</DialogTitle>
          <DialogDescription>
            Share these instructions with someone on Telegram.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <ol className="list-decimal space-y-3 pl-5">
            <li>
              Open{" "}
              <a
                href={connectDeepLink}
                target="_blank"
                rel="noopener noreferrer"
                className="break-all font-mono underline underline-offset-4"
              >
                {connectDeepLink}
              </a>{" "}
              and tap <strong>Start</strong> (or send{" "}
              <code className="font-mono">/connect</code> in a direct message
              with <code className="font-mono">@{cleanUsername}</code>).
            </li>
            <li>
              Open the bot&apos;s private link and sign in to Paperclip to
              confirm your Telegram account.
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
                void copyTextToClipboard(connectDeepLink).then(
                  () => setLinkCopied(true),
                  () =>
                    pushToast({ title: "Couldn't copy link", tone: "error" }),
                );
              }}
            >
              {linkCopied ? (
                <Check className="size-4" />
              ) : (
                <Copy className="size-4" />
              )}
              {linkCopied ? "Copied" : "Copy link"}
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

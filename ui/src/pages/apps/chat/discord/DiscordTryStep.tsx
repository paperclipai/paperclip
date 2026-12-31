import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Copy, ExternalLink, Loader2 } from "lucide-react";
import { type ChatEndpoint } from "@/api/chatEndpoints";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { chatEndpointSetupTestStatusQuery } from "@/lib/chat-endpoint-setup-query";
import { copyTextToClipboard } from "@/lib/clipboard";
import { discordServerLink } from "./setup-state";

export function DiscordTryStep({
  endpoint,
  agentName,
  identityReady,
  finishing,
  onFinish,
  onSaveExit,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  identityReady: boolean;
  finishing: boolean;
  onFinish: () => void;
  onSaveExit: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const setupAlreadyComplete =
    endpoint.setup?.step === "complete" && endpoint.status === "active";

  const testStatusQuery = useQuery(
    chatEndpointSetupTestStatusQuery(endpoint.id, {
      enabled: Boolean(endpoint.id && identityReady && !setupAlreadyComplete),
    }),
  );

  const cleanBotHandle =
    endpoint.botUsername?.replace(/^@/, "").trim() || agentName;
  const starterMessage = `@${cleanBotHandle} you there?`;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold">Try {agentName} in Discord</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Optional. Mention your bot in an enabled channel or send a direct
          message to see it reply, or click <strong>Done</strong> to finish
          setup now.
        </p>
      </div>

      <ol className="list-decimal space-y-3 pl-5 text-sm">
        <li>
          <a
            href={discordServerLink(endpoint.providerAccountId)}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-4"
          >
            Open{" "}
            {endpoint.providerAccountLabel
              ? endpoint.providerAccountLabel
              : "Discord"}{" "}
            <ExternalLink className="inline size-3" />
          </a>{" "}
          and go to an enabled channel (or a direct message with the bot).
        </li>
        <li>
          Type <code className="font-mono">@{cleanBotHandle}</code>, pick the
          bot from Discord&apos;s <code className="font-mono">@mention</code>{" "}
          suggestions, and send:
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
            <code className="font-mono text-sm">{starterMessage}</code>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                void copyTextToClipboard(starterMessage).then(
                  () => {
                    setCopied(true);
                    setCopyError(false);
                  },
                  () => setCopyError(true),
                );
              }}
            >
              <Copy className="size-4" />
              {copied ? "Copied" : "Copy message"}
            </Button>
          </div>
          {copyError && (
            <p role="alert" className="mt-1 text-sm text-destructive">
              Couldn&apos;t copy the message. Select and copy it above.
            </p>
          )}
        </li>
        <li>
          In server channels, Paperclip creates a thread for the task — continue
          replying inside that thread without needing to re-mention the bot.
        </li>
      </ol>

      {setupAlreadyComplete || testStatusQuery.data?.messageReceivedAt ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-(--status-task-done)/30 bg-(--status-task-done)/10 p-3 text-sm"
        >
          <CheckCircle2 className="size-4 shrink-0 text-(--status-task-done)" />
          <span>
            {setupAlreadyComplete
              ? "This Discord connection is active and ready to use."
              : "Message received from your Discord account. Your connection is working."}
          </span>
        </div>
      ) : !identityReady ? (
        <p
          role="status"
          className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground"
        >
          Live message detection is skipped because your personal Discord
          account is not linked. You can finish setup now, or go back to link
          your Discord account.
        </p>
      ) : (
        <p
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Loader2 className="size-4 animate-spin" />
          Listening for your first Discord message… (you can finish setup at any
          time)
        </p>
      )}

      <SetupWizardFooter disabled={finishing} onSaveExit={onSaveExit}>
        <Button disabled={finishing} onClick={onFinish}>
          {finishing && <Loader2 className="size-4 animate-spin" />}
          Done
        </Button>
      </SetupWizardFooter>
    </div>
  );
}

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Copy, ExternalLink, Loader2 } from "lucide-react";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { chatEndpointSetupTestStatusQuery } from "@/lib/chat-endpoint-setup-query";
import { copyTextToClipboard } from "@/lib/clipboard";

export function MicrosoftTeamsTryStep({
  endpoint,
  agentName,
  identityReady,
  isFinishing,
  onFinish,
  onSaveExit,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  identityReady: boolean;
  isFinishing: boolean;
  onFinish: () => void;
  onSaveExit: () => void;
}) {
  const [starterCopied, setStarterCopied] = useState(false);
  const [starterCopyError, setStarterCopyError] = useState(false);

  const setupAlreadyComplete =
    endpoint.setup?.step === "complete" && endpoint.status === "active";

  const testStatusQuery = useQuery(
    chatEndpointSetupTestStatusQuery(endpoint.id, {
      enabled: Boolean(endpoint.id && identityReady && !setupAlreadyComplete),
    }),
  );

  const starterMessage = `Hi ${agentName}, can you confirm you received this?`;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold">
          Try {agentName} in Microsoft Teams
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Optional. Send a quick message in Microsoft Teams to see your agent
          reply, or finish setup now.
        </p>
      </div>

      <ol className="list-decimal space-y-3 pl-5 text-sm">
        <li>
          <a
            href={endpoint.setup?.providerUrl ?? "https://teams.microsoft.com/"}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-4"
          >
            Open Microsoft Teams <ExternalLink className="inline size-3" />
          </a>{" "}
          and open your direct message with <strong>{agentName}</strong>.
        </li>
        <li>
          Send a message:
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
            <code className="text-sm">{starterMessage}</code>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                void copyTextToClipboard(starterMessage).then(
                  () => {
                    setStarterCopied(true);
                    setStarterCopyError(false);
                  },
                  () => setStarterCopyError(true),
                );
              }}
            >
              <Copy className="size-4" />
              {starterCopied ? "Copied" : "Copy message"}
            </Button>
          </div>
          {starterCopyError ? (
            <p role="alert" className="mt-1 text-sm text-destructive">
              Couldn&apos;t copy the message. Select and copy it above.
            </p>
          ) : null}
        </li>
        <li>
          To talk in a team channel later, install the app in that team, enable
          the channel under <strong>Allowed Channels</strong>, and select{" "}
          <strong>@{agentName}</strong> from Teams&apos;{" "}
          <code className="font-mono">@mention</code> suggestions when starting
          a new post.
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
              ? "This Microsoft Teams connection is active and ready to use."
              : "Message received from your Microsoft Teams account. Your connection is working."}
          </span>
        </div>
      ) : (
        <p
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Loader2 className="size-4 animate-spin" />
          Listening for your first Microsoft Teams message… (you can finish
          setup at any time)
        </p>
      )}

      <SetupWizardFooter disabled={isFinishing} onSaveExit={onSaveExit}>
        <Button
          disabled={
            isFinishing ||
            (!setupAlreadyComplete && !endpoint.setup?.webhookVerifiedAt)
          }
          onClick={onFinish}
        >
          {isFinishing && <Loader2 className="size-4 animate-spin" />}
          Finish setup
        </Button>
      </SetupWizardFooter>
    </div>
  );
}

import { AlertTriangle, CircleHelp, ExternalLink, Loader2 } from "lucide-react";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import {
  discordBotInstallUrl,
  validateDiscordApplicationId,
  validateDiscordBotToken,
  validateDiscordGuildId,
} from "./setup-state";

export function DiscordCredentialsStep({
  endpoint,
  agentName,
  repairing,
  applicationId,
  botToken,
  guildId,
  setupError,
  submitting,
  onApplicationIdChange,
  onBotTokenChange,
  onGuildIdChange,
  onSubmit,
  onContinueWithSaved,
  onSaveExit,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  repairing: boolean;
  applicationId: string;
  botToken: string;
  guildId: string;
  setupError: string | null;
  submitting: boolean;
  onApplicationIdChange: (value: string) => void;
  onBotTokenChange: (value: string) => void;
  onGuildIdChange: (value: string) => void;
  onSubmit: () => void;
  onContinueWithSaved: () => void;
  onSaveExit: () => void;
}) {
  const credentialsSaved = Boolean(
    endpoint.setup?.botTokenConfigured ??
      (endpoint.botExternalId && endpoint.providerAccountId),
  );
  const appIdValidation = validateDiscordApplicationId(applicationId);
  const guildIdValidation = validateDiscordGuildId(guildId);
  const tokenValidation = validateDiscordBotToken(botToken);
  const effectiveAppId = applicationId.trim() || endpoint.botExternalId || "";
  const effectiveGuildId = guildId.trim() || endpoint.providerAccountId || "";
  const installUrl = discordBotInstallUrl(effectiveAppId, effectiveGuildId);

  const hasDirtyInputs = Boolean(
    botToken.trim() ||
      (applicationId.trim() && applicationId.trim() !== (endpoint.botExternalId ?? "")) ||
      (guildId.trim() && guildId.trim() !== (endpoint.providerAccountId ?? "")),
  );
  const canContinueWithSaved =
    !repairing && credentialsSaved && !hasDirtyInputs;

  const hasValidationError = Boolean(
    appIdValidation.error || guildIdValidation.error || tokenValidation.error,
  );
  const missingRequired =
    !credentialsSaved &&
    (!appIdValidation.valid || !guildIdValidation.valid || !tokenValidation.valid);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold">
          {repairing
            ? `Reconnect ${agentName} in Discord`
            : `Create & install a Discord bot for ${agentName}`}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {repairing
            ? "Reconnect verifies this same Discord application and server installation. It does not add or remove the bot from the server. Leave the token blank to reuse the saved credential."
            : "Create one dedicated Discord application in the Discord Developer Portal, enable Message Content Intent, and install it into your server."}
        </p>
      </div>

      <div
        role="status"
        className="flex items-start gap-3 rounded-lg border border-(--status-task-todo)/30 bg-(--status-task-todo)/10 p-3.5 text-sm"
      >
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-(--status-task-todo)" />
        <div className="space-y-1">
          <p className="font-medium">
            Enable Message Content Intent in the Bot tab
          </p>
          <p className="text-muted-foreground">
            Paperclip connects over Discord&apos;s Gateway (no public webhook
            URL required), and Discord requires{" "}
            <strong className="text-foreground">Message Content Intent</strong>{" "}
            to be turned on under{" "}
            <strong className="text-foreground">
              Bot → Privileged Gateway Intents
            </strong>{" "}
            before the bot can read messages.
          </p>
        </div>
      </div>

      {setupError && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive"
        >
          <p className="font-medium">Connection failed</p>
          <p className="mt-1">{setupError}</p>
        </div>
      )}

      <div className="space-y-6">
        <div className="space-y-2.5">
          <ol className="list-decimal space-y-1.5 pl-5 text-sm">
            <li>
              <a
                href="https://discord.com/developers/applications"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                Open the Discord Developer Portal{" "}
                <ExternalLink className="inline size-3" />
              </a>{" "}
              and click <strong>New Application</strong> named{" "}
              <strong>{agentName}</strong> (or choose its existing application).
            </li>
            <li>
              In <strong>General Information</strong>, copy the{" "}
              <strong>Application ID</strong> and paste it below.
            </li>
          </ol>

          <div className="flex items-center gap-1.5">
            <label
              htmlFor="discord-application-id"
              className="text-sm font-medium"
            >
              Application ID
            </label>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="How to find Discord Application ID"
                  className="inline-flex rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <CircleHelp className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent
                className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
              >
                Found in Discord Developer Portal → General Information →
                Application ID. It is a 17–20 digit number (not the Public Key).
              </TooltipContent>
            </Tooltip>
          </div>
          <Input
            id="discord-application-id"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="123456789012345678"
            value={applicationId}
            aria-invalid={Boolean(appIdValidation.error) || undefined}
            aria-describedby={
              appIdValidation.error ? "discord-application-id-error" : undefined
            }
            onChange={(event) => onApplicationIdChange(event.target.value)}
          />
          {appIdValidation.error && (
            <p
              id="discord-application-id-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {appIdValidation.error}
            </p>
          )}
        </div>

        <div className="space-y-2.5">
          <ol className="list-decimal space-y-1.5 pl-5 text-sm">
            <li>
              <a
                href="https://discord.com/developers/applications"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                Open the Discord Developer Portal{" "}
                <ExternalLink className="inline size-3" />
              </a>{" "}
              and choose <strong>{agentName}</strong>.
            </li>
            <li>
              Open the <strong>Bot</strong> tab, turn on{" "}
              <strong>Message Content Intent</strong> under Privileged Gateway
              Intents, and save changes.
            </li>
            <li>
              Click <strong>Reset Token</strong>, copy the{" "}
              <strong>Bot Token</strong>, and paste it below.
            </li>
          </ol>

          <div className="flex items-center gap-1.5">
            <label htmlFor="discord-bot-token" className="text-sm font-medium">
              Bot token
            </label>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="How to find Discord Bot token"
                  className="inline-flex rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <CircleHelp className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent
                className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
              >
                Found in Developer Portal → Bot → Reset Token. It has three
                dot-separated parts (not the Public Key or OAuth2 Client
                Secret).
              </TooltipContent>
            </Tooltip>
          </div>
          <Input
            id="discord-bot-token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            className={ANALYTICS_MASK_CLASS}
            placeholder={
              credentialsSaved
                ? "Saved — leave blank to keep"
                : "Paste the Bot Token from the Bot tab"
            }
            value={botToken}
            aria-invalid={Boolean(tokenValidation.error) || undefined}
            aria-describedby={
              tokenValidation.error ? "discord-bot-token-error" : undefined
            }
            onChange={(event) => onBotTokenChange(event.target.value)}
          />
          {tokenValidation.error && (
            <p
              id="discord-bot-token-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {tokenValidation.error}
            </p>
          )}
        </div>

        <div className="space-y-2.5">
          <ol className="list-decimal space-y-1.5 pl-5 text-sm">
            <li>
              In Discord, open <strong>User Settings → Advanced</strong> and
              turn on <strong>Developer Mode</strong>.
            </li>
            <li>
              Right-click your server icon in the left sidebar, choose{" "}
              <strong>Copy Server ID</strong>, and paste it below.
            </li>
          </ol>

          <div className="flex items-center gap-1.5">
            <label htmlFor="discord-server-id" className="text-sm font-medium">
              Server ID
            </label>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="How to find Discord Server ID"
                  className="inline-flex rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <CircleHelp className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent
                className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
              >
                Turn on Developer Mode in Discord User Settings → Advanced,
                right-click your server icon, and select Copy Server ID.
              </TooltipContent>
            </Tooltip>
          </div>
          <Input
            id="discord-server-id"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="987654321098765432"
            value={guildId}
            aria-invalid={Boolean(guildIdValidation.error) || undefined}
            aria-describedby={
              guildIdValidation.error ? "discord-server-id-error" : undefined
            }
            onChange={(event) => onGuildIdChange(event.target.value)}
          />
          {guildIdValidation.error && (
            <p
              id="discord-server-id-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {guildIdValidation.error}
            </p>
          )}
        </div>

        {installUrl && (
          <div className="rounded-lg border border-border bg-muted/40 p-4 space-y-2 text-sm">
            <p className="font-medium">Install bot in this server</p>
            <p className="text-muted-foreground">
              Add <strong>{agentName}</strong> to your Discord server with the
              exact least-privilege permissions Paperclip needs before clicking{" "}
              <strong>Connect bot</strong>.
            </p>
            <div className="pt-1">
              <Button asChild variant="outline" size="sm">
                <a
                  href={installUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Install bot in this server
                  <ExternalLink className="size-3.5" />
                </a>
              </Button>
            </div>
          </div>
        )}
      </div>

      <SetupWizardFooter disabled={submitting} onSaveExit={onSaveExit}>
        <Button
          disabled={submitting || hasValidationError || missingRequired}
          onClick={() => {
            if (canContinueWithSaved) {
              onContinueWithSaved();
              return;
            }
            onSubmit();
          }}
        >
          {submitting && <Loader2 className="size-4 animate-spin" />}
          {canContinueWithSaved
            ? "Continue"
            : repairing || credentialsSaved
              ? "Reconnect bot"
              : "Connect bot"}
        </Button>
      </SetupWizardFooter>
    </div>
  );
}

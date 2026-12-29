import { useState } from "react";
import {
  AlertTriangle,
  CircleHelp,
  Copy,
  ExternalLink,
  Loader2,
} from "lucide-react";
import type { ChatEndpoint, ChatEndpointSetupAction } from "@/api/chatEndpoints";
import { SetupWizardFooter } from "@/components/SetupWizard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import {
  microsoftTeamsMessagingEndpointSupport,
  validateMicrosoftTeamsCredentials,
} from "./setup-state";

export function MicrosoftTeamsCredentialsStep({
  endpoint,
  agentName,
  repairing,
  packageDone,
  clientId,
  tenantId,
  clientSecret,
  setupError,
  isSubmitting,
  onClientIdChange,
  onTenantIdChange,
  onClientSecretChange,
  onContinueWithSavedCredentials,
  onSubmitCredentials,
  onSaveExit,
}: {
  endpoint: ChatEndpoint;
  agentName: string;
  repairing: boolean;
  packageDone: boolean;
  clientId: string;
  tenantId: string;
  clientSecret: string;
  setupError: string | null;
  isSubmitting: boolean;
  onClientIdChange: (value: string) => void;
  onTenantIdChange: (value: string) => void;
  onClientSecretChange: (value: string) => void;
  onContinueWithSavedCredentials: (targetStep: number) => void;
  onSubmitCredentials: (input: {
    action: ChatEndpointSetupAction;
    credentials?: Record<string, string>;
  }) => void;
  onSaveExit: () => void;
}) {
  const [endpointCopied, setEndpointCopied] = useState(false);
  const [endpointCopyError, setEndpointCopyError] = useState(false);

  const credentialsSaved = Boolean(
    endpoint.providerAccountId &&
      endpoint.botExternalId &&
      (endpoint.status !== "attention" || endpoint.setup?.webhookVerifiedAt),
  );
  const credentialValidation = validateMicrosoftTeamsCredentials({
    clientId,
    tenantId,
    clientSecret,
    credentialsSaved: credentialsSaved || repairing,
  });
  const messagingEndpoint = endpoint.setup?.messagingEndpoint ?? null;
  const messagingSupport =
    microsoftTeamsMessagingEndpointSupport(messagingEndpoint);
  const hasAnyTypedCredential = Boolean(
    clientId.trim() || tenantId.trim() || clientSecret.trim(),
  );
  const canContinueWithSavedCredentials =
    !repairing && credentialsSaved && !hasAnyTypedCredential;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold">
          {repairing
            ? `Reconnect ${agentName} in Microsoft Teams`
            : `Connect ${agentName} to Microsoft Teams`}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {repairing
            ? "Reconnect verifies this same Microsoft app, tenant, and bot identity. It does not upload or reinstall the Teams app. Leave credentials blank to reuse the saved values."
            : "Create a single-tenant Microsoft Entra app registration and Azure Bot, then enter their credentials below."}
        </p>
      </div>

      <div className="rounded-lg border border-border bg-muted/40 p-3.5 text-sm text-muted-foreground">
        Requires a Microsoft 365 work or school organization where you can
        register an Entra app, create an Azure Bot, and upload a custom Teams
        app. Personal or free Teams accounts at{" "}
        <code className="font-mono">teams.live.com</code> cannot complete this
        setup. Supports Microsoft 365 commercial cloud tenants only; GCC, GCC High, DoD, and Microsoft 365 operated by 21Vianet are not supported yet.
      </div>

      {messagingSupport === "missing_https" && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
          <div className="space-y-1">
            <p className="font-medium text-destructive">
              Public HTTPS messaging endpoint required
            </p>
            <p className="text-muted-foreground">
              Azure Bot Service cannot deliver Microsoft Teams webhooks to
              localhost, private IP addresses, or plain HTTP. Configure{" "}
              <code className="font-mono">PAPERCLIP_PUBLIC_URL</code> (or{" "}
              <code className="font-mono">
                PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL
              </code>
              ) with a public HTTPS URL before connecting.{" "}
              <a
                href="https://docs.paperclip.ing/reference/deploy/https/"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 text-foreground"
              >
                HTTPS setup guide <ExternalLink className="inline size-3" />
              </a>
            </p>
          </div>
        </div>
      )}

      {setupError && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive"
        >
          <p className="font-medium">Connection failed</p>
          <p className="mt-1">{setupError}</p>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline" size="sm">
          <a
            href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade"
            target="_blank"
            rel="noopener noreferrer"
          >
            Open Microsoft Entra <ExternalLink className="size-3.5" />
          </a>
        </Button>
        <Button asChild variant="outline" size="sm">
          <a
            href="https://portal.azure.com/#create/Microsoft.AzureBot"
            target="_blank"
            rel="noopener noreferrer"
          >
            Create Azure Bot <ExternalLink className="size-3.5" />
          </a>
        </Button>
      </div>

      <div className="space-y-1.5">
        <p className="text-sm font-medium">Paperclip messaging endpoint</p>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 p-3">
          <code
            className={cn(
              "break-all font-mono text-xs",
              !messagingEndpoint && "text-muted-foreground",
            )}
          >
            {messagingEndpoint ??
              "Configure a public HTTPS URL to generate this messaging endpoint"}
          </code>
          {messagingEndpoint ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                void copyTextToClipboard(messagingEndpoint).then(
                  () => {
                    setEndpointCopied(true);
                    setEndpointCopyError(false);
                  },
                  () => setEndpointCopyError(true),
                );
              }}
            >
              <Copy className="size-4" />
              {endpointCopied ? "Copied" : "Copy URL"}
            </Button>
          ) : null}
        </div>
        {endpointCopyError ? (
          <p role="alert" className="text-xs text-destructive">
            Couldn&apos;t copy the messaging endpoint. Select and copy it above.
          </p>
        ) : null}
      </div>

      <ol className="list-decimal space-y-2.5 pl-5 text-sm">
        <li>
          <strong>Microsoft Entra admin center · App registrations</strong>:
          select <strong>New registration</strong>, choose{" "}
          <strong>
            Accounts in this organizational directory only (Single tenant)
          </strong>
          , and select <strong>Register</strong>. Copy{" "}
          <strong>Application (client) ID</strong> and{" "}
          <strong>Directory (tenant) ID</strong>, then open{" "}
          <strong>Certificates &amp; secrets · Client secrets</strong>, select{" "}
          <strong>New client secret</strong>, and copy its{" "}
          <strong>Value</strong> (not Secret ID).
        </li>
        <li>
          <strong>Azure · Create Azure Bot</strong>: set{" "}
          <strong>Type of App</strong> to <strong>Single Tenant</strong>, choose{" "}
          <strong>Use existing app registration</strong>, and enter the
          Application ID and Tenant ID. Open{" "}
          <strong>Settings · Configuration</strong> to paste the{" "}
          <strong>Paperclip messaging endpoint</strong> above, then open{" "}
          <strong>Settings · Channels</strong> and enable{" "}
          <strong>Microsoft Teams</strong>.
        </li>
      </ol>

      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <label htmlFor="teams-client-id" className="text-sm font-medium">
              Application / Client ID
            </label>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="Where to find the Entra Application ID"
                  className="inline-flex text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                >
                  <CircleHelp className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent
                className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
              >
                In Microsoft Entra · App registrations · Overview, copy the
                36-character Application (client) ID UUID. Reuse this same ID in
                Azure Bot.
              </TooltipContent>
            </Tooltip>
          </div>
          <Input
            id="teams-client-id"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder={
              credentialsSaved && endpoint.botExternalId
                ? `${endpoint.botExternalId} (saved)`
                : "11111111-2222-4333-8444-555555555555"
            }
            value={clientId}
            aria-invalid={
              Boolean(credentialValidation.clientId.error) || undefined
            }
            aria-describedby={
              credentialValidation.clientId.error
                ? "teams-client-id-error"
                : undefined
            }
            onChange={(event) => onClientIdChange(event.target.value)}
          />
          {credentialValidation.clientId.error ? (
            <p
              id="teams-client-id-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {credentialValidation.clientId.error}
            </p>
          ) : null}
        </div>

        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <label htmlFor="teams-tenant-id" className="text-sm font-medium">
              Directory / Tenant ID
            </label>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="Where to find the Entra Tenant ID"
                  className="inline-flex text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                >
                  <CircleHelp className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent
                className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
              >
                In Microsoft Entra · App registrations · Overview, copy the
                36-character Directory (tenant) ID UUID (not your
                onmicrosoft.com domain or &quot;common&quot;).
              </TooltipContent>
            </Tooltip>
          </div>
          <Input
            id="teams-tenant-id"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder={
              credentialsSaved && endpoint.providerAccountId
                ? `${endpoint.providerAccountId} (saved)`
                : "22222222-3333-4444-8555-666666666666"
            }
            value={tenantId}
            aria-invalid={
              Boolean(credentialValidation.tenantId.error) || undefined
            }
            aria-describedby={
              credentialValidation.tenantId.error
                ? "teams-tenant-id-error"
                : undefined
            }
            onChange={(event) => onTenantIdChange(event.target.value)}
          />
          {credentialValidation.tenantId.error ? (
            <p
              id="teams-tenant-id-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {credentialValidation.tenantId.error}
            </p>
          ) : null}
          {credentialValidation.sameIdWarning ? (
            <p
              role="status"
              className="rounded-md border border-(--status-task-todo)/30 bg-(--status-task-todo)/10 p-2.5 text-xs text-foreground"
            >
              {credentialValidation.sameIdWarning}
            </p>
          ) : null}
        </div>

        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <label
              htmlFor="teams-client-secret"
              className="text-sm font-medium"
            >
              Client secret value
            </label>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="Where to find the Entra secret Value column"
                  className="inline-flex text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                >
                  <CircleHelp className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent
                className={cn("max-w-xs text-xs", ANALYTICS_MASK_CLASS)}
              >
                In Microsoft Entra · Certificates &amp; secrets · Client
                secrets, copy the Value column right after creating the secret —
                never the UUID in the Secret ID column.
              </TooltipContent>
            </Tooltip>
          </div>
          <Input
            id="teams-client-secret"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={
              credentialsSaved || repairing
                ? "Saved — leave blank to keep"
                : "Paste the Value column from Certificates & secrets"
            }
            value={clientSecret}
            aria-invalid={
              Boolean(credentialValidation.clientSecret.error) || undefined
            }
            aria-describedby={
              credentialValidation.clientSecret.error
                ? "teams-client-secret-error"
                : undefined
            }
            onChange={(event) => onClientSecretChange(event.target.value)}
          />
          {credentialValidation.clientSecret.error ? (
            <p
              id="teams-client-secret-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {credentialValidation.clientSecret.error}
            </p>
          ) : null}
        </div>
      </div>

      <SetupWizardFooter disabled={isSubmitting} onSaveExit={onSaveExit}>
        <Button
          disabled={
            isSubmitting ||
            messagingSupport === "missing_https" ||
            !credentialValidation.canSubmit
          }
          onClick={() => {
            if (canContinueWithSavedCredentials) {
              onContinueWithSavedCredentials(packageDone ? 3 : 2);
              return;
            }
            const nextCredentials: Record<string, string> = {};
            if (clientId.trim()) {
              nextCredentials.clientId = clientId.trim();
            }
            if (tenantId.trim()) {
              nextCredentials.tenantId = tenantId.trim();
            }
            if (clientSecret.trim()) {
              nextCredentials.clientSecret = clientSecret.trim();
            }
            onSubmitCredentials({
              action:
                repairing || credentialsSaved ? "reconnect" : "configure",
              ...(Object.keys(nextCredentials).length > 0
                ? { credentials: nextCredentials }
                : {}),
            });
          }}
        >
          {isSubmitting && <Loader2 className="size-4 animate-spin" />}
          {canContinueWithSavedCredentials
            ? "Continue"
            : repairing || credentialsSaved
              ? "Reconnect Microsoft app"
              : "Verify Microsoft credentials"}
        </Button>
      </SetupWizardFooter>
    </div>
  );
}
